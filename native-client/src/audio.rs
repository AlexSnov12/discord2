//! Dedicated real-time audio capture and playback pipeline.
//!
//! Runs `cpal` input + output streams (WASAPI on Windows, PipeWire/ALSA on
//! Linux) on a dedicated OS thread so audio callbacks never block on the async
//! runtime or share locks with the UI/IPC layer.
//!
//! * Input: opens the selected (or default) microphone in a format the device
//!   actually supports (preferring 48 kHz), converts to `i16`, resamples to the
//!   LiveKit format, optionally denoises with `nnnoiseless` (480-sample / 10 ms
//!   frames at 48 kHz mono), applies a speech AGC + soft peak limiter (mono
//!   speech mode only, see [`SpeechAgc`]) and forwards 10 ms frames on `pcm_tx`.
//! * Output: opens the selected (or default) speaker and renders
//!   [`AudioMixer::mix_into`] in the device's native format.

use std::sync::{
    atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    Arc,
};
use std::thread::{self, JoinHandle};

use anyhow::{anyhow, bail, Context, Result};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample, StreamConfig};
use nnnoiseless::DenoiseState;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tracing::{debug, error, info, warn};

use crate::audio_stats::{IoReport, IoStats};
use crate::mixer::{AudioMixer, StreamingResampler};

/// Frame size required by `nnnoiseless` (10 ms at 48 kHz, mono).
pub const RNNOISE_FRAME_SIZE: usize = 480;
/// Sample rate required by `nnnoiseless`.
const RNNOISE_SAMPLE_RATE: u32 = 48_000;
/// Log one warning per this many dropped frames to avoid spamming from the RT thread.
const DROP_WARN_INTERVAL: u64 = 100;
/// Environment variable that disables the speech AGC when set to `0`/`false`/`off`.
const AGC_ENV_VAR: &str = "DISCORD2_NATIVE_AGC";

/// Audio stream parameters expected by LiveKit's `NativeAudioSource` (48 kHz, 10 ms frames).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AudioConfig {
    pub sample_rate: u32,
    pub channels: u16,
    pub frame_duration_ms: u32,
}

impl Default for AudioConfig {
    fn default() -> Self {
        Self {
            sample_rate: 48_000,
            channels: 1,
            frame_duration_ms: 10,
        }
    }
}

impl AudioConfig {
    /// Number of interleaved samples per 10 ms frame.
    pub fn samples_per_frame(&self) -> usize {
        ((self.sample_rate * self.frame_duration_ms) / 1000) as usize * self.channels as usize
    }
}

/// A selectable audio device. `id` is the cpal device name, or `pw:<node>`
/// for a PipeWire node on Linux (see `devices.rs`); `name` is the label shown.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AudioDeviceInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AudioDevices {
    pub inputs: Vec<AudioDeviceInfo>,
    pub outputs: Vec<AudioDeviceInfo>,
}

/// User-tunable audio settings applied when the pipeline starts.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeAudioSettings {
    #[serde(default)]
    pub input_device_id: Option<String>,
    #[serde(default)]
    pub output_device_id: Option<String>,
    #[serde(default)]
    pub rnnoise_enabled: bool,
    /// Capture in stereo and bypass noise suppression (music/instrument mode).
    #[serde(default)]
    pub stereo_music_mode: bool,
}

/// Enumerates the real input and output devices with readable names.
/// Linux with PipeWire: its nodes (`pw-dump`); otherwise the cpal list,
/// filtered (ALSA aliases dropped) and de-duplicated.
pub fn list_audio_devices() -> Result<AudioDevices> {
    #[cfg(target_os = "linux")]
    if let Some((inputs, outputs)) = crate::devices::list_pipewire_devices() {
        return Ok(AudioDevices { inputs, outputs });
    }

    let host = cpal::default_host();
    let default_in = host.default_input_device().and_then(|d| d.name().ok());
    let default_out = host.default_output_device().and_then(|d| d.name().ok());

    let to_infos = |names: Vec<String>, default: &Option<String>| -> Vec<AudioDeviceInfo> {
        names
            .into_iter()
            .map(|name| AudioDeviceInfo {
                is_default: default.as_deref() == Some(name.as_str()),
                id: name.clone(),
                name,
            })
            .collect()
    };

    let inputs: Vec<String> = host
        .input_devices()
        .context("Failed to enumerate audio input devices")?
        .filter_map(|d| d.name().ok())
        .collect();
    let outputs: Vec<String> = host
        .output_devices()
        .context("Failed to enumerate audio output devices")?
        .filter_map(|d| d.name().ok())
        .collect();

    let (inputs, outputs) = (to_infos(inputs, &default_in), to_infos(outputs, &default_out));
    #[cfg(target_os = "linux")]
    let (inputs, outputs) = (
        crate::devices::clean_alsa_devices(inputs),
        crate::devices::clean_alsa_devices(outputs),
    );
    #[cfg(not(target_os = "linux"))]
    let (inputs, outputs) = (
        crate::devices::clean_named_devices(inputs),
        crate::devices::clean_named_devices(outputs),
    );
    Ok(AudioDevices { inputs, outputs })
}

/// Microphone input gain and level meter, shared with the UI. Lives outside
/// [`AudioPipeline`] so it survives pipeline restarts (device changes).
#[derive(Debug)]
pub struct InputControls {
    /// Linear gain (`f32` bits) applied to the captured signal.
    gain: AtomicU32,
    /// Highest peak (`f32` bits, 0..1, after the gain) since the last read.
    peak: AtomicU32,
}

/// Upper bound of the microphone input gain (+12 dB).
pub const MAX_INPUT_GAIN: f32 = 4.0;

impl Default for InputControls {
    fn default() -> Self {
        Self {
            gain: AtomicU32::new(1.0f32.to_bits()),
            peak: AtomicU32::new(0.0f32.to_bits()),
        }
    }
}

impl InputControls {
    pub fn set_gain(&self, gain: f32) {
        let gain = if gain.is_finite() {
            gain.clamp(0.0, MAX_INPUT_GAIN)
        } else {
            1.0
        };
        self.gain.store(gain.to_bits(), Ordering::Relaxed);
    }

    pub fn gain(&self) -> f32 {
        f32::from_bits(self.gain.load(Ordering::Relaxed))
    }

    /// Records a block peak (non-negative floats keep their order as bits).
    fn report_peak(&self, peak: f32) {
        if peak.is_finite() && peak > 0.0 {
            self.peak.fetch_max(peak.min(1.0).to_bits(), Ordering::Relaxed);
        }
    }

    /// Peak level (0..1) since the previous call, for the UI meter.
    pub fn take_level(&self) -> f32 {
        f32::from_bits(self.peak.swap(0.0f32.to_bits(), Ordering::Relaxed))
    }
}

/// Handle to the running real-time audio capture/playback thread.
pub struct AudioPipeline {
    config: AudioConfig,
    muted: Arc<AtomicBool>,
    rnnoise_enabled: Arc<AtomicBool>,
    running: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

struct ThreadParams {
    config: AudioConfig,
    settings: RuntimeAudioSettings,
    pcm_tx: mpsc::Sender<Vec<i16>>,
    mixer: Arc<AudioMixer>,
    muted: Arc<AtomicBool>,
    rnnoise_enabled: Arc<AtomicBool>,
    running: Arc<AtomicBool>,
    meter: Arc<MicMeter>,
}

/// Microphone measurements, written by the input callback and logged every
/// [`crate::audio_stats::REPORT_INTERVAL`] as "Mic stats" (diagnosis of static/distortion).
#[derive(Debug, Default)]
pub(crate) struct MicMeter {
    /// Highest absolute device sample (before any gain of ours).
    raw_peak: AtomicU32,
    /// Device samples at or above −0.1 dBFS: the mic/ADC itself is clipping.
    raw_clipped: AtomicU64,
    raw_samples: AtomicU64,
    /// 10 ms frames sent.
    frames: AtomicU64,
    /// Sent samples that went through the soft clipper (above the knee).
    soft_clipped: AtomicU64,
    /// AGC gain ×1000: sum over frames and maximum.
    agc_gain_sum: AtomicU64,
    agc_gain_max: AtomicU32,
    /// Last AGC background estimate (`f32` bits).
    noise_floor: AtomicU32,
}

const RAW_CLIP_LEVEL: u16 = 32_400; // −0.1 dBFS

impl MicMeter {
    fn observe_raw(&self, data: &[i16]) {
        let mut peak = 0u16;
        let mut clipped = 0u64;
        for &s in data {
            let a = s.unsigned_abs();
            peak = peak.max(a);
            clipped += u64::from(a >= RAW_CLIP_LEVEL);
        }
        self.raw_peak.fetch_max(u32::from(peak), Ordering::Relaxed);
        self.raw_clipped.fetch_add(clipped, Ordering::Relaxed);
        self.raw_samples.fetch_add(data.len() as u64, Ordering::Relaxed);
    }

    fn observe_sent(&self, frame: &[i16], agc: Option<&SpeechAgc>) {
        let knee = (LIMITER_KNEE * 32768.0) as u16;
        let over = frame.iter().filter(|s| s.unsigned_abs() > knee).count() as u64;
        self.soft_clipped.fetch_add(over, Ordering::Relaxed);
        self.frames.fetch_add(1, Ordering::Relaxed);
        if let Some(agc) = agc {
            let g = (agc.current_gain() * 1000.0).round().max(0.0) as u32;
            self.agc_gain_sum.fetch_add(u64::from(g), Ordering::Relaxed);
            self.agc_gain_max.fetch_max(g, Ordering::Relaxed);
            self.noise_floor.store(agc.noise_floor().to_bits(), Ordering::Relaxed);
        }
    }

    /// Logs and resets the counters.
    fn log_and_reset(&self, input_gain: f32, denoise: bool, agc: bool) {
        let frames = self.frames.swap(0, Ordering::Relaxed);
        let raw_samples = self.raw_samples.swap(0, Ordering::Relaxed);
        if frames == 0 && raw_samples == 0 {
            return;
        }
        let raw_peak = self.raw_peak.swap(0, Ordering::Relaxed);
        let raw_clipped = self.raw_clipped.swap(0, Ordering::Relaxed);
        let soft_clipped = self.soft_clipped.swap(0, Ordering::Relaxed);
        let gain_sum = self.agc_gain_sum.swap(0, Ordering::Relaxed);
        let gain_max = self.agc_gain_max.swap(0, Ordering::Relaxed);
        let floor = f32::from_bits(self.noise_floor.load(Ordering::Relaxed));
        let db = |x: f32| {
            if x > 0.0 && x.is_finite() {
                format!("{:.1}", 20.0 * x.log10())
            } else {
                "-inf".to_string()
            }
        };
        let gain_avg = if frames > 0 { gain_sum as f64 / frames as f64 / 1000.0 } else { 0.0 };
        let troubled = raw_clipped > 0 || soft_clipped > 0;
        macro_rules! emit {
            ($lvl:ident) => {
                $lvl!(
                    raw_peak_dbfs = %db(raw_peak as f32 / 32768.0),
                    raw_clipped,
                    input_gain = format!("{input_gain:.2}"),
                    denoise,
                    agc,
                    agc_gain_avg = format!("{gain_avg:.2}"),
                    agc_gain_max = format!("{:.2}", gain_max as f64 / 1000.0),
                    noise_floor_dbfs = %db(floor),
                    soft_clipped,
                    frames,
                    "Mic stats"
                )
            };
        }
        if troubled {
            emit!(warn);
        } else {
            emit!(info);
        }
    }
}

impl AudioPipeline {
    /// Spawns a dedicated thread that opens the input and output devices via
    /// `cpal`, forwards 10 ms PCM `i16` frames to `pcm_tx` and plays `mixer`.
    ///
    /// When `settings.stereo_music_mode` is set the capture is forced to two
    /// channels; query [`AudioPipeline::config`] for the effective format.
    ///
    /// Note: `cpal::Stream` is `!Send` on Windows WASAPI, so the streams are
    /// constructed and owned exclusively by the spawned audio thread.
    pub fn start(
        config: AudioConfig,
        settings: RuntimeAudioSettings,
        pcm_tx: mpsc::Sender<Vec<i16>>,
        mixer: Arc<AudioMixer>,
    ) -> Result<Self> {
        let config = effective_config(config, &settings);
        let muted = Arc::new(AtomicBool::new(false));
        let rnnoise_enabled = Arc::new(AtomicBool::new(settings.rnnoise_enabled));
        let running = Arc::new(AtomicBool::new(true));

        let params = ThreadParams {
            config,
            settings,
            pcm_tx,
            mixer,
            muted: Arc::clone(&muted),
            rnnoise_enabled: Arc::clone(&rnnoise_enabled),
            running: Arc::clone(&running),
            meter: Arc::default(),
        };

        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<()>>();

        let worker = thread::Builder::new()
            .name("native-audio-rt".to_string())
            .spawn(move || run_audio_thread(params, ready_tx))
            .context("Failed to spawn real-time audio thread")?;

        ready_rx
            .recv()
            .context("Audio thread terminated before initialization completed")??;

        Ok(Self {
            config,
            muted,
            rnnoise_enabled,
            running,
            worker: Some(worker),
        })
    }

    /// Effective capture format of the frames sent on `pcm_tx`.
    pub fn config(&self) -> AudioConfig {
        self.config
    }

    /// Atomically mutes or unmutes microphone capture without renegotiating WebRTC.
    pub fn set_muted(&self, muted: bool) {
        self.muted.store(muted, Ordering::Relaxed);
        debug!(muted, "Microphone mute state updated");
    }

    /// Returns `true` if the microphone is currently muted.
    pub fn is_muted(&self) -> bool {
        self.muted.load(Ordering::Relaxed)
    }

    /// Enables/disables `nnnoiseless` suppression at runtime. Has no effect
    /// when the capture format isn't 48 kHz mono (e.g. stereo music mode).
    pub fn set_rnnoise_enabled(&self, enabled: bool) {
        self.rnnoise_enabled.store(enabled, Ordering::Relaxed);
        info!(enabled, "Noise suppression state updated");
    }

    /// Signals the audio thread to stop and waits for it to exit cleanly.
    pub fn stop(mut self) {
        self.shutdown();
    }

    fn shutdown(&mut self) {
        self.running.store(false, Ordering::Relaxed);
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for AudioPipeline {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Logs the output limiter activity and what each remote track looked like on arrival.
fn log_mixer_stats(stats: &crate::mixer::MixerStats) {
    if stats.limited_blocks > 0 || stats.soft_clipped > 0 {
        warn!(
            limited_blocks = stats.limited_blocks,
            soft_clipped = stats.soft_clipped,
            "Playback limiter active (voices/streams above 100 % or too loud)"
        );
    }
    for (track, r) in &stats.received {
        if r.active_frames == 0 {
            continue;
        }
        let level = r.active_dbfs().map(|d| format!("{d:.1}")).unwrap_or_else(|| "-inf".into());
        let troubled = r.near_clip > 0 || r.dips > 0;
        macro_rules! emit {
            ($lvl:ident) => {
                $lvl!(
                    track = %track,
                    active_level_dbfs = %level,
                    peak_dbfs = format!("{:.1}", r.peak_dbfs()),
                    near_clip = r.near_clip,
                    dips = r.dips,
                    active_frames = r.active_frames,
                    frames = r.frames,
                    "Received audio stats"
                )
            };
        }
        if troubled {
            emit!(warn);
        } else {
            emit!(info);
        }
    }
}

fn effective_config(mut config: AudioConfig, settings: &RuntimeAudioSettings) -> AudioConfig {
    if settings.stereo_music_mode {
        config.channels = 2;
    }
    config.channels = config.channels.max(1);
    config
}

fn run_audio_thread(params: ThreadParams, ready_tx: std::sync::mpsc::Sender<Result<()>>) {
    let host = cpal::default_host();
    info!(
        host = ?host.id(),
        rnnoise_enabled = params.settings.rnnoise_enabled,
        stereo_music_mode = params.settings.stereo_music_mode,
        "Starting audio streams"
    );
    let (report_tx, report_rx) = std::sync::mpsc::sync_channel::<IoReport>(8);

    let input_stream = match open_input_stream(&host, &params, report_tx.clone()) {
        Ok(stream) => stream,
        Err(err) => {
            error!(error = %format!("{err:#}"), "Failed to open audio input");
            let _ = ready_tx.send(Err(err));
            return;
        }
    };

    // Playback failures degrade to capture-only instead of aborting the call.
    let output_stream = match open_output_stream(&host, &params, report_tx) {
        Ok(stream) => Some(stream),
        Err(err) => {
            warn!(error = %format!("{err:#}"), "Audio output unavailable; continuing capture-only");
            None
        }
    };

    if let Err(err) = input_stream
        .play()
        .context("Failed to start cpal input stream")
    {
        let _ = ready_tx.send(Err(err));
        return;
    }
    let output_stream = output_stream.and_then(|stream| match stream.play() {
        Ok(()) => Some(stream),
        Err(err) => {
            warn!(error = %err, "Failed to start cpal output stream");
            None
        }
    });

    let _ = ready_tx.send(Ok(()));

    let agc_on = !params.settings.stereo_music_mode && agc_allowed_by_env();
    let mut mic_logged = std::time::Instant::now();
    while params.running.load(Ordering::Relaxed) {
        thread::sleep(std::time::Duration::from_millis(25));
        let mut mixer_stats = None;
        crate::audio_stats::drain_reports(&report_rx, |r| {
            if r.kind != "output" {
                return None;
            }
            let stats = params.mixer.take_stats();
            let underruns = stats.underruns;
            mixer_stats = Some(stats);
            Some(underruns)
        });
        if let Some(stats) = mixer_stats {
            log_mixer_stats(&stats);
        }
        if mic_logged.elapsed() >= crate::audio_stats::REPORT_INTERVAL {
            mic_logged = std::time::Instant::now();
            params.meter.log_and_reset(
                params.mixer.input_controls().gain(),
                params.rnnoise_enabled.load(Ordering::Relaxed) && params.config.channels == 1,
                agc_on && params.config.channels == 1,
            );
        }
    }

    drop(output_stream);
    drop(input_stream);
    info!("Audio thread stopped");
}

// ---------------------------------------------------------------------------
// Device selection & format negotiation
// ---------------------------------------------------------------------------

/// While alive, PipeWire's ALSA plugin connects newly opened `pipewire` PCMs
/// to `node` (`PIPEWIRE_NODE`). Restores the previous value on drop.
struct PipewireRoute {
    previous: Option<std::ffi::OsString>,
}

const PIPEWIRE_NODE_ENV: &str = "PIPEWIRE_NODE";

impl PipewireRoute {
    fn apply(node: &str) -> Self {
        let previous = std::env::var_os(PIPEWIRE_NODE_ENV);
        // The audio thread opens its streams one at a time; the variable only
        // matters while the PCM is opened (cpal opens it while we hold this guard).
        std::env::set_var(PIPEWIRE_NODE_ENV, node);
        Self { previous }
    }
}

impl Drop for PipewireRoute {
    fn drop(&mut self) {
        match self.previous.take() {
            Some(v) => std::env::set_var(PIPEWIRE_NODE_ENV, v),
            None => std::env::remove_var(PIPEWIRE_NODE_ENV),
        }
    }
}

/// Maps a requested device id to the cpal device to open: a `pw:<node>` id
/// opens the ALSA `pipewire` PCM routed to that node (if the node is gone,
/// PipeWire falls back to the default device). Other ids are cpal names.
fn route_device(requested: Option<&str>) -> (Option<&str>, Option<PipewireRoute>) {
    match crate::devices::pipewire_node(requested) {
        Some(node) => (Some("pipewire"), Some(PipewireRoute::apply(node))),
        None if requested.is_some_and(|r| r.starts_with(crate::devices::PIPEWIRE_ID_PREFIX)) => {
            (None, None)
        }
        None => (requested, None),
    }
}

/// Picks the index of `requested` in `names` (exact match, then case-insensitive).
fn select_device_index(names: &[String], requested: Option<&str>) -> Option<usize> {
    let requested = requested.map(str::trim).filter(|r| !r.is_empty())?;
    names
        .iter()
        .position(|n| n == requested)
        .or_else(|| names.iter().position(|n| n.eq_ignore_ascii_case(requested)))
}

fn pick_device(
    devices: impl Iterator<Item = cpal::Device>,
    default: Option<cpal::Device>,
    requested: Option<&str>,
    kind: &str,
) -> Result<cpal::Device> {
    if requested.is_some() {
        let mut devices: Vec<cpal::Device> = devices.collect();
        let names: Vec<String> = devices
            .iter()
            .map(|d| d.name().unwrap_or_default())
            .collect();
        if let Some(idx) = select_device_index(&names, requested) {
            return Ok(devices.swap_remove(idx));
        }
        warn!(requested = ?requested, kind, "Requested audio device not found; using default");
    }
    default.ok_or_else(|| anyhow!("No default audio {kind} device available"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ConfigCandidate {
    min_rate: u32,
    max_rate: u32,
    channels: u16,
    format: SampleFormat,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct NegotiatedConfig {
    sample_rate: u32,
    channels: u16,
    format: SampleFormat,
}

/// Formats we can convert in the RT callbacks, best first.
fn format_rank(format: SampleFormat) -> Option<u8> {
    match format {
        SampleFormat::F32 => Some(0),
        SampleFormat::I16 => Some(1),
        SampleFormat::I32 => Some(2),
        SampleFormat::U16 => Some(3),
        SampleFormat::F64 => Some(4),
        SampleFormat::U8 => Some(5),
        _ => None,
    }
}

fn channel_penalty(available: u16, preferred: u16) -> u32 {
    match available.cmp(&preferred) {
        std::cmp::Ordering::Equal => 0,
        std::cmp::Ordering::Greater => (available - preferred) as u32,
        std::cmp::Ordering::Less => 100 + (preferred - available) as u32,
    }
}

/// Prefers a supported config at `preferred_rate` (closest channel count, best
/// sample format); otherwise falls back to the device default (resampled later).
fn negotiate_config(
    candidates: &[ConfigCandidate],
    preferred_rate: u32,
    preferred_channels: u16,
    fallback: NegotiatedConfig,
) -> Option<NegotiatedConfig> {
    candidates
        .iter()
        .filter(|c| {
            c.channels > 0
                && format_rank(c.format).is_some()
                && c.min_rate <= preferred_rate
                && preferred_rate <= c.max_rate
        })
        .min_by_key(|c| {
            (
                channel_penalty(c.channels, preferred_channels),
                format_rank(c.format).unwrap_or(u8::MAX),
            )
        })
        .map(|c| NegotiatedConfig {
            sample_rate: preferred_rate,
            channels: c.channels,
            format: c.format,
        })
        .or_else(|| {
            (fallback.channels > 0 && format_rank(fallback.format).is_some()).then_some(fallback)
        })
}

fn to_candidates(
    ranges: impl Iterator<Item = cpal::SupportedStreamConfigRange>,
) -> Vec<ConfigCandidate> {
    ranges
        .map(|r| ConfigCandidate {
            min_rate: r.min_sample_rate().0,
            max_rate: r.max_sample_rate().0,
            channels: r.channels(),
            format: r.sample_format(),
        })
        .collect()
}

fn to_negotiated(cfg: &cpal::SupportedStreamConfig) -> NegotiatedConfig {
    NegotiatedConfig {
        sample_rate: cfg.sample_rate().0,
        channels: cfg.channels(),
        format: cfg.sample_format(),
    }
}

fn stream_config(neg: &NegotiatedConfig) -> StreamConfig {
    StreamConfig {
        channels: neg.channels,
        sample_rate: cpal::SampleRate(neg.sample_rate),
        buffer_size: cpal::BufferSize::Default,
    }
}

// ---------------------------------------------------------------------------
// Input path
// ---------------------------------------------------------------------------

fn open_input_stream(
    host: &cpal::Host,
    params: &ThreadParams,
    report_tx: std::sync::mpsc::SyncSender<IoReport>,
) -> Result<cpal::Stream> {
    let (requested, _route) = route_device(params.settings.input_device_id.as_deref());
    let devices = host
        .input_devices()
        .context("Failed to enumerate audio input devices")?;
    let device = pick_device(devices, host.default_input_device(), requested, "input")?;
    let name = device
        .name()
        .unwrap_or_else(|_| "unknown-input".to_string());

    let default_cfg = device
        .default_input_config()
        .context("Failed to query default input config")?;
    let candidates = device
        .supported_input_configs()
        .map(to_candidates)
        .unwrap_or_default();
    let neg = negotiate_config(
        &candidates,
        params.config.sample_rate,
        params.config.channels,
        to_negotiated(&default_cfg),
    )
    .ok_or_else(|| {
        anyhow!(
            "Unsupported input sample format {:?}",
            default_cfg.sample_format()
        )
    })?;

    info!(
        device = %name,
        rate = neg.sample_rate,
        channels = neg.channels,
        format = ?neg.format,
        "Opening audio input device"
    );

    let agc_enabled = !params.settings.stereo_music_mode && agc_allowed_by_env();
    info!(agc_enabled, "Microphone speech AGC");
    let processor = CaptureProcessor::new(
        &params.config,
        neg.sample_rate,
        neg.channels,
        Arc::clone(&params.muted),
        Arc::clone(&params.rnnoise_enabled),
        params.pcm_tx.clone(),
        agc_enabled,
        params.mixer.input_controls(),
    );
    let mut processor = processor;
    processor.meter = Some(Arc::clone(&params.meter));
    let cfg = stream_config(&neg);
    let stats = IoStats::new("input", neg.sample_rate, neg.channels, Some(report_tx));

    let stream = match neg.format {
        SampleFormat::F32 => build_input::<f32>(&device, &cfg, processor, stats),
        SampleFormat::I16 => build_input::<i16>(&device, &cfg, processor, stats),
        SampleFormat::I32 => build_input::<i32>(&device, &cfg, processor, stats),
        SampleFormat::U16 => build_input::<u16>(&device, &cfg, processor, stats),
        SampleFormat::F64 => build_input::<f64>(&device, &cfg, processor, stats),
        SampleFormat::U8 => build_input::<u8>(&device, &cfg, processor, stats),
        other => bail!("Unsupported cpal input sample format: {other:?}"),
    }
    .context("Failed to build cpal input stream")?;
    Ok(stream)
}

fn build_input<T>(
    device: &cpal::Device,
    config: &StreamConfig,
    mut processor: CaptureProcessor,
    mut stats: IoStats,
) -> Result<cpal::Stream, cpal::BuildStreamError>
where
    T: SizedSample,
    i16: FromSample<T>,
{
    device.build_input_stream(
        config,
        move |data: &[T], _: &cpal::InputCallbackInfo| {
            crate::gpu::register_audio_thread();
            stats.on_callback(data.len());
            processor.process(data)
        },
        |err| error!(error = %err, "cpal input stream error"),
        None,
    )
}

/// Applies the user's input gain (soft-limited above unity) and feeds the meter
/// with the resulting peak, before mute/noise suppression/AGC.
fn apply_input_gain(samples: &mut [i16], input: &InputControls) {
    const SCALE: f32 = 1.0 / 32768.0;
    let gain = input.gain();
    let unity = (gain - 1.0).abs() < 1e-4;
    let mut peak = 0.0f32;
    for s in samples.iter_mut() {
        if unity {
            peak = peak.max((*s as f32 * SCALE).abs());
        } else {
            let y = soft_limit(*s as f32 * SCALE * gain);
            peak = peak.max(y.abs());
            *s = (y * 32768.0).round().clamp(i16::MIN as f32, i16::MAX as f32) as i16;
        }
    }
    input.report_peak(peak);
}

fn agc_allowed_by_env() -> bool {
    match std::env::var(AGC_ENV_VAR) {
        Ok(v) => !matches!(v.trim().to_ascii_lowercase().as_str(), "0" | "false" | "off" | "no"),
        Err(_) => true,
    }
}

// ---------------------------------------------------------------------------
// Speech AGC + soft limiter
// ---------------------------------------------------------------------------

/// Frames below this RMS (~-55 dBFS) are treated as silence/noise and never boosted.
const AGC_NOISE_GATE_RMS: f32 = 0.0018;
/// Speech target level (~-18 dBFS RMS), close to browser WebRTC `autoGainControl`.
const AGC_TARGET_RMS: f32 = 0.12;
/// Maximum boost (+15.5 dB).
const AGC_MAX_GAIN: f32 = 6.0;
/// Maximum attenuation (-6 dB); the limiter handles anything louder.
const AGC_MIN_GAIN: f32 = 0.5;
/// Per-10 ms smoothing when the gain must go *down* (fast attack, ~25 ms).
const AGC_ATTACK_COEFF: f32 = 0.35;
/// Per-10 ms smoothing when the gain may go *up* (smooth release, ~0.5 s).
const AGC_RELEASE_COEFF: f32 = 0.02;
/// Per-10 ms decay toward unity gain during silence (~2.5 s), so pauses
/// between words keep their gain but long silences don't stay boosted.
const AGC_SILENCE_DECAY_COEFF: f32 = 0.004;
/// Speech must stand this far above the measured background (×3.16 ≈ +10 dB) to be
/// boosted. Before, anything over the fixed gate counted as speech, so a noisy mic
/// (the Steam Deck's internal one, or any mic with noise suppression off) sits around
/// −50 dBFS and its hiss was raised up to +15.5 dB in every pause: low "static".
const AGC_SPEECH_SNR: f32 = 3.16;
/// The boost never lifts the background above this level (same as the gate, −55 dBFS).
const AGC_MAX_BOOSTED_NOISE_RMS: f32 = AGC_NOISE_GATE_RMS;
/// Background estimate: minimum frame RMS over the last 15 × 10 frames (≈ 1.5 s),
/// short enough to follow a fan turning on, long enough to span pauses between words.
const AGC_FLOOR_BLOCK_FRAMES: u32 = 10;
const AGC_FLOOR_BLOCKS: usize = 15;
/// Peak level the AGC plans for (just under the soft clipper's knee).
const AGC_PEAK_LEVEL: f32 = LIMITER_KNEE * 0.98;
/// Hard ceiling of the output (never reached thanks to the soft knee).
pub(crate) const LIMITER_CEILING: f32 = 0.95;
/// Below this level samples pass untouched; above it they are soft-compressed.
pub(crate) const LIMITER_KNEE: f32 = 0.80;

/// Real-time speech automatic gain control with a soft peak limiter.
///
/// Works on whole 10 ms frames: measures RMS, moves the gain toward
/// `target / rms` (bounded to `[0.5, 6.0]`), immediately pulls the gain down
/// if the frame peak would exceed the ceiling, ramps the gain linearly across
/// the frame (no zipper noise) and finally soft-clips with a `tanh` knee so
/// output can never reach full scale. Allocation-free and RT-safe.
#[derive(Debug, Clone)]
pub(crate) struct SpeechAgc {
    gain: f32,
    /// Minimum RMS of each finished block (`INFINITY` = not measured yet).
    floor_blocks: [f32; AGC_FLOOR_BLOCKS],
    floor_next: usize,
    block_min: f32,
    block_frames: u32,
}

impl Default for SpeechAgc {
    fn default() -> Self {
        Self::new()
    }
}

impl SpeechAgc {
    pub(crate) fn new() -> Self {
        Self {
            gain: 1.0,
            floor_blocks: [f32::INFINITY; AGC_FLOOR_BLOCKS],
            floor_next: 0,
            block_min: f32::INFINITY,
            block_frames: 0,
        }
    }

    /// Tracks the background level (windowed minimum of frame RMS) and returns it.
    fn update_noise_floor(&mut self, rms: f32) -> f32 {
        if rms.is_finite() {
            self.block_min = self.block_min.min(rms);
        }
        self.block_frames += 1;
        let floor = self
            .floor_blocks
            .iter()
            .copied()
            .fold(self.block_min, f32::min);
        if self.block_frames >= AGC_FLOOR_BLOCK_FRAMES {
            self.floor_blocks[self.floor_next] = self.block_min;
            self.floor_next = (self.floor_next + 1) % AGC_FLOOR_BLOCKS;
            self.block_min = f32::INFINITY;
            self.block_frames = 0;
        }
        floor
    }

    pub(crate) fn current_gain(&self) -> f32 {
        self.gain
    }

    pub(crate) fn noise_floor(&self) -> f32 {
        self.floor_blocks.iter().copied().fold(self.block_min, f32::min)
    }

    #[cfg(test)]
    pub(crate) fn gain(&self) -> f32 {
        self.gain
    }

    /// Processes one frame in place.
    pub(crate) fn process(&mut self, frame: &mut [i16]) {
        if frame.is_empty() {
            return;
        }
        const SCALE: f32 = 1.0 / 32768.0;

        let mut sum_sq = 0.0f64;
        let mut peak = 0.0f32;
        for &s in frame.iter() {
            let x = s as f32 * SCALE;
            sum_sq += (x as f64) * (x as f64);
            peak = peak.max(x.abs());
        }
        let rms = (sum_sq / frame.len() as f64).sqrt() as f32;

        let floor = self.update_noise_floor(rms);
        // Highest gain that keeps the background under the gate.
        let max_gain = (AGC_MAX_BOOSTED_NOISE_RMS / floor.max(1e-6)).clamp(1.0, AGC_MAX_GAIN);
        let speech = rms.is_finite() && rms >= AGC_NOISE_GATE_RMS && rms >= floor * AGC_SPEECH_SNR;

        let prev = if self.gain.is_finite() { self.gain } else { 1.0 };
        let mut next = if !speech {
            (prev + (1.0 - prev) * AGC_SILENCE_DECAY_COEFF).min(max_gain)
        } else {
            let desired = (AGC_TARGET_RMS / rms).clamp(AGC_MIN_GAIN, max_gain);
            let coeff = if desired < prev {
                AGC_ATTACK_COEFF
            } else {
                AGC_RELEASE_COEFF
            };
            prev + (desired - prev) * coeff
        };
        // Instant peak protection: keep the peak just under the soft clipper's knee. It used
        // to aim at the ceiling, so every loud syllable sat inside the `tanh` region and came
        // out distorted (a gritty "static" on laughs and plosives).
        if peak > 0.0 && peak * next > AGC_PEAK_LEVEL {
            next = AGC_PEAK_LEVEL / peak;
        }
        next = next.clamp(AGC_MIN_GAIN.min(LIMITER_CEILING), AGC_MAX_GAIN);
        if !next.is_finite() {
            next = 1.0;
        }

        let n = frame.len();
        for (i, s) in frame.iter_mut().enumerate() {
            let g = gain_ramp(prev, next, i, n);
            let y = soft_limit(*s as f32 * SCALE * g);
            *s = (y * 32768.0).round().clamp(i16::MIN as f32, i16::MAX as f32) as i16;
        }
        self.gain = next;
    }
}

/// Gain reductions reach their target within this many samples/frames (1 ms at 48 kHz).
pub(crate) const ATTACK_RAMP: usize = 48;

/// Gain for position `i` of a block of `n` going from `prev` to `next`: increases ramp
/// over the whole block, reductions within [`ATTACK_RAMP`]. Ramping a reduction over the
/// whole block (10 ms here, up to 32 ms+ in the output mixer) let the onset of a loud
/// syllable through almost unattenuated, straight into the soft clipper: a crackle on
/// every plosive or laugh.
#[inline]
pub(crate) fn gain_ramp(prev: f32, next: f32, i: usize, n: usize) -> f32 {
    let len = if next < prev { n.min(ATTACK_RAMP) } else { n };
    if len == 0 || i + 1 >= len {
        next
    } else {
        prev + (next - prev) * (i + 1) as f32 / len as f32
    }
}

/// Identity below [`LIMITER_KNEE`]; above it, smoothly approaches (and never
/// exceeds) [`LIMITER_CEILING`] with unit slope at the knee.
#[inline]
pub(crate) fn soft_limit(x: f32) -> f32 {
    if !x.is_finite() {
        return 0.0;
    }
    let a = x.abs();
    if a <= LIMITER_KNEE {
        return x;
    }
    let range = LIMITER_CEILING - LIMITER_KNEE;
    let y = LIMITER_KNEE + range * ((a - LIMITER_KNEE) / range).tanh();
    y.copysign(x)
}

/// `nnnoiseless` wrapper that regroups arbitrary chunks into 480-sample frames.
struct Denoiser {
    state: Box<DenoiseState<'static>>,
    pending: Vec<f32>,
    frame_out: Vec<f32>,
}

impl Denoiser {
    fn new() -> Self {
        Self {
            state: DenoiseState::new(),
            pending: Vec::with_capacity(RNNOISE_FRAME_SIZE),
            frame_out: vec![0.0; RNNOISE_FRAME_SIZE],
        }
    }

    /// Denoises `input` (48 kHz mono), appending complete frames to `out`.
    /// Leftover samples (< 480) stay pending until the next call.
    fn process(&mut self, input: &[i16], out: &mut Vec<i16>) {
        for &s in input {
            // nnnoiseless expects f32 samples in i16 range.
            self.pending.push(s as f32);
            if self.pending.len() == RNNOISE_FRAME_SIZE {
                self.state.process_frame(&mut self.frame_out, &self.pending);
                out.extend(
                    self.frame_out
                        .iter()
                        .map(|&v| v.round().clamp(i16::MIN as f32, i16::MAX as f32) as i16),
                );
                self.pending.clear();
            }
        }
    }

    /// Emits pending samples unprocessed (used when suppression is switched off).
    fn flush_raw(&mut self, out: &mut Vec<i16>) {
        out.extend(self.pending.drain(..).map(|v| v as i16));
    }

    fn discard_pending(&mut self) {
        self.pending.clear();
    }
}

/// All state owned by the input callback.
struct CaptureProcessor {
    resampler: StreamingResampler,
    denoiser: Option<Denoiser>,
    rnnoise_enabled: Arc<AtomicBool>,
    muted: Arc<AtomicBool>,
    frame_len: usize,
    converted: Vec<i16>,
    resampled: Vec<i16>,
    staged: Vec<i16>,
    pcm_tx: mpsc::Sender<Vec<i16>>,
    dropped_frames: u64,
    agc: Option<SpeechAgc>,
    input: Arc<InputControls>,
    meter: Option<Arc<MicMeter>>,
}

impl CaptureProcessor {
    fn new(
        target: &AudioConfig,
        device_rate: u32,
        device_channels: u16,
        muted: Arc<AtomicBool>,
        rnnoise_enabled: Arc<AtomicBool>,
        pcm_tx: mpsc::Sender<Vec<i16>>,
        agc_enabled: bool,
        input: Arc<InputControls>,
    ) -> Self {
        let denoise_capable = target.sample_rate == RNNOISE_SAMPLE_RATE && target.channels == 1;
        if !denoise_capable {
            debug!(
                rate = target.sample_rate,
                channels = target.channels,
                "Noise suppression unavailable for this capture format"
            );
        }
        let frame_len = target.samples_per_frame().max(1);
        Self {
            resampler: StreamingResampler::new(
                device_rate,
                device_channels,
                target.sample_rate,
                target.channels,
            ),
            denoiser: denoise_capable.then(Denoiser::new),
            rnnoise_enabled,
            muted,
            frame_len,
            converted: Vec::with_capacity(frame_len * 4),
            resampled: Vec::with_capacity(frame_len * 4),
            staged: Vec::with_capacity(frame_len * 4),
            pcm_tx,
            dropped_frames: 0,
            // AGC targets speech: only for mono capture (stereo = music mode).
            agc: (agc_enabled && target.channels == 1).then(SpeechAgc::new),
            input,
            meter: None,
        }
    }

    fn process<T>(&mut self, data: &[T])
    where
        T: Copy,
        i16: FromSample<T>,
    {
        let mut converted = std::mem::take(&mut self.converted);
        converted.clear();
        converted.extend(data.iter().map(|&s| i16::from_sample_(s)));
        self.process_i16(&converted);
        self.converted = converted;
    }

    fn process_i16(&mut self, data: &[i16]) {
        if let Some(meter) = &self.meter {
            meter.observe_raw(data);
        }
        self.resampled.clear();
        self.resampler.process(data, &mut self.resampled);
        apply_input_gain(&mut self.resampled, &self.input);

        if self.muted.load(Ordering::Relaxed) {
            if let Some(d) = self.denoiser.as_mut() {
                d.discard_pending();
            }
            self.staged
                .extend(std::iter::repeat(0i16).take(self.resampled.len()));
        } else {
            let enabled = self.rnnoise_enabled.load(Ordering::Relaxed);
            match self.denoiser.as_mut() {
                Some(d) if enabled => d.process(&self.resampled, &mut self.staged),
                Some(d) => {
                    d.flush_raw(&mut self.staged);
                    self.staged.extend_from_slice(&self.resampled);
                }
                None => self.staged.extend_from_slice(&self.resampled),
            }
        }

        while self.staged.len() >= self.frame_len {
            let mut frame: Vec<i16> = self.staged.drain(..self.frame_len).collect();
            if let Some(agc) = self.agc.as_mut() {
                agc.process(&mut frame);
            }
            if let Some(meter) = &self.meter {
                meter.observe_sent(&frame, self.agc.as_ref());
            }
            if let Err(mpsc::error::TrySendError::Full(_)) = self.pcm_tx.try_send(frame) {
                self.dropped_frames += 1;
                if self.dropped_frames % DROP_WARN_INTERVAL == 1 {
                    warn!(
                        dropped = self.dropped_frames,
                        "Audio PCM channel full; dropping 10ms frames to preserve low latency"
                    );
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Output path
// ---------------------------------------------------------------------------

fn open_output_stream(
    host: &cpal::Host,
    params: &ThreadParams,
    report_tx: std::sync::mpsc::SyncSender<IoReport>,
) -> Result<cpal::Stream> {
    let (requested, _route) = route_device(params.settings.output_device_id.as_deref());
    let devices = host
        .output_devices()
        .context("Failed to enumerate audio output devices")?;
    let device = pick_device(devices, host.default_output_device(), requested, "output")?;
    let name = device
        .name()
        .unwrap_or_else(|_| "unknown-output".to_string());

    let default_cfg = device
        .default_output_config()
        .context("Failed to query default output config")?;
    let candidates = device
        .supported_output_configs()
        .map(to_candidates)
        .unwrap_or_default();
    let neg = negotiate_config(
        &candidates,
        params.mixer.sample_rate(),
        params.mixer.channels(),
        to_negotiated(&default_cfg),
    )
    .ok_or_else(|| {
        anyhow!(
            "Unsupported output sample format {:?}",
            default_cfg.sample_format()
        )
    })?;

    info!(
        device = %name,
        rate = neg.sample_rate,
        channels = neg.channels,
        format = ?neg.format,
        "Opening audio output device"
    );

    let renderer = PlaybackRenderer {
        mixer: Arc::clone(&params.mixer),
        sample_rate: neg.sample_rate,
        channels: neg.channels,
        scratch: Vec::new(),
    };
    let cfg = stream_config(&neg);
    let stats = IoStats::new("output", neg.sample_rate, neg.channels, Some(report_tx));

    let stream = match neg.format {
        SampleFormat::F32 => build_output::<f32>(&device, &cfg, renderer, stats),
        SampleFormat::I16 => build_output::<i16>(&device, &cfg, renderer, stats),
        SampleFormat::I32 => build_output::<i32>(&device, &cfg, renderer, stats),
        SampleFormat::U16 => build_output::<u16>(&device, &cfg, renderer, stats),
        SampleFormat::F64 => build_output::<f64>(&device, &cfg, renderer, stats),
        SampleFormat::U8 => build_output::<u8>(&device, &cfg, renderer, stats),
        other => bail!("Unsupported cpal output sample format: {other:?}"),
    }
    .context("Failed to build cpal output stream")?;
    Ok(stream)
}

fn build_output<T>(
    device: &cpal::Device,
    config: &StreamConfig,
    mut renderer: PlaybackRenderer,
    mut stats: IoStats,
) -> Result<cpal::Stream, cpal::BuildStreamError>
where
    T: SizedSample + FromSample<i16>,
{
    device.build_output_stream(
        config,
        move |data: &mut [T], _: &cpal::OutputCallbackInfo| {
            crate::gpu::register_audio_thread();
            stats.on_callback(data.len());
            renderer.render(data)
        },
        |err| error!(error = %err, "cpal output stream error"),
        None,
    )
}

/// All state owned by the output callback.
struct PlaybackRenderer {
    mixer: Arc<AudioMixer>,
    sample_rate: u32,
    channels: u16,
    scratch: Vec<i16>,
}

impl PlaybackRenderer {
    fn render<T>(&mut self, data: &mut [T])
    where
        T: FromSample<i16>,
    {
        // Grows only on the first callbacks; steady state is allocation-free.
        self.scratch.resize(data.len(), 0);
        self.mixer
            .mix_into(&mut self.scratch, self.sample_rate, self.channels);
        for (o, &s) in data.iter_mut().zip(self.scratch.iter()) {
            *o = T::from_sample_(s);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn processor(
        target: AudioConfig,
        device_rate: u32,
        device_channels: u16,
        rnnoise: bool,
    ) -> (
        CaptureProcessor,
        Arc<AtomicBool>,
        Arc<AtomicBool>,
        mpsc::Receiver<Vec<i16>>,
    ) {
        let muted = Arc::new(AtomicBool::new(false));
        let rn = Arc::new(AtomicBool::new(rnnoise));
        let (tx, rx) = mpsc::channel(64);
        let p = CaptureProcessor::new(
            &target,
            device_rate,
            device_channels,
            Arc::clone(&muted),
            Arc::clone(&rn),
            tx,
            false,
            Arc::new(InputControls::default()),
        );
        (p, muted, rn, rx)
    }

    /// 10 ms frame of a 440 Hz sine with the given peak amplitude (0..1), starting at `offset`.
    fn sine_frame(amplitude: f32, offset: usize) -> Vec<i16> {
        (0..RNNOISE_FRAME_SIZE)
            .map(|i| {
                let t = (offset + i) as f32 / 48_000.0;
                (amplitude * (2.0 * std::f32::consts::PI * 440.0 * t).sin() * 32767.0) as i16
            })
            .collect()
    }

    fn rms(frame: &[i16]) -> f32 {
        let sum: f64 = frame.iter().map(|&s| (s as f64 / 32768.0).powi(2)).sum();
        (sum / frame.len() as f64).sqrt() as f32
    }

    const LIMIT_I16: i16 = (LIMITER_CEILING * 32768.0) as i16 + 1;

    /// Speech-like test signal: 400 ms of tone, 100 ms pause (real speech has gaps, which
    /// is how the AGC tells it apart from steady background noise).
    fn speech_frame(amplitude: f32, n: usize) -> Vec<i16> {
        if n % 50 < 40 {
            sine_frame(amplitude, n * RNNOISE_FRAME_SIZE)
        } else {
            vec![0; RNNOISE_FRAME_SIZE]
        }
    }

    /// Deterministic white noise at roughly `rms` (0..1).
    fn noise_frame(rms: f32, seed: &mut u32) -> Vec<i16> {
        (0..RNNOISE_FRAME_SIZE)
            .map(|_| {
                *seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let u = (*seed >> 8) as f32 / (1u32 << 24) as f32 * 2.0 - 1.0; // uniform ±1, rms 0.577
                (u / 0.577 * rms * 32768.0) as i16
            })
            .collect()
    }

    #[test]
    fn agc_boosts_quiet_speech_toward_target() {
        let mut agc = SpeechAgc::new();
        // 2 s of quiet speech-level tone (~-37 dBFS RMS) with pauses.
        for n in 0..200 {
            agc.process(&mut speech_frame(0.02, n));
        }
        let mut last = speech_frame(0.02, 200);
        agc.process(&mut last);
        let in_rms = rms(&sine_frame(0.02, 0));
        let out_rms = rms(&last);
        assert!(agc.gain().is_finite());
        assert!(agc.gain() <= AGC_MAX_GAIN + 1e-4, "gain {}", agc.gain());
        assert!(agc.gain() > 5.0, "gain {}", agc.gain());
        assert!(out_rms > in_rms * 4.0, "in {in_rms} out {out_rms}");
    }

    #[test]
    fn agc_limits_loud_signals_without_clipping() {
        let mut agc = SpeechAgc::new();
        // Full-scale square wave: worst case for clipping.
        for n in 0..100 {
            let mut f: Vec<i16> = (0..RNNOISE_FRAME_SIZE)
                .map(|i| if (n * RNNOISE_FRAME_SIZE + i) / 55 % 2 == 0 { i16::MAX } else { i16::MIN })
                .collect();
            agc.process(&mut f);
            assert!(agc.gain().is_finite());
            assert!(
                f.iter().all(|&s| s.unsigned_abs() <= LIMIT_I16 as u16),
                "frame {n} exceeds ceiling: {:?}",
                f.iter().map(|s| s.unsigned_abs()).max()
            );
        }
        assert!(agc.gain() <= LIMITER_CEILING + 1e-4, "gain {}", agc.gain());
    }

    #[test]
    fn agc_never_clips_after_boost_when_speech_gets_loud() {
        let mut agc = SpeechAgc::new();
        for n in 0..200 {
            let mut f = speech_frame(0.02, n);
            agc.process(&mut f);
        }
        assert!(agc.gain() > 5.0);
        // Sudden shout at near full scale while the gain is still high.
        let mut f = sine_frame(0.99, 0);
        agc.process(&mut f);
        assert!(f.iter().all(|&s| s.unsigned_abs() <= LIMIT_I16 as u16));
        assert!(agc.gain() * 0.99 <= LIMITER_CEILING + 1e-4);
    }

    #[test]
    fn agc_does_not_boost_noise_floor_and_decays_in_silence() {
        let mut agc = SpeechAgc::new();
        for n in 0..300 {
            let mut f = sine_frame(0.001, n * RNNOISE_FRAME_SIZE); // ~-63 dBFS
            let before = f.clone();
            agc.process(&mut f);
            assert_eq!(f, before, "noise below the gate must pass unchanged");
        }
        assert!((agc.gain() - 1.0).abs() < 1e-6);

        // Boost, then silence: the gain must move back toward unity.
        for n in 0..200 {
            let mut f = speech_frame(0.02, n);
            agc.process(&mut f);
        }
        let boosted = agc.gain();
        for _ in 0..500 {
            agc.process(&mut [0i16; RNNOISE_FRAME_SIZE]);
        }
        assert!(agc.gain() < boosted && agc.gain() >= 1.0, "{boosted} -> {}", agc.gain());
        assert!(agc.gain() < 1.0 + (boosted - 1.0) * 0.2);
    }

    /// A hissy mic (−48 dBFS of noise, above the fixed gate) with speech on top: the
    /// hiss between words must not be amplified, and the speech gets no boost that would
    /// lift that hiss above the gate.
    #[test]
    fn agc_never_amplifies_the_background_of_a_noisy_mic() {
        let mut agc = SpeechAgc::new();
        let mut seed = 7u32;
        let noise_rms = 0.004;
        for n in 0..600 {
            let mut f = noise_frame(noise_rms, &mut seed);
            if n % 50 < 30 {
                // Speech burst on top of the hiss.
                for (s, t) in f.iter_mut().zip(sine_frame(0.08, n * RNNOISE_FRAME_SIZE)) {
                    *s = s.saturating_add(t);
                }
            }
            let input_rms = rms(&f);
            agc.process(&mut f);
            if n > 200 && n % 50 >= 35 {
                // Pause: only hiss.
                assert!(rms(&f) <= input_rms * 1.05, "frame {n}: hiss boosted {} -> {}", input_rms, rms(&f));
            }
        }
        let floor = agc.noise_floor();
        assert!(floor > 0.002 && floor < 0.006, "floor {floor}");
        assert!(agc.gain() <= 1.0 + 1e-3, "gain {}", agc.gain());
    }

    /// Same speech on a clean mic (noise suppression on) is still boosted.
    #[test]
    fn agc_still_boosts_speech_over_a_quiet_background() {
        let mut agc = SpeechAgc::new();
        let mut seed = 11u32;
        for n in 0..300 {
            let mut f = noise_frame(0.0001, &mut seed);
            if n % 50 < 40 {
                for (s, t) in f.iter_mut().zip(sine_frame(0.02, n * RNNOISE_FRAME_SIZE)) {
                    *s = s.saturating_add(t);
                }
            }
            agc.process(&mut f);
        }
        assert!(agc.gain() > 4.0, "gain {}", agc.gain());
    }

    /// After a boosted quiet passage, a loud onset is pulled down within 1 ms instead of
    /// ramping across the whole 10 ms frame through the soft clipper.
    #[test]
    fn agc_attack_catches_a_loud_onset_within_a_millisecond() {
        let mut agc = SpeechAgc::new();
        for n in 0..200 {
            agc.process(&mut speech_frame(0.02, n));
        }
        assert!(agc.gain() > 5.0);
        let mut f = sine_frame(0.5, 0);
        agc.process(&mut f);
        let knee = (LIMITER_KNEE * 32768.0) as u16;
        let over = f.iter().filter(|s| s.unsigned_abs() > knee).count();
        assert!(over <= ATTACK_RAMP, "{over} samples in the soft clipper");
        assert_eq!(gain_ramp(1.0, 0.5, ATTACK_RAMP - 1, 480), 0.5);
        assert_eq!(gain_ramp(1.0, 2.0, 239, 480), 1.5);
    }

    #[test]
    fn soft_limit_is_monotonic_bounded_and_nan_safe() {
        let mut prev = -f32::INFINITY;
        for i in -400..=400 {
            let x = i as f32 / 100.0;
            let y = soft_limit(x);
            assert!(y.is_finite() && y.abs() <= LIMITER_CEILING, "{x} -> {y}");
            assert!(y >= prev, "not monotonic at {x}");
            prev = y;
        }
        assert_eq!(soft_limit(0.5), 0.5);
        assert_eq!(soft_limit(f32::NAN), 0.0);
        assert_eq!(soft_limit(f32::INFINITY), 0.0);
    }

    #[test]
    fn capture_processor_applies_agc_for_mono_speech_only() {
        let muted = Arc::new(AtomicBool::new(false));
        let rn = Arc::new(AtomicBool::new(false));
        let (tx, mut rx) = mpsc::channel(512);
        let mut p =
            CaptureProcessor::new(
                &AudioConfig::default(),
                48_000,
                1,
                muted,
                rn,
                tx,
                true,
                Arc::new(InputControls::default()),
            );
        assert!(p.agc.is_some());
        for n in 0..201 {
            p.process_i16(&speech_frame(0.02, n));
        }
        let frames = drain(&mut rx);
        let last = frames.last().expect("frames");
        assert!(rms(last) > rms(&sine_frame(0.02, 0)) * 4.0);

        let stereo = AudioConfig {
            channels: 2,
            ..AudioConfig::default()
        };
        let (tx, _rx) = mpsc::channel(4);
        let p = CaptureProcessor::new(
            &stereo,
            48_000,
            2,
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            tx,
            true,
            Arc::new(InputControls::default()),
        );
        assert!(p.agc.is_none(), "music mode must bypass AGC");
    }

    #[test]
    fn input_gain_scales_the_mic_and_feeds_the_meter() {
        let input = InputControls::default();
        let mut quiet = vec![1000i16; 480];
        apply_input_gain(&mut quiet, &input);
        assert!(quiet.iter().all(|&s| s == 1000));
        assert!((input.take_level() - 1000.0 / 32768.0).abs() < 1e-4);
        assert_eq!(input.take_level(), 0.0, "the meter resets after each read");

        input.set_gain(2.0);
        apply_input_gain(&mut quiet, &input);
        assert!(quiet.iter().all(|&s| s == 2000));

        // Above unity the soft limiter keeps a hot mic from clipping.
        input.set_gain(MAX_INPUT_GAIN * 10.0);
        assert_eq!(input.gain(), MAX_INPUT_GAIN);
        let mut hot = vec![20_000i16; 480];
        apply_input_gain(&mut hot, &input);
        let ceiling = (LIMITER_CEILING * 32768.0) as i16 + 1;
        assert!(hot.iter().all(|&s| s > 20_000 && s <= ceiling));
        assert!(input.take_level() <= LIMITER_CEILING + 1e-3);

        input.set_gain(0.0);
        apply_input_gain(&mut hot, &input);
        assert!(hot.iter().all(|&s| s == 0));
        input.set_gain(f32::NAN);
        assert_eq!(input.gain(), 1.0);
    }

    #[test]
    fn pipewire_ids_route_through_the_pipewire_pcm() {
        let (dev, route) = route_device(Some("pw:alsa_output.usb-G535"));
        assert_eq!(dev, Some("pipewire"));
        assert_eq!(std::env::var(PIPEWIRE_NODE_ENV).as_deref(), Ok("alsa_output.usb-G535"));
        drop(route);
        assert!(std::env::var_os(PIPEWIRE_NODE_ENV).is_none());
        // Legacy ALSA names saved in the settings still open as before.
        let (dev, route) = route_device(Some("front:CARD=Headset,DEV=0"));
        assert_eq!(dev, Some("front:CARD=Headset,DEV=0"));
        assert!(route.is_none());
        let (dev, route) = route_device(Some("pw:"));
        assert_eq!(dev, None);
        assert!(route.is_none());
    }

    fn drain(rx: &mut mpsc::Receiver<Vec<i16>>) -> Vec<Vec<i16>> {
        let mut frames = Vec::new();
        while let Ok(f) = rx.try_recv() {
            frames.push(f);
        }
        frames
    }

    #[test]
    fn rnnoise_frame_size_matches_crate() {
        assert_eq!(RNNOISE_FRAME_SIZE, DenoiseState::FRAME_SIZE);
        assert_eq!(
            AudioConfig::default().samples_per_frame(),
            RNNOISE_FRAME_SIZE
        );
    }

    #[test]
    fn denoiser_regroups_into_480_sample_frames() {
        let mut d = Denoiser::new();
        let mut out = Vec::new();
        d.process(&[100; 1000], &mut out);
        assert_eq!(out.len(), 960);
        assert_eq!(d.pending.len(), 40);
        d.flush_raw(&mut out);
        assert_eq!(out.len(), 1000);
        assert!(d.pending.is_empty());
    }

    #[test]
    fn capture_emits_10ms_frames_with_passthrough() {
        let (mut p, _, _, mut rx) = processor(AudioConfig::default(), 48_000, 1, false);
        p.process_i16(&[7; 1000]);
        let frames = drain(&mut rx);
        assert_eq!(frames.len(), 2);
        assert!(frames
            .iter()
            .all(|f| f.len() == 480 && f.iter().all(|&s| s == 7)));
        assert_eq!(p.staged.len(), 40);
    }

    #[test]
    fn capture_resamples_44100_stereo_device_to_48000_mono() {
        let (mut p, _, _, mut rx) = processor(AudioConfig::default(), 44_100, 2, false);
        // 100 ms of device audio in 10 ms callbacks.
        for _ in 0..10 {
            p.process(&[0.25f32; 441 * 2]);
        }
        let frames = drain(&mut rx);
        assert!(frames.len() >= 9 && frames.len() <= 10, "{}", frames.len());
        let expected = i16::from_sample_(0.25f32);
        assert!(frames
            .iter()
            .flatten()
            .all(|&s| (s as i32 - expected as i32).abs() <= 1));
    }

    #[test]
    fn capture_mute_sends_silence() {
        let (mut p, muted, _, mut rx) = processor(AudioConfig::default(), 48_000, 1, true);
        muted.store(true, Ordering::Relaxed);
        p.process_i16(&[9000; 960]);
        let frames = drain(&mut rx);
        assert_eq!(frames.len(), 2);
        assert!(frames.iter().flatten().all(|&s| s == 0));
    }

    #[test]
    fn capture_rnnoise_toggle_keeps_stream_continuous() {
        let (mut p, _, rn, mut rx) = processor(AudioConfig::default(), 48_000, 1, true);
        assert!(p.denoiser.is_some());
        p.process_i16(&[0; 500]); // 480 denoised + 20 pending
        rn.store(false, Ordering::Relaxed);
        p.process_i16(&[0; 460]); // 20 flushed raw + 460 = 480
        let frames = drain(&mut rx);
        assert_eq!(frames.len(), 2);
        assert!(p.staged.is_empty());
    }

    #[test]
    fn stereo_music_mode_forces_stereo_and_disables_denoise() {
        let settings = RuntimeAudioSettings {
            stereo_music_mode: true,
            rnnoise_enabled: true,
            ..Default::default()
        };
        let cfg = effective_config(AudioConfig::default(), &settings);
        assert_eq!(cfg.channels, 2);
        assert_eq!(cfg.samples_per_frame(), 960);
        let (p, _, _, _) = processor(cfg, 48_000, 2, true);
        assert!(p.denoiser.is_none());
    }

    #[test]
    fn select_device_prefers_exact_then_case_insensitive() {
        let names = vec![
            "Mic A".to_string(),
            "mic b".to_string(),
            "MIC B".to_string(),
        ];
        assert_eq!(select_device_index(&names, Some("MIC B")), Some(2));
        assert_eq!(select_device_index(&names, Some("Mic B")), Some(1));
        assert_eq!(select_device_index(&names, Some("missing")), None);
        assert_eq!(select_device_index(&names, Some("  ")), None);
        assert_eq!(select_device_index(&names, None), None);
    }

    #[test]
    fn negotiate_prefers_48k_matching_channels_and_f32() {
        let fallback = NegotiatedConfig {
            sample_rate: 44_100,
            channels: 2,
            format: SampleFormat::F32,
        };
        let candidates = [
            ConfigCandidate {
                min_rate: 8_000,
                max_rate: 96_000,
                channels: 2,
                format: SampleFormat::F32,
            },
            ConfigCandidate {
                min_rate: 8_000,
                max_rate: 96_000,
                channels: 1,
                format: SampleFormat::I16,
            },
            ConfigCandidate {
                min_rate: 8_000,
                max_rate: 96_000,
                channels: 1,
                format: SampleFormat::F32,
            },
        ];
        assert_eq!(
            negotiate_config(&candidates, 48_000, 1, fallback),
            Some(NegotiatedConfig {
                sample_rate: 48_000,
                channels: 1,
                format: SampleFormat::F32
            })
        );
        // Only stereo available: take it and adapt channels later.
        assert_eq!(
            negotiate_config(&candidates[..1], 48_000, 1, fallback).map(|c| c.channels),
            Some(2)
        );
    }

    #[test]
    fn negotiate_falls_back_to_device_default_without_48k() {
        let fallback = NegotiatedConfig {
            sample_rate: 44_100,
            channels: 2,
            format: SampleFormat::I16,
        };
        let candidates = [ConfigCandidate {
            min_rate: 44_100,
            max_rate: 44_100,
            channels: 2,
            format: SampleFormat::I16,
        }];
        assert_eq!(
            negotiate_config(&candidates, 48_000, 1, fallback),
            Some(fallback)
        );
        let unsupported = NegotiatedConfig {
            format: SampleFormat::I64,
            ..fallback
        };
        assert_eq!(negotiate_config(&[], 48_000, 1, unsupported), None);
    }

    #[test]
    fn playback_renderer_converts_mixer_output() {
        let mixer = AudioMixer::new(48_000, 1);
        mixer.push_remote_samples("a", &[i16::MAX; 480], 48_000, 1);
        let mut r = PlaybackRenderer {
            mixer,
            sample_rate: 48_000,
            channels: 2,
            scratch: Vec::new(),
        };
        let mut out = vec![0.0f32; 960];
        r.render(&mut out);
        // Full scale is limited just below the ceiling instead of clipping.
        assert!(
            out.iter().all(|&s| s > 0.7 && s <= LIMITER_CEILING + 1e-3),
            "{:?}",
            &out[..4]
        );
    }

    #[test]
    fn settings_deserialize_with_defaults() {
        let s: RuntimeAudioSettings = serde_json::from_str(r#"{"rnnoise_enabled":true}"#).unwrap();
        assert!(s.rnnoise_enabled);
        assert!(s.input_device_id.is_none());
        assert!(!s.stereo_music_mode);
    }
}
