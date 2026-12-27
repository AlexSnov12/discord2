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
//! * Echo: in speech mode the microphone first goes through WebRTC's AEC3
//!   against what the mixer plays (see [`aec`]).
//! * Output: opens the selected (or default) speaker and renders
//!   [`AudioMixer::mix_into`] in the device's native format.
//! * Devices: a stream that errors, stalls or loses its device is reopened with
//!   back-off. Windows waits for a named microphone and follows the system default
//!   only for an automatic input selection. The UI is
//!   told through [`set_device_event_sink`] (see [`EndpointMonitor`]).
//! * No device: a microphone or speaker that cannot be opened at start (none
//!   plugged in, PipeWire without sources, ALSA errors) does not stop the
//!   pipeline: the call goes on listen-only (or mute) and the monitor keeps
//!   retrying until one appears (see [`open_initial`]).

use std::sync::{
    atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicU8, Ordering},
    Arc,
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample, StreamConfig};
use nnnoiseless::DenoiseState;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tracing::{debug, error, info, warn};

use crate::audio_stats::{IoReport, IoStats};
use crate::mixer::{AudioMixer, StreamingResampler};

#[path = "aec.rs"]
pub(crate) mod aec;
use aec::{AecStats, EchoCanceller};
#[path = "denoise_dfn.rs"]
pub(crate) mod denoise_dfn;
#[path = "voice_filters.rs"]
pub(crate) mod voice_filters;
use voice_filters::{VoiceFilterControls, VoiceFilters};
pub use voice_filters::VoiceFilterSettings;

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
    /// "Supresión de ruido IA" on (historical name: it used to be RNNoise only).
    #[serde(default)]
    pub rnnoise_enabled: bool,
    /// Model used when `rnnoise_enabled` is on (default RNNoise for old frontends).
    #[serde(default)]
    pub ai_noise_model: AiNoiseModel,
    /// Attenuation limit of the AI suppression (dB, «Intensidad»); `None` = default.
    #[serde(default)]
    pub ai_attenuation_db: Option<u8>,
    /// Capture in stereo and bypass noise suppression (music/instrument mode).
    #[serde(default)]
    pub stereo_music_mode: bool,
    /// Voice filters of the microphone (speech mode only; applied live).
    #[serde(default)]
    pub voice_filters: VoiceFilterSettings,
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
    /// Voice filter settings, read by the capture callback every frame.
    filters: VoiceFilterControls,
    /// Attenuation limit of the AI noise suppression (dB, `f32` bits), read every frame.
    ai_attenuation_db: AtomicU32,
}

/// Default attenuation limit of the AI noise suppression («Intensidad: media»), dB. Above
/// ~25 dB DeepFilterNet3 starts to chop the voice while typing (measured in
/// docs/pruebas-supresion-ruido.md); the voice gate lowers the pauses further.
pub const DEFAULT_AI_ATTENUATION_DB: f32 = 22.0; // = NOISE_INTENSITY_DB.media (frontend)

/// Upper bound of the microphone input gain (+12 dB).
pub const MAX_INPUT_GAIN: f32 = 4.0;

impl Default for InputControls {
    fn default() -> Self {
        Self {
            gain: AtomicU32::new(1.0f32.to_bits()),
            peak: AtomicU32::new(0.0f32.to_bits()),
            filters: VoiceFilterControls::default(),
            ai_attenuation_db: AtomicU32::new(DEFAULT_AI_ATTENUATION_DB.to_bits()),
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

    /// Applies new voice filter settings (live, from the next 10 ms frame).
    pub fn set_voice_filters(&self, settings: VoiceFilterSettings) {
        self.filters.set(settings);
    }

    pub fn voice_filters(&self) -> VoiceFilterSettings {
        self.filters.get()
    }

    /// Sets the AI suppression's attenuation limit (live). `None` restores the default.
    pub fn set_ai_attenuation_db(&self, db: Option<u8>) {
        let db = db.map_or(DEFAULT_AI_ATTENUATION_DB, |v| f32::from(v.min(100)));
        self.ai_attenuation_db.store(db.to_bits(), Ordering::Relaxed);
    }

    /// Attenuation limit in dB (`DISCORD2_DFN_ATTEN_DB` overrides the setting; ≥ 100 = none).
    pub fn ai_attenuation_db(&self) -> f32 {
        denoise_dfn::atten_lim_override()
            .unwrap_or_else(|| f32::from_bits(self.ai_attenuation_db.load(Ordering::Relaxed)))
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
    ai_model: Arc<AtomicU8>,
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
    ai_model: Arc<AtomicU8>,
    running: Arc<AtomicBool>,
    meter: Arc<MicMeter>,
    /// Fail the start when the microphone does not open (see [`AudioPipeline::start`]).
    require_input: bool,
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
    /// Echo canceller counters (shared with the canceller of each opened input).
    aec: Arc<AecStats>,
    /// DeepFilterNet3 worker counters.
    dfn: Arc<denoise_dfn::DfnStats>,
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
    fn log_and_reset(
        &self,
        input_gain: f32,
        denoise: bool,
        model: AiNoiseModel,
        agc: bool,
        aec: bool,
        filters: VoiceFilterSettings,
    ) {
        let (dfn_frames, dfn_avg_us, dfn_max_us, dfn_dropped, dfn_lsnr) = self.dfn.take();
        let (echo_reduction, echo_frames) = self.aec.take_echo_reduction();
        let echo_reduction_db = echo_reduction
            .map(|d| format!("{d:.1}"))
            .unwrap_or_else(|| "-".to_string());
        let aec_delay_ms = self.aec.delay_ms.load(Ordering::Relaxed);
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
        let troubled = raw_clipped > 0 || soft_clipped > 0 || dfn_dropped > 0;
        {
            // The same for the server's logs (`mic_level`): is the mic too low, clipping, echoing?
            use crate::diag_events::{num, Level};
            let to_db = |x: f32| if x > 0.0 && x.is_finite() { num(20.0 * f64::from(x).log10(), 1) } else { serde_json::Value::Null };
            let pct = |n: u64, d: u64| if d > 0 { num(n as f64 * 100.0 / d as f64, 3) } else { serde_json::Value::Null };
            let mut f = serde_json::Map::new();
            f.insert("peakDb".into(), to_db(raw_peak as f32 / 32768.0));
            f.insert("clipPct".into(), pct(raw_clipped, raw_samples));
            f.insert("softClipPct".into(), pct(soft_clipped, frames * RNNOISE_FRAME_SIZE as u64));
            f.insert("noiseFloorDb".into(), to_db(floor));
            f.insert("inputGain".into(), num(f64::from(input_gain), 2));
            f.insert("agc".into(), agc.into());
            f.insert("agcGainAvg".into(), num(gain_avg, 2));
            f.insert("ns".into(), (denoise || filters.noise_suppression).into());
            f.insert("aiModel".into(), format!("{model:?}").into());
            f.insert("dfnDropped".into(), dfn_dropped.into());
            f.insert("aec".into(), aec.into());
            f.insert("aecDelayMs".into(), aec_delay_ms.into());
            f.insert("echoReductionDb".into(), echo_reduction.map(|d| num(f64::from(d), 1)).unwrap_or(serde_json::Value::Null));
            f.insert("gate".into(), filters.gate.into());
            crate::diag_events::emit("audio", "mic_level", if troubled { Level::Warn } else { Level::Info }, f);
        }
        macro_rules! emit {
            ($lvl:ident) => {
                $lvl!(
                    raw_peak_dbfs = %db(raw_peak as f32 / 32768.0),
                    raw_clipped,
                    input_gain = format!("{input_gain:.2}"),
                    denoise,
                    ai_model = ?model,
                    dfn_frames,
                    dfn_avg_us = format!("{dfn_avg_us:.0}"),
                    dfn_max_us,
                    dfn_dropped,
                    dfn_lsnr_db = format!("{dfn_lsnr:.1}"),
                    agc,
                    agc_gain_avg = format!("{gain_avg:.2}"),
                    agc_gain_max = format!("{:.2}", gain_max as f64 / 1000.0),
                    noise_floor_dbfs = %db(floor),
                    soft_clipped,
                    frames,
                    aec,
                    aec_delay_ms,
                    echo_frames,
                    echo_reduction_db = %echo_reduction_db,
                    webrtc_ns = filters.noise_suppression && !denoise,
                    high_pass = filters.high_pass,
                    gate = filters.gate,
                    clarity = filters.clarity,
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
    /// A microphone that cannot be opened only fails the start when `require_input`
    /// is set (a device the user just picked, which the caller can revert); otherwise
    /// the pipeline runs without capture, reports the input as `"unavailable"` and
    /// keeps retrying in the background.
    ///
    /// Note: `cpal::Stream` is `!Send` on Windows WASAPI, so the streams are
    /// constructed and owned exclusively by the spawned audio thread.
    pub fn start(
        config: AudioConfig,
        settings: RuntimeAudioSettings,
        pcm_tx: mpsc::Sender<Vec<i16>>,
        mixer: Arc<AudioMixer>,
        require_input: bool,
    ) -> Result<Self> {
        let config = effective_config(config, &settings);
        let muted = Arc::new(AtomicBool::new(false));
        let rnnoise_enabled = Arc::new(AtomicBool::new(settings.rnnoise_enabled));
        let ai_model = Arc::new(AtomicU8::new(settings.ai_noise_model.to_u8()));
        let running = Arc::new(AtomicBool::new(true));

        let params = ThreadParams {
            config,
            settings,
            pcm_tx,
            mixer,
            muted: Arc::clone(&muted),
            rnnoise_enabled: Arc::clone(&rnnoise_enabled),
            ai_model: Arc::clone(&ai_model),
            running: Arc::clone(&running),
            meter: Arc::default(),
            require_input,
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
            ai_model,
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

    /// Selects the AI noise suppression model (live).
    pub fn set_ai_noise_model(&self, model: AiNoiseModel) {
        let prev = self.ai_model.swap(model.to_u8(), Ordering::Relaxed);
        if prev != model.to_u8() {
            info!(?model, "AI noise suppression model updated");
        }
    }

    /// Signals the audio thread to stop and waits for it to exit cleanly.
    pub fn stop(mut self) {
        self.shutdown();
    }

    fn shutdown(&mut self) {
        self.running.store(false, Ordering::Relaxed);
        if let Some(handle) = self.worker.take() {
            handle.thread().unpark();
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
    for t in &stats.tracks {
        let (r, p) = (&t.received, &t.playout);
        // Silent tracks are logged only when playback had trouble with them.
        if r.active_frames == 0 && p.underruns == 0 && p.trims == 0 {
            continue;
        }
        let level = r.active_dbfs().map(|d| format!("{d:.1}")).unwrap_or_else(|| "-inf".into());
        let troubled = r.near_clip > 0 || r.dips > 0 || p.trims > 0;
        macro_rules! emit {
            ($lvl:ident) => {
                $lvl!(
                    track = %t.key,
                    active_level_dbfs = %level,
                    peak_dbfs = format!("{:.1}", r.peak_dbfs()),
                    near_clip = r.near_clip,
                    dips = r.dips,
                    active_frames = r.active_frames,
                    frames = r.frames,
                    buffer_avg_ms = format!("{:.1}", p.level_avg_ms()),
                    buffer_max_ms = format!("{:.1}", p.level_max_ms()),
                    underruns = p.underruns,
                    trims = p.trims,
                    trimmed_ms = format!("{:.0}", p.trimmed_ms()),
                    speedup = p.speedup_requests,
                    slowdown = p.slowdown_requests,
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
    let mut env = CpalEnv {
        host: &host,
        params: &params,
        report_tx,
    };

    let now = std::time::Instant::now();
    let mut input = EndpointMonitor::new(Direction::Input, now);
    let mut output = EndpointMonitor::new(Direction::Output, now);
    match open_initial(&mut env, &mut input, &mut output, params.require_input, now) {
        Ok(events) => events.into_iter().for_each(emit_device_event),
        Err(err) => {
            error!(error = %format!("{err:#}"), "Failed to open audio input");
            let _ = ready_tx.send(Err(err));
            return;
        }
    }
    let _ = ready_tx.send(Ok(()));

    let agc_on = !params.settings.stereo_music_mode && agc_allowed_by_env();
    let aec_on = input_aec_enabled(&params);
    let mut mic_logged = std::time::Instant::now();
    while params.running.load(Ordering::Relaxed) {
        // T11: parks instead of sleeping in 25 ms steps (40 wake-ups/s for timers of
        // 300 ms and more); `shutdown` unparks the thread so stopping stays immediate.
        thread::park_timeout(MONITOR_TICK);
        if !params.running.load(Ordering::Relaxed) {
            break;
        }
        let now = std::time::Instant::now();
        for ev in input.tick(now, &mut env).into_iter().chain(output.tick(now, &mut env)) {
            emit_device_event(ev);
        }

        let mut mixer_stats = None;
        crate::audio_stats::drain_reports(&report_rx, |r| {
            if r.kind != "output" {
                return None;
            }
            info!(
                latency_ms = format!("{:.1}", params.mixer.output_latency_us() as f64 / 1000.0),
                "Playback latency (mixer to speaker)"
            );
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
                AiNoiseModel::from_u8(params.ai_model.load(Ordering::Relaxed)),
                agc_on && params.config.channels == 1,
                aec_on,
                params.mixer.input_controls().voice_filters(),
            );
            if !output.is_open() {
                // Without an output stream the mixer is never drained into the log.
                log_mixer_stats(&params.mixer.take_stats());
            }
        }
    }

    drop(output);
    drop(input);
    info!("Audio thread stopped");
}

// ---------------------------------------------------------------------------
// Device loss, re-opening and default-device following (audit A2)
// ---------------------------------------------------------------------------

/// How often the audio thread checks the streams (the shortest watchdog timer is
/// 250-300 ms, so a finer tick only cost wake-ups).
const MONITOR_TICK: Duration = Duration::from_millis(100);
/// A stream that reported an error and has not called back for this long is dead
/// (WASAPI stops its thread after an error; ALSA keeps polling a gone device).
const ERROR_STALL: Duration = Duration::from_millis(300);
/// Errors older than this no longer explain a stall.
const ERROR_RECENT: Duration = Duration::from_secs(2);
/// A stream without callbacks for this long is dead even without an error
/// (a PipeWire node that vanished, a system resume).
const SILENT_STALL: Duration = Duration::from_secs(2);
/// Re-open back-off: first attempt at once, then doubling up to the cap.
const REOPEN_FIRST_DELAY: Duration = Duration::from_millis(250);
const REOPEN_MAX_DELAY: Duration = Duration::from_secs(4);
/// How often the system default device is compared with the open one (Windows/macOS).
const DEFAULT_POLL: Duration = Duration::from_secs(2);
/// How often a missing preferred device is looked for while on the fallback.
const PREFERRED_POLL: Duration = Duration::from_secs(3);
/// Minimum interval between "stream error" warnings of one stream.
const ERROR_LOG_INTERVAL: Duration = Duration::from_secs(5);

/// Device change reported to the UI (`MediaEvent::AudioDeviceChanged`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AudioDeviceEvent {
    /// `"input"` or `"output"`.
    pub kind: &'static str,
    /// `"opened"` (open at start), `"unavailable"` (no device opens at start: listen-only
    /// or no playback, retrying), `"lost"` (stream died or the picked device is missing,
    /// re-opening), `"reopened"` (back after a loss or an unavailable start) or
    /// `"switched"` (followed the system default or got the preferred device back).
    pub state: &'static str,
    /// UI device id in use (`None` = system default). Unset for `"lost"`.
    pub device_id: Option<String>,
}

type DeviceEventSink = Box<dyn Fn(AudioDeviceEvent) + Send + Sync>;
static DEVICE_EVENT_SINK: std::sync::Mutex<Option<DeviceEventSink>> = std::sync::Mutex::new(None);

/// Installs the receiver of [`AudioDeviceEvent`]s (the LiveKit client forwards them to
/// the UI). Replaces any previous sink.
pub fn set_device_event_sink(sink: impl Fn(AudioDeviceEvent) + Send + Sync + 'static) {
    *DEVICE_EVENT_SINK.lock().unwrap_or_else(|p| p.into_inner()) = Some(Box::new(sink));
}

fn emit_device_event(event: AudioDeviceEvent) {
    info!(kind = event.kind, state = event.state, device = ?event.device_id, "Audio device event");
    if let Some(sink) = DEVICE_EVENT_SINK.lock().unwrap_or_else(|p| p.into_inner()).as_ref() {
        sink(event);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Direction {
    Input,
    Output,
}

impl Direction {
    fn kind(self) -> &'static str {
        match self {
            Direction::Input => "input",
            Direction::Output => "output",
        }
    }
}

/// Liveness of one cpal stream, written by its callbacks (allocation- and log-free:
/// ALSA calls the error callback in a loop while a device is gone).
#[derive(Debug, Default)]
struct StreamHealth {
    callbacks: AtomicU64,
    errors: AtomicU64,
    device_gone: AtomicBool,
}

impl StreamHealth {
    #[inline]
    fn on_callback(&self) {
        self.callbacks.fetch_add(1, Ordering::Relaxed);
    }

    fn on_error(&self, err: &cpal::StreamError) {
        self.errors.fetch_add(1, Ordering::Relaxed);
        if matches!(err, cpal::StreamError::DeviceNotAvailable) {
            self.device_gone.store(true, Ordering::Relaxed);
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Verdict {
    Healthy,
    /// New errors while the stream keeps running (logged, not fatal).
    Errors(u64),
    Dead(&'static str),
}

/// Decides from the health counters whether a stream is still alive.
#[derive(Debug)]
struct Watchdog {
    last_callbacks: u64,
    last_progress: Instant,
    seen_errors: u64,
    last_error: Option<Instant>,
}

impl Watchdog {
    fn new(now: Instant) -> Self {
        Self {
            last_callbacks: 0,
            last_progress: now,
            seen_errors: 0,
            last_error: None,
        }
    }

    fn check(&mut self, now: Instant, callbacks: u64, errors: u64, device_gone: bool) -> Verdict {
        if device_gone {
            return Verdict::Dead("device_not_available");
        }
        if callbacks != self.last_callbacks {
            self.last_callbacks = callbacks;
            self.last_progress = now;
        }
        let new_errors = errors.saturating_sub(self.seen_errors);
        if new_errors > 0 {
            self.seen_errors = errors;
            self.last_error = Some(now);
        }
        let stalled = now.saturating_duration_since(self.last_progress);
        let recent_error = self
            .last_error
            .is_some_and(|t| now.saturating_duration_since(t) <= ERROR_RECENT);
        if recent_error && stalled >= ERROR_STALL {
            Verdict::Dead("stream_error")
        } else if stalled >= SILENT_STALL {
            Verdict::Dead("stalled")
        } else if new_errors > 0 {
            Verdict::Errors(new_errors)
        } else {
            Verdict::Healthy
        }
    }
}

/// A stream that opened, with what the monitor needs to know about it.
struct Opened<S> {
    /// Kept alive here: dropping it closes the stream.
    #[allow(dead_code)]
    stream: S,
    health: Arc<StreamHealth>,
    /// cpal name of the opened device (compared with the system default).
    device_name: String,
    /// `true` when the device the user picked (or the default, if they picked none) opened.
    on_requested: bool,
    /// UI id of the opened device (`None` = system default).
    device_id: Option<String>,
}

/// Opens the microphone and the speakers when the pipeline starts.
///
/// Neither failure stops the call any more: a computer without a microphone (or with
/// PipeWire/ALSA refusing the capture) joins listen-only, and one without speakers
/// still speaks; both monitors keep retrying and report `"reopened"` once a device
/// appears. Only `require_input` (a microphone the user just picked) turns a failed
/// input into an error, so the caller can go back to the previous one.
fn open_initial<S>(
    env: &mut impl DeviceEnv<S>,
    input: &mut EndpointMonitor<S>,
    output: &mut EndpointMonitor<S>,
    require_input: bool,
    now: Instant,
) -> Result<Vec<AudioDeviceEvent>> {
    let mut events = Vec::new();
    match env.open(Direction::Input) {
        Ok(opened) => {
            events.push(input.event("opened", opened.device_id.clone()));
            input.attach(opened, now);
        }
        Err(err) if require_input => return Err(err),
        Err(err) => {
            let state = missing_state(env, Direction::Input);
            warn!(error = %format!("{err:#}"), state, "Microphone unavailable; joining listen-only and retrying in the background");
            events.push(input.fail_initial(now, state));
        }
    }
    match env.open(Direction::Output) {
        Ok(opened) => output.attach(opened, now),
        Err(err) => {
            let state = missing_state(env, Direction::Output);
            warn!(error = %format!("{err:#}"), state, "Audio output unavailable; retrying in the background");
            events.push(output.fail_initial(now, state));
        }
    }
    Ok(events)
}

/// `"lost"`: the device the user picked is missing (it may come back);
/// `"unavailable"`: not even the system default opens (no device at all).
fn missing_state<S>(env: &impl DeviceEnv<S>, dir: Direction) -> &'static str {
    if env.wants_default(dir) {
        "unavailable"
    } else {
        "lost"
    }
}

/// What the monitor needs from the platform (cpal in production, a fake in tests).
trait DeviceEnv<S> {
    fn open(&mut self, dir: Direction) -> Result<Opened<S>>;
    /// cpal name of the current system default device.
    fn default_name(&mut self, dir: Direction) -> Option<String>;
    /// Whether the user's preferred device is present right now.
    fn preferred_present(&mut self, dir: Direction) -> bool;
    /// `true` when the user left the device on "Predeterminado".
    fn wants_default(&self, dir: Direction) -> bool;
    /// Whether to follow changes of the system default (not needed with PipeWire).
    fn follows_default(&self) -> bool;
}

struct Live<S> {
    opened: Opened<S>,
    watchdog: Watchdog,
}

/// Keeps one direction (microphone or speakers) open: reopens after a loss with
/// back-off, follows the system default and takes the preferred device back.
struct EndpointMonitor<S> {
    dir: Direction,
    live: Option<Live<S>>,
    /// Next re-open attempt and the back-off after it.
    retry_at: Option<Instant>,
    backoff: Duration,
    failed_attempts: u32,
    last_default_poll: Instant,
    last_preferred_poll: Instant,
    last_error_log: Option<Instant>,
}

impl<S> EndpointMonitor<S> {
    fn new(dir: Direction, now: Instant) -> Self {
        Self {
            dir,
            live: None,
            retry_at: None,
            backoff: REOPEN_FIRST_DELAY,
            failed_attempts: 0,
            last_default_poll: now,
            last_preferred_poll: now,
            last_error_log: None,
        }
    }

    fn is_open(&self) -> bool {
        self.live.is_some()
    }

    fn attach(&mut self, opened: Opened<S>, now: Instant) {
        self.live = Some(Live {
            opened,
            watchdog: Watchdog::new(now),
        });
        self.retry_at = None;
        self.backoff = REOPEN_FIRST_DELAY;
        self.failed_attempts = 0;
        self.last_default_poll = now;
        self.last_preferred_poll = now;
    }

    /// The first open failed: retry in the background. `state` is `"lost"` while a
    /// device the user picked is missing, `"unavailable"` when there is none at all.
    fn fail_initial(&mut self, now: Instant, state: &'static str) -> AudioDeviceEvent {
        self.retry_at = Some(now + self.backoff);
        self.event(state, None)
    }

    fn event(&self, state: &'static str, device_id: Option<String>) -> AudioDeviceEvent {
        AudioDeviceEvent {
            kind: self.dir.kind(),
            state,
            device_id,
        }
    }

    /// One monitor step; returns the events to report.
    fn tick(&mut self, now: Instant, env: &mut impl DeviceEnv<S>) -> Vec<AudioDeviceEvent> {
        let mut events = Vec::new();
        let kind = self.dir.kind();

        if let Some(live) = self.live.as_mut() {
            let h = &live.opened.health;
            let verdict = live.watchdog.check(
                now,
                h.callbacks.load(Ordering::Relaxed),
                h.errors.load(Ordering::Relaxed),
                h.device_gone.load(Ordering::Relaxed),
            );
            match verdict {
                Verdict::Healthy => {}
                Verdict::Errors(n) => {
                    if self
                        .last_error_log
                        .map_or(true, |t| now.saturating_duration_since(t) >= ERROR_LOG_INTERVAL)
                    {
                        self.last_error_log = Some(now);
                        warn!(kind, new_errors = n, "cpal stream error (stream still running)");
                    }
                }
                Verdict::Dead(reason) => {
                    warn!(kind, reason, device = %live.opened.device_name, "Audio device lost; re-opening");
                    self.live = None; // drops (closes) the dead stream first
                    self.retry_at = Some(now);
                    self.backoff = REOPEN_FIRST_DELAY;
                    self.failed_attempts = 0;
                    events.push(self.event("lost", None));
                }
            }
        }

        if self.live.is_none() {
            if self.retry_at.is_some_and(|t| now >= t) {
                match env.open(self.dir) {
                    Ok(opened) => {
                        info!(kind, device = %opened.device_name, attempts = self.failed_attempts + 1, "Audio device re-opened");
                        let id = opened.device_id.clone();
                        self.attach(opened, now);
                        events.push(self.event("reopened", id));
                    }
                    Err(err) => {
                        self.failed_attempts += 1;
                        if self.failed_attempts == 1 || self.failed_attempts % 10 == 0 {
                            warn!(kind, attempts = self.failed_attempts, error = %format!("{err:#}"), "Audio device re-open failed; retrying");
                        }
                        self.retry_at = Some(now + self.backoff);
                        self.backoff = (self.backoff * 2).min(REOPEN_MAX_DELAY);
                    }
                }
            }
            return events;
        }

        // Healthy and open: should another device be used?
        let mut switch_reason = None;
        if let Some(live) = self.live.as_ref() {
            let opened = &live.opened;
            if env.follows_default()
                && (env.wants_default(self.dir) || !opened.on_requested)
                && now.saturating_duration_since(self.last_default_poll) >= DEFAULT_POLL
            {
                self.last_default_poll = now;
                if let Some(default) = env.default_name(self.dir) {
                    if default != opened.device_name {
                        switch_reason = Some("default_changed");
                    }
                }
            }
            if switch_reason.is_none()
                && !opened.on_requested
                && now.saturating_duration_since(self.last_preferred_poll) >= PREFERRED_POLL
            {
                self.last_preferred_poll = now;
                if env.preferred_present(self.dir) {
                    switch_reason = Some("preferred_back");
                }
            }
        }
        if let Some(reason) = switch_reason {
            info!(kind, reason, "Switching audio device");
            self.live = None;
            match env.open(self.dir) {
                Ok(opened) => {
                    let id = opened.device_id.clone();
                    self.attach(opened, now);
                    events.push(self.event("switched", id));
                }
                Err(err) => {
                    warn!(kind, error = %format!("{err:#}"), "Audio device switch failed; re-opening");
                    self.retry_at = Some(now + self.backoff);
                    events.push(self.event("lost", None));
                }
            }
        }
        events
    }
}

/// The real platform: opens cpal streams with the pipeline parameters.
struct CpalEnv<'a> {
    host: &'a cpal::Host,
    params: &'a ThreadParams,
    report_tx: std::sync::mpsc::SyncSender<IoReport>,
}

impl CpalEnv<'_> {
    fn requested(&self, dir: Direction) -> Option<&str> {
        match dir {
            Direction::Input => self.params.settings.input_device_id.as_deref(),
            Direction::Output => self.params.settings.output_device_id.as_deref(),
        }
        .map(str::trim)
        .filter(|id| !id.is_empty())
    }
}

impl DeviceEnv<cpal::Stream> for CpalEnv<'_> {
    fn open(&mut self, dir: Direction) -> Result<Opened<cpal::Stream>> {
        let health = Arc::new(StreamHealth::default());
        let (stream, device_name, found) = match dir {
            Direction::Input => open_input_stream(self.host, self.params, self.report_tx.clone(), Arc::clone(&health))?,
            Direction::Output => open_output_stream(self.host, self.params, self.report_tx.clone(), Arc::clone(&health))?,
        };
        stream
            .play()
            .with_context(|| format!("Failed to start cpal {} stream", dir.kind()))?;
        let requested = self.requested(dir).map(str::to_string);
        // A `pw:` node that vanished silently falls back to the default inside PipeWire.
        let on_requested = match &requested {
            None => true,
            Some(id) if crate::devices::pipewire_node(Some(id)).is_some() => self.preferred_present(dir),
            Some(_) => found,
        };
        Ok(Opened {
            stream,
            health,
            device_name,
            device_id: if on_requested { requested } else { None },
            on_requested,
        })
    }

    fn default_name(&mut self, dir: Direction) -> Option<String> {
        match dir {
            Direction::Input => self.host.default_input_device(),
            Direction::Output => self.host.default_output_device(),
        }
        .and_then(|d| d.name().ok())
    }

    fn preferred_present(&mut self, dir: Direction) -> bool {
        let Some(id) = self.requested(dir) else {
            return true;
        };
        if id.starts_with(crate::devices::PIPEWIRE_ID_PREFIX) {
            #[cfg(target_os = "linux")]
            {
                return crate::devices::list_pipewire_devices().is_some_and(|(inputs, outputs)| {
                    let list = if dir == Direction::Input { inputs } else { outputs };
                    list.iter().any(|d| d.id == id)
                });
            }
            #[cfg(not(target_os = "linux"))]
            return false;
        }
        let names: Vec<String> = match dir {
            Direction::Input => self.host.input_devices().map(|d| d.filter_map(|d| d.name().ok()).collect()),
            Direction::Output => self.host.output_devices().map(|d| d.filter_map(|d| d.name().ok()).collect()),
        }
        .unwrap_or_default();
        select_device_index(&names, Some(id)).is_some()
    }

    fn wants_default(&self, dir: Direction) -> bool {
        self.requested(dir).is_none()
    }

    fn follows_default(&self) -> bool {
        // PipeWire (pipewire-alsa "default") already moves our streams to the new default.
        cfg!(not(target_os = "linux"))
    }
}

/// Echo cancellation runs for mono speech capture unless disabled by the environment.
fn input_aec_enabled(params: &ThreadParams) -> bool {
    !params.settings.stereo_music_mode
        && aec::aec_allowed_by_env()
        && aec::aec_supported(params.config.sample_rate, params.config.channels)
}

// ---------------------------------------------------------------------------
// Device selection & format negotiation
// ---------------------------------------------------------------------------

/// What to open for a requested device id.
#[derive(Debug, PartialEq, Eq)]
enum DeviceRoute<'a> {
    /// A cpal device by name, or the default one (`None`).
    Named(Option<&'a str>),
    /// An ALSA PCM name with arguments, opened directly (Linux).
    Pcm(String),
}

/// Maps a requested device id to what to open: a `pw:<node>` id opens PipeWire's
/// ALSA PCM with the node as its argument, `pipewire:NODE="<node>"` (if the node is
/// gone, PipeWire falls back to the default device). Other ids are cpal names.
///
/// Audit N9: this used to set `PIPEWIRE_NODE` with `std::env::set_var` while
/// libwebrtc, PipeWire and D-Bus threads were already running; `setenv` can move
/// `environ` under a concurrent `getenv` and crash. The argument needs no global state.
fn route_device(requested: Option<&str>) -> DeviceRoute<'_> {
    match crate::devices::pipewire_node(requested) {
        Some(node) => match pipewire_pcm_name(node) {
            Some(pcm) if cfg!(target_os = "linux") => DeviceRoute::Pcm(pcm),
            // A name the ALSA argument syntax cannot quote: PipeWire's default device.
            _ => DeviceRoute::Named(Some("pipewire")),
        },
        None if requested.is_some_and(|r| r.starts_with(crate::devices::PIPEWIRE_ID_PREFIX)) => {
            DeviceRoute::Named(None)
        }
        None => DeviceRoute::Named(requested),
    }
}

/// `pipewire:NODE="<node>"`, or `None` if `node` cannot go inside ALSA's quotes.
fn pipewire_pcm_name(node: &str) -> Option<String> {
    if node.chars().any(|c| c == '"' || c == '\\' || c.is_control()) {
        return None;
    }
    Some(format!("pipewire:NODE=\"{node}\""))
}

/// Opens the device `route` names for `dir`; `bool` = it is the requested one.
fn open_routed_device(host: &cpal::Host, route: DeviceRoute<'_>, dir: Direction) -> Result<(cpal::Device, bool)> {
    let kind = if dir == Direction::Input { "input" } else { "output" };
    let requested = match route {
        DeviceRoute::Named(requested) => requested,
        #[cfg(target_os = "linux")]
        DeviceRoute::Pcm(pcm) => {
            let device = cpal::platform::alsa_device_with_pcm_name(pcm.clone());
            let usable = match dir {
                Direction::Input => device.default_input_config().is_ok(),
                Direction::Output => device.default_output_config().is_ok(),
            };
            if usable {
                return Ok((device, true));
            }
            warn!(pcm = %pcm, kind, "PipeWire ALSA PCM unavailable; using the default device");
            return pick_routed_default(host, dir, kind).map(|(d, _)| (d, false));
        }
        #[cfg(not(target_os = "linux"))]
        DeviceRoute::Pcm(_) => None,
    };
    match dir {
        Direction::Input => {
            let devices = host.input_devices().context("Failed to enumerate audio input devices")?;
            pick_device(devices, host.default_input_device(), requested, kind)
        }
        Direction::Output => {
            let devices = host.output_devices().context("Failed to enumerate audio output devices")?;
            pick_device(devices, host.default_output_device(), requested, kind)
        }
    }
}

#[cfg(target_os = "linux")]
fn pick_routed_default(host: &cpal::Host, dir: Direction, kind: &str) -> Result<(cpal::Device, bool)> {
    let default = match dir {
        Direction::Input => host.default_input_device(),
        Direction::Output => host.default_output_device(),
    };
    pick_device(std::iter::empty(), default, None, kind)
}

/// Picks the index of `requested` in `names` (exact match, then case-insensitive).
fn select_device_index(names: &[String], requested: Option<&str>) -> Option<usize> {
    let requested = requested.map(str::trim).filter(|r| !r.is_empty())?;
    names
        .iter()
        .position(|n| n == requested)
        .or_else(|| names.iter().position(|n| n.eq_ignore_ascii_case(requested)))
}

/// Returns the device and whether it is the requested one (`false` = fell back to the
/// default because the requested device is missing).
fn pick_device(
    devices: impl Iterator<Item = cpal::Device>,
    default: Option<cpal::Device>,
    requested: Option<&str>,
    kind: &str,
) -> Result<(cpal::Device, bool)> {
    if requested.is_some() {
        let mut devices: Vec<cpal::Device> = devices.collect();
        let names: Vec<String> = devices
            .iter()
            .map(|d| d.name().unwrap_or_default())
            .collect();
        if let Some(idx) = select_device_index(&names, requested) {
            return Ok((devices.swap_remove(idx), true));
        }
        // A missing Windows microphone must never open a different input.
        #[cfg(target_os = "windows")]
        if kind == "input" {
            return Err(anyhow!("Selected microphone unavailable"));
        }
        warn!(requested = ?requested, kind, "Requested audio device not found; using default");
    }
    default
        .map(|d| (d, requested.is_none()))
        .ok_or_else(|| anyhow!("No default audio {kind} device available"))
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

/// Opens the microphone; returns the stream, the device name and whether the requested
/// device was found.
fn open_input_stream(
    host: &cpal::Host,
    params: &ThreadParams,
    report_tx: std::sync::mpsc::SyncSender<IoReport>,
    health: Arc<StreamHealth>,
) -> Result<(cpal::Stream, String, bool)> {
    #[cfg(not(target_os = "windows"))]
    let route = route_device(params.settings.input_device_id.as_deref());
    #[cfg(target_os = "windows")]
    let route = DeviceRoute::Named(params.settings.input_device_id.as_deref());
    let (device, found) = open_routed_device(host, route, Direction::Input)?;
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
    let aec_enabled = input_aec_enabled(params);
    info!(agc_enabled, aec_enabled, "Microphone speech AGC and echo cancellation");
    if params.settings.stereo_music_mode {
        // Not a bug: music mode sends the microphone untouched (logs show
        // `denoise=false agc=false aec=false`). Users who complain about noise often have it on.
        warn!("Music mode (stereo): the microphone is sent without noise suppression, echo cancellation or AGC");
    }
    let make_processor = || {
        let mut processor = CaptureProcessor::new(
            &params.config,
            neg.sample_rate,
            neg.channels,
            Arc::clone(&params.muted),
            Arc::clone(&params.rnnoise_enabled),
            params.pcm_tx.clone(),
            agc_enabled,
            params.mixer.input_controls(),
        );
        processor.set_meter(Arc::clone(&params.meter));
        processor.set_ai_model_handle(Arc::clone(&params.ai_model));
        processor.enable_deepfilter(Arc::clone(&params.meter.dfn));
        // The APM also runs without AEC (env opt-out) for its noise suppression.
        let speech = !params.settings.stereo_music_mode
            && aec::aec_supported(params.config.sample_rate, params.config.channels);
        processor.aec = speech.then(|| {
            EchoCanceller::with_stages(
                Arc::clone(&params.mixer),
                Arc::clone(&params.meter.aec),
                aec_enabled,
                denoise_plan(
                    params.mixer.input_controls().voice_filters().noise_suppression,
                    params.rnnoise_enabled.load(Ordering::Relaxed),
                    AiNoiseModel::from_u8(params.ai_model.load(Ordering::Relaxed)),
                    true,
                    denoise_override(),
                )
                .webrtc_ns,
            )
        });
        processor
    };
    let stats = || IoStats::new("input", neg.sample_rate, neg.channels, Some(report_tx.clone()));
    let build = |cfg: &StreamConfig| match neg.format {
        SampleFormat::F32 => build_input::<f32>(&device, cfg, make_processor(), stats(), Arc::clone(&health)),
        SampleFormat::I16 => build_input::<i16>(&device, cfg, make_processor(), stats(), Arc::clone(&health)),
        SampleFormat::I32 => build_input::<i32>(&device, cfg, make_processor(), stats(), Arc::clone(&health)),
        SampleFormat::U16 => build_input::<u16>(&device, cfg, make_processor(), stats(), Arc::clone(&health)),
        SampleFormat::F64 => build_input::<f64>(&device, cfg, make_processor(), stats(), Arc::clone(&health)),
        SampleFormat::U8 => build_input::<u8>(&device, cfg, make_processor(), stats(), Arc::clone(&health)),
        other => Err(anyhow!("Unsupported cpal input sample format: {other:?}")),
    };

    // A3 (second part): ask for ~10 ms capture periods instead of the 25-43 ms default,
    // so `NativeAudioSource` gets its 10 ms frames evenly (and ~30 ms sooner).
    let mut cfg = stream_config(&neg);
    if let Some(frames) = mic_buffer_frames(neg.sample_rate) {
        cfg.buffer_size = cpal::BufferSize::Fixed(frames);
        match build(&cfg) {
            Ok(stream) => {
                info!(buffer_frames = frames, "Microphone opened with a short capture period");
                return Ok((stream, name, found));
            }
            Err(err) => {
                warn!(buffer_frames = frames, error = %format!("{err:#}"), "Short capture period refused; using the device default");
                cfg.buffer_size = cpal::BufferSize::Default;
            }
        }
    }
    let stream = build(&cfg).context("Failed to build cpal input stream")?;
    Ok((stream, name, found))
}

/// Environment variable with the microphone period in ms (`0` = device default).
const MIC_PERIOD_ENV: &str = "DISCORD2_MIC_PERIOD_MS";
const MIC_PERIOD_DEFAULT_MS: u32 = 10;

/// cpal buffer size that yields ~10 ms capture callbacks, or `None` for the default.
/// Only on Linux: cpal's ALSA backend uses a quarter of a fixed buffer as the period
/// (WASAPI in shared mode already calls back every 10 ms).
fn mic_buffer_frames(rate: u32) -> Option<u32> {
    let period_ms = std::env::var(MIC_PERIOD_ENV)
        .ok()
        .and_then(|v| v.trim().parse::<u32>().ok())
        .unwrap_or(MIC_PERIOD_DEFAULT_MS)
        .min(100);
    alsa_buffer_for_period(rate, period_ms).filter(|_| cfg!(target_os = "linux"))
}

fn alsa_buffer_for_period(rate: u32, period_ms: u32) -> Option<u32> {
    (period_ms > 0 && rate > 0).then(|| rate * period_ms / 1000 * 4)
}

fn build_input<T>(
    device: &cpal::Device,
    config: &StreamConfig,
    mut processor: CaptureProcessor,
    mut stats: IoStats,
    health: Arc<StreamHealth>,
) -> Result<cpal::Stream>
where
    T: SizedSample,
    i16: FromSample<T>,
{
    let err_health = Arc::clone(&health);
    let rate = config.sample_rate.0.max(1) as u64;
    let channels = config.channels.max(1) as u64;
    Ok(device.build_input_stream(
        config,
        move |data: &[T], info: &cpal::InputCallbackInfo| {
            crate::gpu::register_audio_thread();
            health.on_callback();
            stats.on_callback(data.len());
            let ts = info.timestamp();
            let latency_us = ts
                .callback
                .duration_since(&ts.capture)
                .map(|d| d.as_micros().min(u32::MAX as u128) as u32)
                // No timestamp: assume the block was captured over one period.
                .unwrap_or((data.len() as u64 / channels * 1_000_000 / rate) as u32);
            processor.set_capture_latency_us(latency_us);
            processor.process(data)
        },
        move |err| err_health.on_error(&err),
        None,
    )?)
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
/// Below this denoiser speech probability a frame counts as noise for the AGC.
const AGC_VAD_MIN: f32 = 0.3;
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
        self.process_with_vad(frame, None);
    }

    /// Like [`SpeechAgc::process`], with the denoiser's speech probability: a frame the
    /// denoiser calls noise is never boosted (otherwise the AGC raised the suppressor's
    /// residue between syllables by up to +15 dB: "breathing" background, musical noise).
    pub(crate) fn process_with_vad(&mut self, frame: &mut [i16], vad: Option<f32>) {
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
        let speech = rms.is_finite()
            && rms >= AGC_NOISE_GATE_RMS
            && rms >= floor * AGC_SPEECH_SNR
            && vad.map_or(true, |p| p >= AGC_VAD_MIN);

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

/// Linear gain of an attenuation limit in dB (`≥ 100` = no limit).
pub(crate) fn atten_limit_gain(db: f32) -> f32 {
    if !db.is_finite() || db >= 100.0 {
        0.0
    } else {
        10f32.powf(-db.max(0.0) / 20.0)
    }
}

/// `nnnoiseless` wrapper that regroups arbitrary chunks into 480-sample frames.
struct Denoiser {
    state: Box<DenoiseState<'static>>,
    pending: Vec<f32>,
    frame_out: Vec<f32>,
    /// Previous input frame: RNNoise's output lags its input by exactly one frame, so this
    /// is the original aligned with the output, mixed back for the attenuation limit.
    previous: Vec<f32>,
}

impl Denoiser {
    fn new() -> Self {
        Self {
            state: DenoiseState::new(),
            pending: Vec::with_capacity(RNNOISE_FRAME_SIZE),
            frame_out: vec![0.0; RNNOISE_FRAME_SIZE],
            previous: vec![0.0; RNNOISE_FRAME_SIZE],
        }
    }

    /// Denoises `input` (48 kHz mono), appending complete frames to `out`.
    /// Leftover samples (< 480) stay pending until the next call. Returns RNNoise's voice
    /// probability of the last complete frame, if any. `limit`: linear gain of the
    /// attenuation limit ([`atten_limit_gain`]); nothing is lowered further than that.
    fn process(&mut self, input: &[i16], out: &mut Vec<i16>, limit: f32) -> Option<f32> {
        let mut vad = None;
        for &s in input {
            // nnnoiseless expects f32 samples in i16 range.
            self.pending.push(s as f32);
            if self.pending.len() == RNNOISE_FRAME_SIZE {
                vad = Some(self.state.process_frame(&mut self.frame_out, &self.pending));
                out.extend(self.frame_out.iter().zip(&self.previous).map(|(&v, &dry)| {
                    let v = v + limit * (dry - v);
                    v.round().clamp(i16::MIN as f32, i16::MAX as f32) as i16
                }));
                std::mem::swap(&mut self.previous, &mut self.pending);
                self.pending.clear();
            }
        }
        vad
    }

    /// Emits pending samples unprocessed (used when suppression is switched off).
    fn flush_raw(&mut self, out: &mut Vec<i16>) {
        out.extend(self.pending.drain(..).map(|v| v as i16));
    }

    fn discard_pending(&mut self) {
        self.pending.clear();
    }
}

/// Last stage of the capture chain, after noise suppression: voice filters, speech AGC,
/// gate, meter and hand-off to LiveKit. Runs in the cpal callback, or in the
/// DeepFilterNet worker (which owns its own copy, see [`denoise_dfn`]).
pub(crate) struct CaptureTail {
    agc: Option<SpeechAgc>,
    input: Arc<InputControls>,
    meter: Option<Arc<MicMeter>>,
    /// High-pass, clarity and noise gate (speech mode).
    filters: Option<VoiceFilters>,
    pcm_tx: mpsc::Sender<Vec<i16>>,
    dropped_frames: u64,
}

impl CaptureTail {
    fn new(
        agc: bool,
        speech: bool,
        input: Arc<InputControls>,
        meter: Option<Arc<MicMeter>>,
        pcm_tx: mpsc::Sender<Vec<i16>>,
    ) -> Self {
        Self {
            agc: agc.then(SpeechAgc::new),
            input,
            meter,
            filters: speech.then(VoiceFilters::new),
            pcm_tx,
            dropped_frames: 0,
        }
    }

    /// Same configuration, fresh state (for the DeepFilterNet worker).
    fn fresh_copy(&self) -> Self {
        Self::new(
            self.agc.is_some(),
            self.filters.is_some(),
            Arc::clone(&self.input),
            self.meter.clone(),
            self.pcm_tx.clone(),
        )
    }

    /// Processes and sends one 10 ms frame. `vad`: speech probability of the denoiser.
    pub(crate) fn emit(&mut self, mut frame: Vec<i16>, muted: bool, vad: Option<f32>) {
        // T12: muted frames are zeros and the publication is muted: no AGC/filters.
        if !muted {
            let filters = self.input.voice_filters();
            if let Some(f) = self.filters.as_mut() {
                f.pre_agc(&mut frame, filters);
            }
            if let Some(agc) = self.agc.as_mut() {
                agc.process_with_vad(&mut frame, vad);
            }
            if let Some(f) = self.filters.as_mut() {
                f.post_agc(&mut frame, filters, vad);
            }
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

/// AI noise suppression model used when "Supresión de ruido IA" is on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AiNoiseModel {
    /// nnnoiseless (RNNoise, 2018 model): ~10 ms, almost free; default for old frontends.
    #[default]
    Rnnoise,
    /// DeepFilterNet3: much better on non-stationary noise; 40 ms, ~1-3 ms CPU per frame.
    Deepfilter,
}

impl AiNoiseModel {
    fn to_u8(self) -> u8 {
        match self {
            Self::Rnnoise => 0,
            Self::Deepfilter => 1,
        }
    }

    fn from_u8(v: u8) -> Self {
        if v == 1 {
            Self::Deepfilter
        } else {
            Self::Rnnoise
        }
    }
}

/// `DISCORD2_DENOISE` override for A/B tests: `off` (no noise suppression at all),
/// `webrtc` (standard only), `rnnoise`, `dfn`/`deepfilter`. Unset: the user's settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DenoiseOverride {
    Off,
    Webrtc,
    Ai(AiNoiseModel),
}

pub(crate) const DENOISE_ENV: &str = "DISCORD2_DENOISE";

fn parse_denoise_override(v: &str) -> Option<DenoiseOverride> {
    match v.trim().to_ascii_lowercase().as_str() {
        "off" | "none" | "0" => Some(DenoiseOverride::Off),
        "webrtc" | "standard" | "estandar" => Some(DenoiseOverride::Webrtc),
        "rnnoise" => Some(DenoiseOverride::Ai(AiNoiseModel::Rnnoise)),
        "dfn" | "deepfilter" | "deepfilternet" => Some(DenoiseOverride::Ai(AiNoiseModel::Deepfilter)),
        _ => None,
    }
}

pub(crate) fn denoise_override() -> Option<DenoiseOverride> {
    static CACHE: std::sync::OnceLock<Option<DenoiseOverride>> = std::sync::OnceLock::new();
    *CACHE.get_or_init(|| {
        let v = std::env::var(DENOISE_ENV).ok()?;
        let parsed = parse_denoise_override(&v);
        match parsed {
            Some(o) => info!(?o, "Noise suppression forced by {DENOISE_ENV}"),
            None => warn!(value = %v, "Ignoring unknown {DENOISE_ENV} value"),
        }
        parsed
    })
}

/// Which suppressor runs for a frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DenoisePlan {
    /// WebRTC NS inside the APM.
    webrtc_ns: bool,
    /// AI model (if any).
    ai: Option<AiNoiseModel>,
}

fn denoise_plan(
    ns_setting: bool,
    ai_setting: bool,
    model: AiNoiseModel,
    ai_capable: bool,
    forced: Option<DenoiseOverride>,
) -> DenoisePlan {
    let (ns, ai) = match forced {
        Some(DenoiseOverride::Off) => (false, None),
        Some(DenoiseOverride::Webrtc) => (true, None),
        Some(DenoiseOverride::Ai(m)) => (false, Some(m)),
        None => (ns_setting, ai_setting.then_some(model)),
    };
    let ai = ai.filter(|_| ai_capable);
    // WebRTC NS unless an AI model replaces it (both would over-process).
    DenoisePlan { webrtc_ns: ns && ai.is_none(), ai }
}

/// 4th-order Butterworth low-pass (two biquads) at 48 kHz mono, used after upsampling a
/// microphone that does not offer 48 kHz (Bluetooth HFP at 16 kHz, 8/22/32 kHz USB): the
/// linear resampler leaves spectral images above the original Nyquist that sound metallic
/// and that the noise suppressors mistake for noise (or speech).
#[derive(Debug, Clone)]
struct AntiImageFilter {
    stages: [(f32, f32, f32, f32, f32, f32, f32); 2],
}

impl AntiImageFilter {
    /// `None` when no filter is needed (device rate ≥ 44.1 kHz: images are inaudible).
    fn for_rates(device_rate: u32, target_rate: u32) -> Option<Self> {
        if device_rate >= 44_100 || device_rate >= target_rate || target_rate == 0 {
            return None;
        }
        let fc = 0.42 * device_rate as f64;
        let w = 2.0 * std::f64::consts::PI * fc / target_rate as f64;
        let (cos, sin) = (w.cos(), w.sin());
        // Butterworth 4th order: Q of the two sections.
        let qs = [0.541_196_1, 1.306_563];
        let mut stages = [(0.0f32, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0); 2];
        for (st, q) in stages.iter_mut().zip(qs) {
            let alpha = sin / (2.0 * q);
            let a0 = 1.0 + alpha;
            let b0 = (1.0 - cos) / 2.0 / a0;
            let b1 = (1.0 - cos) / a0;
            let a1 = -2.0 * cos / a0;
            let a2 = (1.0 - alpha) / a0;
            *st = (b0 as f32, b1 as f32, b0 as f32, a1 as f32, a2 as f32, 0.0, 0.0);
        }
        Some(Self { stages })
    }

    fn process(&mut self, samples: &mut [i16]) {
        for s in samples.iter_mut() {
            let mut x = *s as f32;
            for (b0, b1, b2, a1, a2, z1, z2) in self.stages.iter_mut() {
                let y = *b0 * x + *z1;
                *z1 = *b1 * x - *a1 * y + *z2;
                *z2 = *b2 * x - *a2 * y;
                x = y;
            }
            *s = x.round().clamp(i16::MIN as f32, i16::MAX as f32) as i16;
        }
    }
}

/// All state owned by the input callback.
struct CaptureProcessor {
    resampler: StreamingResampler,
    anti_image: Option<AntiImageFilter>,
    denoiser: Option<Denoiser>,
    /// "Supresión de ruido IA" on/off, and which model.
    rnnoise_enabled: Arc<AtomicBool>,
    ai_model: Arc<AtomicU8>,
    muted: Arc<AtomicBool>,
    frame_len: usize,
    converted: Vec<i16>,
    resampled: Vec<i16>,
    staged: Vec<i16>,
    tail: CaptureTail,
    input: Arc<InputControls>,
    /// Echo canceller (speech mode), first stage after resampling.
    aec: Option<EchoCanceller>,
    aec_out: Vec<i16>,
    /// RNNoise voice probability of the latest frame (`None` while it is off).
    vad: Option<f32>,
    /// DeepFilterNet3 worker (speech mode, spawned by [`CaptureProcessor::enable_deepfilter`]).
    dfn: Option<denoise_dfn::DfnWorker>,
    /// Frames currently going through the worker (for the switch log).
    dfn_active: bool,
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
            anti_image: if target.channels == 1 {
                AntiImageFilter::for_rates(device_rate, target.sample_rate)
            } else {
                None
            },
            denoiser: denoise_capable.then(Denoiser::new),
            rnnoise_enabled,
            ai_model: Arc::new(AtomicU8::new(AiNoiseModel::default().to_u8())),
            muted,
            frame_len,
            converted: Vec::with_capacity(frame_len * 4),
            resampled: Vec::with_capacity(frame_len * 4),
            staged: Vec::with_capacity(frame_len * 4),
            // AGC targets speech: only for mono capture (stereo = music mode).
            tail: CaptureTail::new(
                agc_enabled && target.channels == 1,
                denoise_capable,
                Arc::clone(&input),
                None,
                pcm_tx,
            ),
            input,
            aec: None,
            aec_out: Vec::with_capacity(frame_len * 4),
            vad: None,
            dfn: None,
            dfn_active: false,
        }
    }

    fn set_meter(&mut self, meter: Arc<MicMeter>) {
        self.tail.meter = Some(meter);
    }

    /// Shares the pipeline's AI model selection.
    fn set_ai_model_handle(&mut self, model: Arc<AtomicU8>) {
        self.ai_model = model;
    }

    /// Spawns the DeepFilterNet3 worker (idle until selected). Call after `set_meter`,
    /// outside the callback. No-op outside speech mode.
    fn enable_deepfilter(&mut self, stats: Arc<denoise_dfn::DfnStats>) {
        if self.denoiser.is_none() || self.dfn.is_some() {
            return;
        }
        match denoise_dfn::DfnWorker::spawn(self.tail.fresh_copy(), stats) {
            Ok(w) => self.dfn = Some(w),
            Err(err) => warn!(error = %err, "Could not start the DeepFilterNet3 worker"),
        }
    }

    fn set_capture_latency_us(&mut self, us: u32) {
        if let Some(aec) = self.aec.as_mut() {
            aec.set_capture_latency_us(us);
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

    fn plan(&self) -> DenoisePlan {
        denoise_plan(
            self.input.voice_filters().noise_suppression,
            self.rnnoise_enabled.load(Ordering::Relaxed),
            AiNoiseModel::from_u8(self.ai_model.load(Ordering::Relaxed)),
            self.denoiser.is_some(),
            denoise_override(),
        )
    }

    fn process_i16(&mut self, data: &[i16]) {
        if let Some(meter) = &self.tail.meter {
            meter.observe_raw(data);
        }
        self.resampled.clear();
        self.resampler.process(data, &mut self.resampled);
        if let Some(f) = self.anti_image.as_mut() {
            f.process(&mut self.resampled);
        }
        let plan = self.plan();
        if let Some(aec) = self.aec.as_mut() {
            aec.set_noise_suppression(plan.webrtc_ns);
            // Runs even while muted so it stays converged; emits whole 10 ms frames.
            self.aec_out.clear();
            aec.process(&self.resampled, &mut self.aec_out);
            std::mem::swap(&mut self.resampled, &mut self.aec_out);
        }
        apply_input_gain(&mut self.resampled, &self.input);

        // DeepFilterNet3 when selected and loaded; RNNoise meanwhile (and as fallback).
        let want_dfn = plan.ai == Some(AiNoiseModel::Deepfilter);
        let use_dfn = match self.dfn.as_mut() {
            Some(w) if want_dfn && !w.has_failed() => {
                w.warmup();
                w.is_ready()
            }
            _ => false,
        };
        if use_dfn != self.dfn_active {
            self.dfn_active = use_dfn;
            info!(deepfilter = use_dfn, "Microphone AI noise suppression model switched");
        }
        let rnnoise_on = plan.ai.is_some() && !use_dfn;

        let muted = self.muted.load(Ordering::Relaxed);
        if muted {
            if let Some(d) = self.denoiser.as_mut() {
                d.discard_pending();
            }
            self.vad = None;
            self.staged
                .extend(std::iter::repeat(0i16).take(self.resampled.len()));
        } else {
            match self.denoiser.as_mut() {
                Some(d) if rnnoise_on => {
                    let limit = atten_limit_gain(self.input.ai_attenuation_db());
                    if let Some(v) = d.process(&self.resampled, &mut self.staged, limit) {
                        self.vad = Some(v);
                    }
                }
                Some(d) => {
                    self.vad = None;
                    d.flush_raw(&mut self.staged);
                    self.staged.extend_from_slice(&self.resampled);
                }
                None => self.staged.extend_from_slice(&self.resampled),
            }
        }

        while self.staged.len() >= self.frame_len {
            let frame: Vec<i16> = self.staged.drain(..self.frame_len).collect();
            if use_dfn {
                if let Some(w) = self.dfn.as_mut() {
                    // Dropped when the worker is behind (counted in its stats).
                    w.submit(frame, muted);
                    continue;
                }
            }
            self.tail.emit(frame, muted, self.vad);
        }
    }
}

// ---------------------------------------------------------------------------
// Output path
// ---------------------------------------------------------------------------

/// Opens the speakers; returns the stream, the device name and whether the requested
/// device was found.
fn open_output_stream(
    host: &cpal::Host,
    params: &ThreadParams,
    report_tx: std::sync::mpsc::SyncSender<IoReport>,
    health: Arc<StreamHealth>,
) -> Result<(cpal::Stream, String, bool)> {
    let route = route_device(params.settings.output_device_id.as_deref());
    let (device, found) = open_routed_device(host, route, Direction::Output)?;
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

    let renderer = || PlaybackRenderer {
        mixer: Arc::clone(&params.mixer),
        sample_rate: neg.sample_rate,
        channels: neg.channels,
        scratch: Vec::new(),
    };
    let stats = || IoStats::new("output", neg.sample_rate, neg.channels, Some(report_tx.clone()));
    let build = |cfg: &StreamConfig| -> Result<cpal::Stream> {
        let h = Arc::clone(&health);
        Ok(match neg.format {
            SampleFormat::F32 => build_output::<f32>(&device, cfg, renderer(), stats(), h),
            SampleFormat::I16 => build_output::<i16>(&device, cfg, renderer(), stats(), h),
            SampleFormat::I32 => build_output::<i32>(&device, cfg, renderer(), stats(), h),
            SampleFormat::U16 => build_output::<u16>(&device, cfg, renderer(), stats(), h),
            SampleFormat::F64 => build_output::<f64>(&device, cfg, renderer(), stats(), h),
            SampleFormat::U8 => build_output::<u8>(&device, cfg, renderer(), stats(), h),
            other => bail!("Unsupported cpal output sample format: {other:?}"),
        }?)
    };

    // T6 (audit 2): the default output period was 26.7 ms (1280 frames), which the
    // mixer cushion (request + 20 ms) turned into ~48 ms of extra playback delay. Ask
    // for ~10 ms periods like the microphone; refused (Bluetooth, some cards) → default.
    let mut cfg = stream_config(&neg);
    if let Some(frames) = out_buffer_frames(neg.sample_rate) {
        cfg.buffer_size = cpal::BufferSize::Fixed(frames);
        match build(&cfg) {
            Ok(stream) => {
                info!(buffer_frames = frames, "Speakers opened with a short output period");
                return Ok((stream, name, found));
            }
            Err(err) => {
                warn!(buffer_frames = frames, error = %format!("{err:#}"), "Short output period refused; using the device default");
                cfg.buffer_size = cpal::BufferSize::Default;
            }
        }
    }
    let stream = build(&cfg).context("Failed to build cpal output stream")?;
    Ok((stream, name, found))
}

/// Environment variable with the speaker period in ms (`0` = device default).
const OUT_PERIOD_ENV: &str = "DISCORD2_OUT_PERIOD_MS";
const OUT_PERIOD_DEFAULT_MS: u32 = 10;

/// cpal buffer size for ~10 ms output callbacks on Linux (ALSA: period = buffer / 4),
/// or `None` for the device default (other platforms: WASAPI shared mode is already 10 ms).
fn out_buffer_frames(rate: u32) -> Option<u32> {
    let period_ms = std::env::var(OUT_PERIOD_ENV)
        .ok()
        .and_then(|v| v.trim().parse::<u32>().ok())
        .unwrap_or(OUT_PERIOD_DEFAULT_MS)
        .min(100);
    alsa_buffer_for_period(rate, period_ms).filter(|_| cfg!(target_os = "linux"))
}

fn build_output<T>(
    device: &cpal::Device,
    config: &StreamConfig,
    mut renderer: PlaybackRenderer,
    mut stats: IoStats,
    health: Arc<StreamHealth>,
) -> Result<cpal::Stream, cpal::BuildStreamError>
where
    T: SizedSample + FromSample<i16>,
{
    let err_health = Arc::clone(&health);
    device.build_output_stream(
        config,
        move |data: &mut [T], info: &cpal::OutputCallbackInfo| {
            crate::gpu::register_audio_thread();
            health.on_callback();
            stats.on_callback(data.len());
            let ts = info.timestamp();
            let latency_us = ts
                .playback
                .duration_since(&ts.callback)
                .map(|d| d.as_micros().min(u32::MAX as u128) as u32);
            renderer.render(data, latency_us)
        },
        move |err| err_health.on_error(&err),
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
    /// Renders one callback; `latency_us` is cpal's callback → DAC estimate (the echo
    /// canceller's delay hint; one buffer when unknown).
    fn render<T>(&mut self, data: &mut [T], latency_us: Option<u32>)
    where
        T: FromSample<i16>,
    {
        let frames = data.len() as u64 / self.channels.max(1) as u64;
        let fallback = (frames * 1_000_000 / self.sample_rate.max(1) as u64) as u32;
        self.mixer.set_output_latency_us(latency_us.unwrap_or(fallback));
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
        // Framing/resampling tests run with the voice filters off (the high-pass removes
        // the DC they feed); `capture_applies_default_voice_filters` covers the defaults.
        let input = Arc::new(InputControls::default());
        input.set_voice_filters(VoiceFilterSettings {
            noise_suppression: false,
            high_pass: false,
            gate: false,
            clarity: false,
        });
        let p = CaptureProcessor::new(
            &target,
            device_rate,
            device_channels,
            Arc::clone(&muted),
            Arc::clone(&rn),
            tx,
            false,
            input,
        );
        (p, muted, rn, rx)
    }

    #[test]
    fn capture_applies_default_voice_filters() {
        let (tx, mut rx) = mpsc::channel(64);
        let mut p = CaptureProcessor::new(
            &AudioConfig::default(),
            48_000,
            1,
            Arc::default(),
            Arc::default(),
            tx,
            false,
            Arc::new(InputControls::default()),
        );
        // Default: high-pass on, so a DC offset fades out instead of passing through.
        for _ in 0..50 {
            p.process_i16(&[3_000; 480]);
        }
        let frames = drain(&mut rx);
        assert_eq!(frames.len(), 50);
        let last = frames.last().unwrap();
        assert!(last.iter().all(|&s| s.abs() < 100), "DC removed: {:?}", &last[..4]);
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
        assert!(p.tail.agc.is_some());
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
        assert!(p.tail.agc.is_none(), "music mode must bypass AGC");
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
    fn pipewire_ids_route_through_the_pipewire_pcm_argument() {
        let route = route_device(Some("pw:alsa_output.usb-G535"));
        if cfg!(target_os = "linux") {
            assert_eq!(route, DeviceRoute::Pcm(r#"pipewire:NODE="alsa_output.usb-G535""#.to_string()));
        }
        // N9: the process environment is never touched.
        assert!(std::env::var_os("PIPEWIRE_NODE").is_none());
        // Legacy ALSA names saved in the settings still open as before.
        assert_eq!(
            route_device(Some("front:CARD=Headset,DEV=0")),
            DeviceRoute::Named(Some("front:CARD=Headset,DEV=0"))
        );
        assert_eq!(route_device(Some("pw:")), DeviceRoute::Named(None));
        assert_eq!(route_device(None), DeviceRoute::Named(None));
    }

    #[test]
    fn pipewire_node_names_that_alsa_cannot_quote_fall_back_to_the_default() {
        assert_eq!(pipewire_pcm_name("bluez_output.AA_BB.1").as_deref(), Some(r#"pipewire:NODE="bluez_output.AA_BB.1""#));
        assert_eq!(pipewire_pcm_name("odd,name=with:separators").as_deref(), Some(r#"pipewire:NODE="odd,name=with:separators""#));
        assert_eq!(pipewire_pcm_name(r#"bad"quote"#), None);
        assert_eq!(pipewire_pcm_name(r"bad\slash"), None);
        assert_eq!(route_device(Some(r#"pw:bad"quote"#)), DeviceRoute::Named(Some("pipewire")));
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
        d.process(&[100; 1000], &mut out, 0.0);
        assert_eq!(out.len(), 960);
        assert_eq!(d.pending.len(), 40);
        d.flush_raw(&mut out);
        assert_eq!(out.len(), 1000);
        assert!(d.pending.is_empty());
    }

    #[test]
    fn rnnoise_attenuation_limit_mixes_back_the_aligned_original() {
        let mut seed = 5u32;
        let input: Vec<i16> = (0..50).flat_map(|_| noise_frame(0.05, &mut seed)).collect();
        let run = |db: f32| {
            let mut d = Denoiser::new();
            let mut out = Vec::new();
            d.process(&input, &mut out, atten_limit_gain(db));
            out
        };
        let bare = run(100.0);
        // 0 dB: the original, one frame (RNNoise's delay) late.
        let none = run(0.0);
        assert_eq!(&none[480..], &input[..input.len() - 480]);
        // 12 dB: RNNoise + 25 % of the difference to the original.
        let g = atten_limit_gain(12.0);
        assert!((g - 0.251).abs() < 0.001);
        let mixed = run(12.0);
        for i in (480..input.len()).step_by(37) {
            let want = bare[i] as f32 + g * (input[i - 480] as f32 - bare[i] as f32);
            assert!((mixed[i] as f32 - want).abs() <= 1.5, "sample {i}: {} vs {want}", mixed[i]);
        }
        assert_eq!(atten_limit_gain(100.0), 0.0);
    }

    #[test]
    fn ai_attenuation_setting_is_live_and_defaults() {
        let c = InputControls::default();
        assert_eq!(c.ai_attenuation_db(), DEFAULT_AI_ATTENUATION_DB);
        c.set_ai_attenuation_db(Some(12));
        assert_eq!(c.ai_attenuation_db(), 12.0);
        c.set_ai_attenuation_db(Some(250));
        assert_eq!(c.ai_attenuation_db(), 100.0);
        c.set_ai_attenuation_db(None);
        assert_eq!(c.ai_attenuation_db(), DEFAULT_AI_ATTENUATION_DB);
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
        r.render(&mut out, Some(12_000));
        // Full scale is limited just below the ceiling instead of clipping.
        assert!(
            out.iter().all(|&s| s > 0.7 && s <= LIMITER_CEILING + 1e-3),
            "{:?}",
            &out[..4]
        );
    }

    // --- Device loss / re-opening (A2) ---------------------------------------

    /// Fake platform: scripted open results, a settable default and preferred device.
    struct FakeEnv {
        /// Results of the next `open` calls: `Some((device_name, on_requested))` or a failure.
        script: std::collections::VecDeque<Option<(String, bool)>>,
        opens: usize,
        default: String,
        preferred: bool,
        wants_default: bool,
        follows: bool,
        last_health: Option<Arc<StreamHealth>>,
    }

    impl FakeEnv {
        fn new() -> Self {
            Self {
                script: Default::default(),
                opens: 0,
                default: "Altavoces".into(),
                preferred: false,
                wants_default: true,
                follows: true,
                last_health: None,
            }
        }

        fn opened(&mut self, name: &str, on_requested: bool) -> Opened<()> {
            let health = Arc::new(StreamHealth::default());
            self.last_health = Some(Arc::clone(&health));
            Opened {
                stream: (),
                health,
                device_name: name.into(),
                on_requested,
                device_id: (!self.wants_default && on_requested).then(|| format!("id:{name}")),
            }
        }
    }

    impl DeviceEnv<()> for FakeEnv {
        fn open(&mut self, _dir: Direction) -> Result<Opened<()>> {
            self.opens += 1;
            match self.script.pop_front().flatten() {
                Some((name, on_requested)) => Ok(self.opened(&name, on_requested)),
                None => Err(anyhow!("device busy")),
            }
        }
        fn default_name(&mut self, _dir: Direction) -> Option<String> {
            Some(self.default.clone())
        }
        fn preferred_present(&mut self, _dir: Direction) -> bool {
            self.preferred
        }
        fn wants_default(&self, _dir: Direction) -> bool {
            self.wants_default
        }
        fn follows_default(&self) -> bool {
            self.follows
        }
    }

    fn states(events: &[AudioDeviceEvent]) -> Vec<&'static str> {
        events.iter().map(|e| e.state).collect()
    }

    /// Ticks every 25 ms for `ms`, feeding callbacks unless `dead`; returns all events.
    fn tick_for(m: &mut EndpointMonitor<()>, env: &mut FakeEnv, t: &mut Instant, ms: u64, dead: bool) -> Vec<AudioDeviceEvent> {
        let mut events = Vec::new();
        for _ in 0..ms / 25 {
            *t += Duration::from_millis(25);
            if !dead {
                if let Some(h) = &env.last_health {
                    h.on_callback();
                }
            }
            events.extend(m.tick(*t, env));
        }
        events
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn missing_selected_input_stays_closed_until_reconnected() {
        let result = pick_device(std::iter::empty(), None, Some("USB"), "input");
        assert_eq!(result.err().unwrap().to_string(), "Selected microphone unavailable");

        let mut env = FakeEnv::new();
        env.wants_default = false;
        let mut now = Instant::now();
        let mut mic = EndpointMonitor::new(Direction::Input, now);
        assert_eq!(mic.fail_initial(now, "lost").state, "lost");
        assert!(tick_for(&mut mic, &mut env, &mut now, 500, false).is_empty());
        assert!(!mic.is_open());
        env.script.push_back(Some(("USB".into(), true)));
        let events = tick_for(&mut mic, &mut env, &mut now, 500, false);
        assert_eq!(states(&events), ["reopened"]);
        assert_eq!(events[0].device_id.as_deref(), Some("id:USB"));
    }

    /// Start with no microphone at all (PipeWire without sources, e.g. playing over
    /// Moonlight): the pipeline keeps playback, reports "unavailable" and opens the
    /// microphone as soon as one appears.
    #[test]
    fn start_without_any_input_goes_listen_only_and_retries() {
        let mut env = FakeEnv::new();
        env.follows = false; // PipeWire: the stream follows the default by itself
        let mut now = Instant::now();
        let mut mic = EndpointMonitor::new(Direction::Input, now);
        let mut out = EndpointMonitor::new(Direction::Output, now);
        env.script.push_back(None); // input: no device
        env.script.push_back(Some(("Altavoces".into(), true))); // output opens
        let events = open_initial(&mut env, &mut mic, &mut out, false, now).expect("start must not fail");
        assert_eq!(states(&events), ["unavailable"]);
        assert_eq!(events[0].kind, "input");
        assert!(!mic.is_open());
        assert!(out.is_open());

        // Still nothing for a while: retries quietly, no new events.
        assert!(tick_for(&mut mic, &mut env, &mut now, 2_000, false).is_empty());
        assert!(!mic.is_open());
        let tries = env.opens;
        assert!(tries >= 5, "the monitor must keep retrying ({tries} opens)");

        // A microphone appears: opened and reported.
        env.script.push_back(Some(("Micrófono USB".into(), true)));
        let events = tick_for(&mut mic, &mut env, &mut now, 5_000, false);
        assert_eq!(states(&events), ["reopened"]);
        assert!(mic.is_open());
    }

    /// The default microphone exists but fails to open (ALSA `snd_pcm_hw_params`
    /// error): same listen-only start; with `require_input` it is an error instead.
    #[test]
    fn input_that_fails_to_open_only_errors_when_required() {
        let mut env = FakeEnv::new();
        let now = Instant::now();
        let mut mic = EndpointMonitor::new(Direction::Input, now);
        let mut out = EndpointMonitor::new(Direction::Output, now);
        env.script.push_back(None);
        env.script.push_back(Some(("Altavoces".into(), true)));
        assert!(open_initial(&mut env, &mut mic, &mut out, false, now).is_ok());
        assert!(out.is_open());

        let mut env = FakeEnv::new();
        let mut mic = EndpointMonitor::new(Direction::Input, now);
        let mut out = EndpointMonitor::new(Direction::Output, now);
        env.script.push_back(None);
        let err = open_initial(&mut env, &mut mic, &mut out, true, now).unwrap_err();
        assert_eq!(err.to_string(), "device busy");
        assert_eq!(env.opens, 1, "output is not opened when the start fails");
    }

    /// A picked microphone that is missing is "lost" (waiting for it), not "unavailable".
    #[test]
    fn missing_picked_input_is_reported_as_lost() {
        let mut env = FakeEnv::new();
        env.wants_default = false;
        let now = Instant::now();
        let mut mic = EndpointMonitor::new(Direction::Input, now);
        let mut out = EndpointMonitor::new(Direction::Output, now);
        env.script.push_back(None);
        env.script.push_back(Some(("Altavoces".into(), true)));
        let events = open_initial(&mut env, &mut mic, &mut out, false, now).unwrap();
        assert_eq!(states(&events), ["lost"]);
    }

    /// No speakers either: the call still starts (microphone open), playback retries.
    #[test]
    fn start_without_output_keeps_the_microphone() {
        let mut env = FakeEnv::new();
        let now = Instant::now();
        let mut mic = EndpointMonitor::new(Direction::Input, now);
        let mut out = EndpointMonitor::new(Direction::Output, now);
        env.script.push_back(Some(("Micrófono".into(), true)));
        env.script.push_back(None);
        let events = open_initial(&mut env, &mut mic, &mut out, false, now).unwrap();
        assert_eq!(states(&events), ["opened", "unavailable"]);
        assert_eq!(events[1].kind, "output");
        assert!(mic.is_open());
        assert!(!out.is_open());
    }

    fn attached(env: &mut FakeEnv, t: Instant) -> EndpointMonitor<()> {
        let mut m = EndpointMonitor::new(Direction::Output, t);
        let opened = env.opened("Auriculares BT", true);
        m.attach(opened, t);
        m
    }

    #[test]
    fn device_gone_is_reopened_on_the_same_tick() {
        let mut env = FakeEnv::new();
        let mut t = Instant::now();
        let mut m = attached(&mut env, t);
        assert!(tick_for(&mut m, &mut env, &mut t, 500, false).is_empty());
        env.last_health.as_ref().unwrap().on_error(&cpal::StreamError::DeviceNotAvailable);
        env.script.push_back(Some(("Altavoces".into(), true)));
        let ev = tick_for(&mut m, &mut env, &mut t, 25, false);
        assert_eq!(states(&ev), ["lost", "reopened"]);
        assert_eq!(ev[0].kind, "output");
        assert!(m.is_open());
        assert_eq!(env.opens, 1);
    }

    #[test]
    fn reopen_retries_with_backoff_until_the_device_opens() {
        let mut env = FakeEnv::new();
        let mut t = Instant::now();
        let mut m = attached(&mut env, t);
        tick_for(&mut m, &mut env, &mut t, 100, false);
        env.last_health.as_ref().unwrap().on_error(&cpal::StreamError::DeviceNotAvailable);
        // Fails for ~6 s: attempts at 0, 0.25, 0.75, 1.75, 3.75 s (back-off 250 ms → 4 s).
        let ev = tick_for(&mut m, &mut env, &mut t, 6000, true);
        assert_eq!(states(&ev), ["lost"]);
        assert_eq!(env.opens, 5);
        assert!(!m.is_open());
        env.script.push_back(Some(("Altavoces".into(), true)));
        let ev = tick_for(&mut m, &mut env, &mut t, 4000, false);
        assert_eq!(states(&ev), ["reopened"]);
        assert!(m.is_open());
    }

    #[test]
    fn stalled_or_erroring_streams_die_but_transient_errors_do_not() {
        let mut env = FakeEnv::new();
        let mut t = Instant::now();
        let mut m = attached(&mut env, t);
        // An error while callbacks continue is only logged.
        env.last_health.as_ref().unwrap().on_error(&cpal::StreamError::BackendSpecific {
            err: cpal::BackendSpecificError { description: "xrun".into() },
        });
        assert!(tick_for(&mut m, &mut env, &mut t, 1000, false).is_empty());
        // Error + callbacks stop for 300 ms: dead.
        env.last_health.as_ref().unwrap().on_error(&cpal::StreamError::BackendSpecific {
            err: cpal::BackendSpecificError { description: "gone".into() },
        });
        env.script.push_back(Some(("Altavoces".into(), true)));
        let ev = tick_for(&mut m, &mut env, &mut t, 400, true);
        assert_eq!(states(&ev), ["lost", "reopened"]);
        assert!(tick_for(&mut m, &mut env, &mut t, 100, false).is_empty());
        // Silent stall without errors: dead after 2 s, not before.
        env.script.push_back(Some(("Altavoces".into(), true)));
        assert!(tick_for(&mut m, &mut env, &mut t, 1900, true).is_empty());
        let ev = tick_for(&mut m, &mut env, &mut t, 200, true);
        assert_eq!(states(&ev), ["lost", "reopened"]);
    }

    #[test]
    fn follows_the_system_default_only_when_asked() {
        let mut env = FakeEnv::new();
        env.default = "Auriculares BT".into();
        let mut t = Instant::now();
        let mut m = attached(&mut env, t);
        assert!(tick_for(&mut m, &mut env, &mut t, 3000, false).is_empty());
        // Windows: the user plugs in headphones that become the default.
        env.default = "Cascos USB".into();
        env.script.push_back(Some(("Cascos USB".into(), true)));
        let ev = tick_for(&mut m, &mut env, &mut t, 2100, false);
        assert_eq!(states(&ev), ["switched"]);
        // With a device picked by hand (and present) the default is ignored.
        env.wants_default = false;
        env.default = "Altavoces".into();
        assert!(tick_for(&mut m, &mut env, &mut t, 5000, false).is_empty());
        // With PipeWire (follows = false) nothing is polled either.
        env.wants_default = true;
        env.follows = false;
        assert!(tick_for(&mut m, &mut env, &mut t, 5000, false).is_empty());
    }

    #[test]
    fn preferred_device_is_taken_back_when_it_returns() {
        let mut env = FakeEnv::new();
        env.wants_default = false;
        env.follows = false;
        let mut t = Instant::now();
        let mut m = EndpointMonitor::new(Direction::Input, t);
        let opened = env.opened("default", false); // preferred missing: on the fallback
        m.attach(opened, t);
        assert!(tick_for(&mut m, &mut env, &mut t, 4000, false).is_empty());
        env.preferred = true;
        env.script.push_back(Some(("Micro USB".into(), true)));
        let ev = tick_for(&mut m, &mut env, &mut t, 3100, false);
        assert_eq!(states(&ev), ["switched"]);
        assert_eq!(ev[0].device_id.as_deref(), Some("id:Micro USB"));
        assert_eq!(ev[0].kind, "input");
        // Back on the preferred device: no more polling switches.
        assert!(tick_for(&mut m, &mut env, &mut t, 10_000, false).is_empty());
    }

    #[test]
    fn device_event_sink_receives_events() {
        // Other tests (LiveKitClient::new) install their own sink in parallel: retry.
        let got = Arc::new(std::sync::Mutex::new(Vec::new()));
        for _ in 0..100 {
            let sink = Arc::clone(&got);
            set_device_event_sink(move |e| sink.lock().unwrap().push(e));
            emit_device_event(AudioDeviceEvent { kind: "input", state: "lost", device_id: None });
            if !got.lock().unwrap().is_empty() {
                break;
            }
        }
        assert!(got.lock().unwrap().iter().any(|e| e.kind == "input" && e.state == "lost"));
    }

    #[test]
    fn short_capture_period_maps_to_an_alsa_buffer_of_four_periods() {
        assert_eq!(alsa_buffer_for_period(48_000, 10), Some(1920));
        assert_eq!(alsa_buffer_for_period(44_100, 10), Some(1764));
        assert_eq!(alsa_buffer_for_period(48_000, 0), None);
    }

    /// The echo canceller sits first in the chain and keeps the 10 ms framing.
    #[test]
    fn capture_with_echo_canceller_keeps_10ms_frames() {
        let (mut p, _m, _rn, mut rx) = processor(AudioConfig::default(), 48_000, 1, false);
        let mixer = AudioMixer::new(48_000, 2);
        p.aec = Some(EchoCanceller::new(mixer, Arc::default()));
        p.set_capture_latency_us(10_000);
        p.process_i16(&vec![1000i16; 2048]);
        p.process_i16(&vec![1000i16; 352]);
        let frames = drain(&mut rx);
        assert_eq!(frames.len(), 5);
        assert!(frames.iter().all(|f| f.len() == 480));
    }

    #[test]
    fn settings_deserialize_with_defaults() {
        let s: RuntimeAudioSettings = serde_json::from_str(r#"{"rnnoise_enabled":true}"#).unwrap();
        assert!(s.rnnoise_enabled);
        assert!(s.input_device_id.is_none());
        assert!(!s.stereo_music_mode);
    }

    #[test]
    fn denoise_plan_picks_one_suppressor() {
        use AiNoiseModel::*;
        // Standard only.
        assert_eq!(denoise_plan(true, false, Deepfilter, true, None), DenoisePlan { webrtc_ns: true, ai: None });
        // AI replaces WebRTC NS.
        assert_eq!(denoise_plan(true, true, Deepfilter, true, None), DenoisePlan { webrtc_ns: false, ai: Some(Deepfilter) });
        assert_eq!(denoise_plan(false, true, Rnnoise, true, None), DenoisePlan { webrtc_ns: false, ai: Some(Rnnoise) });
        // Music mode (not capable): back to the standard setting.
        assert_eq!(denoise_plan(true, true, Deepfilter, false, None), DenoisePlan { webrtc_ns: true, ai: None });
        // Environment override wins.
        assert_eq!(
            denoise_plan(true, true, Deepfilter, true, Some(DenoiseOverride::Off)),
            DenoisePlan { webrtc_ns: false, ai: None }
        );
        assert_eq!(
            denoise_plan(false, false, Rnnoise, true, Some(DenoiseOverride::Ai(Deepfilter))),
            DenoisePlan { webrtc_ns: false, ai: Some(Deepfilter) }
        );
        assert_eq!(
            denoise_plan(false, true, Rnnoise, true, Some(DenoiseOverride::Webrtc)),
            DenoisePlan { webrtc_ns: true, ai: None }
        );
    }

    #[test]
    fn parses_denoise_override() {
        assert_eq!(parse_denoise_override("DFN"), Some(DenoiseOverride::Ai(AiNoiseModel::Deepfilter)));
        assert_eq!(parse_denoise_override(" rnnoise "), Some(DenoiseOverride::Ai(AiNoiseModel::Rnnoise)));
        assert_eq!(parse_denoise_override("off"), Some(DenoiseOverride::Off));
        assert_eq!(parse_denoise_override("webrtc"), Some(DenoiseOverride::Webrtc));
        assert_eq!(parse_denoise_override("krisp"), None);
    }

    #[test]
    fn ai_noise_model_serde_and_default() {
        let s: RuntimeAudioSettings =
            serde_json::from_str(r#"{"rnnoise_enabled":true,"ai_noise_model":"deepfilter"}"#).unwrap();
        assert_eq!(s.ai_noise_model, AiNoiseModel::Deepfilter);
        let s: RuntimeAudioSettings = serde_json::from_str(r#"{"rnnoise_enabled":true}"#).unwrap();
        assert_eq!(s.ai_noise_model, AiNoiseModel::Rnnoise, "old frontends keep RNNoise");
        assert_eq!(AiNoiseModel::from_u8(AiNoiseModel::Deepfilter.to_u8()), AiNoiseModel::Deepfilter);
    }

    #[test]
    fn agc_does_not_boost_what_the_denoiser_calls_noise() {
        let mut with_vad = SpeechAgc::new();
        let mut without = SpeechAgc::new();
        for n in 0..200 {
            let mut a = speech_frame(0.02, n);
            let mut b = a.clone();
            with_vad.process_with_vad(&mut a, Some(0.05));
            without.process(&mut b);
        }
        assert!(without.gain() > 2.0, "quiet speech is boosted: {}", without.gain());
        assert!((with_vad.gain() - 1.0).abs() < 1e-3, "residue not boosted: {}", with_vad.gain());
        // A confident VAD behaves like no VAD.
        let mut confident = SpeechAgc::new();
        for n in 0..200 {
            confident.process_with_vad(&mut speech_frame(0.02, n), Some(0.9));
        }
        assert!((confident.gain() - without.gain()).abs() < 1e-3);
    }

    fn tone_rms_after_upsampling(freq: f32, device_rate: u32) -> f32 {
        let (mut p, _, _, mut rx) = processor(AudioConfig::default(), device_rate, 1, false);
        let chunk = (device_rate / 100) as usize;
        for c in 0..60 {
            let block: Vec<i16> = (0..chunk)
                .map(|i| {
                    let t = (c * chunk + i) as f32 / device_rate as f32;
                    (0.5 * (2.0 * std::f32::consts::PI * freq * t).sin() * 32767.0) as i16
                })
                .collect();
            p.process_i16(&block);
        }
        let frames = drain(&mut rx);
        let tail: Vec<i16> = frames[20..].concat();
        rms(&tail)
    }

    /// Energy of `frame` around `freq` (Goertzel), normalised.
    fn band_power(samples: &[i16], freq: f32) -> f32 {
        let k = 2.0 * (2.0 * std::f32::consts::PI * freq / 48_000.0).cos();
        let (mut s1, mut s2) = (0.0f32, 0.0f32);
        for &x in samples {
            let s0 = x as f32 / 32768.0 + k * s1 - s2;
            s2 = s1;
            s1 = s0;
        }
        (s1 * s1 + s2 * s2 - k * s1 * s2) / samples.len() as f32
    }

    #[test]
    fn upsampled_bluetooth_mic_has_no_spectral_images() {
        assert!(AntiImageFilter::for_rates(48_000, 48_000).is_none());
        assert!(AntiImageFilter::for_rates(44_100, 48_000).is_none());
        assert!(AntiImageFilter::for_rates(16_000, 48_000).is_some());
        // Speech band passes (≈ unity).
        let pass = tone_rms_after_upsampling(1_000.0, 16_000);
        assert!(pass > 0.30 && pass < 0.40, "1 kHz rms {pass}");
        // A 5 kHz tone at 16 kHz images to 11 kHz (16k − 5k) with linear interpolation.
        let (mut p, _, _, mut rx) = processor(AudioConfig::default(), 16_000, 1, false);
        for c in 0..60 {
            let block: Vec<i16> = (0..160)
                .map(|i| {
                    let t = (c * 160 + i) as f32 / 16_000.0;
                    (0.5 * (2.0 * std::f32::consts::PI * 5_000.0 * t).sin() * 32767.0) as i16
                })
                .collect();
            p.process_i16(&block);
        }
        let out: Vec<i16> = drain(&mut rx)[20..].concat();
        let image = band_power(&out, 11_000.0);
        let tone = band_power(&out, 5_000.0);
        assert!(image < tone * 0.01, "image {image} vs tone {tone} (≥ 20 dB down)");
    }

    #[test]
    fn deepfilter_suppresses_steady_noise() {
        let mut df = denoise_dfn::DeepFilter::new(100.0).expect("model loads");
        let mut seed = 7u32;
        let mut out_tail = Vec::new();
        let mut in_tail = Vec::new();
        for n in 0..150 {
            let mut f = noise_frame(0.03, &mut seed);
            if n >= 100 {
                in_tail.extend_from_slice(&f);
            }
            let lsnr = df.process(&mut f).unwrap();
            assert!(lsnr.is_finite());
            if n >= 100 {
                out_tail.extend_from_slice(&f);
            }
        }
        let (rin, rout) = (rms(&in_tail), rms(&out_tail));
        assert!(rout < rin * 0.1, "noise {rin} → {rout} (≥ 20 dB)");
        assert_eq!(denoise_dfn::lsnr_to_vad(-15.0), 0.0);
        assert_eq!(denoise_dfn::lsnr_to_vad(35.0), 1.0);
    }

    #[test]
    fn capture_switches_to_deepfilter_worker_and_keeps_frames() {
        let (mut p, _m, rn, mut rx) = processor(AudioConfig::default(), 48_000, 1, true);
        let model = Arc::new(AtomicU8::new(AiNoiseModel::Deepfilter.to_u8()));
        p.set_ai_model_handle(Arc::clone(&model));
        let stats = Arc::new(denoise_dfn::DfnStats::default());
        p.enable_deepfilter(Arc::clone(&stats));
        assert!(rn.load(Ordering::Relaxed));
        let mut seed = 3u32;
        let mut total = 0usize;
        let deadline = Instant::now() + Duration::from_secs(120);
        // Feed in real time-ish until the worker took over and produced frames.
        while stats.frames.load(Ordering::Relaxed) < 20 && Instant::now() < deadline {
            p.process_i16(&noise_frame(0.02, &mut seed));
            total += drain(&mut rx).len();
            std::thread::sleep(Duration::from_millis(2));
        }
        assert!(p.dfn_active, "worker in use");
        assert!(stats.frames.load(Ordering::Relaxed) >= 20);
        // Back to RNNoise: inline again.
        model.store(AiNoiseModel::Rnnoise.to_u8(), Ordering::Relaxed);
        p.process_i16(&noise_frame(0.02, &mut seed));
        assert!(!p.dfn_active);
        std::thread::sleep(Duration::from_millis(200));
        total += drain(&mut rx).len();
        assert!(total > 20, "frames reached LiveKit: {total}");
    }

    /// Cost of DeepFilterNet3 per 10 ms frame. Run in release:
    /// `cargo test --release -- --ignored deepfilter_cost_per_frame --nocapture`.
    #[test]
    #[ignore]
    fn deepfilter_cost_per_frame() {
        let t0 = Instant::now();
        let mut df = denoise_dfn::DeepFilter::new(DEFAULT_AI_ATTENUATION_DB).unwrap();
        let load = t0.elapsed();
        let mut rn = Denoiser::new();
        let mut seed = 11u32;
        let frames: Vec<Vec<i16>> = (0..1000).map(|_| noise_frame(0.03, &mut seed)).collect();
        let mut out = Vec::new();
        let t = Instant::now();
        for f in &frames {
            out.clear();
            rn.process(f, &mut out, 0.0);
        }
        let rn_us = t.elapsed().as_secs_f64() * 1e6 / frames.len() as f64;
        let mut times = Vec::with_capacity(frames.len());
        for f in &frames {
            let mut f = f.clone();
            let t = Instant::now();
            df.process(&mut f).unwrap();
            times.push(t.elapsed().as_secs_f64() * 1e6);
        }
        times.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let avg = times.iter().sum::<f64>() / times.len() as f64;
        println!(
            "DFN3 load {:.0} ms | per 10 ms frame: avg {:.0} µs, p50 {:.0}, p99 {:.0}, max {:.0} ({:.1} % of one core) | RNNoise avg {:.0} µs",
            load.as_secs_f64() * 1e3,
            avg,
            times[times.len() / 2],
            times[times.len() * 99 / 100],
            times[times.len() - 1],
            avg / 100.0,
            rn_us
        );
    }

    /// Algorithmic delay of each suppressor, from the cross-correlation of a voiced
    /// (harmonic, syllable-modulated) test signal with the output.
    #[test]
    #[ignore]
    fn denoiser_delay() {
        let n = 48_000 * 2;
        let signal: Vec<i16> = (0..n)
            .map(|i| {
                let t = i as f32 / 48_000.0;
                let env = (0.5 - 0.5 * (2.0 * std::f32::consts::PI * 4.0 * t).cos()).powi(2);
                let f0 = 140.0 + 20.0 * (2.0 * std::f32::consts::PI * 1.3 * t).sin();
                let v: f32 = (1..12).map(|h| (2.0 * std::f32::consts::PI * f0 * h as f32 * t).sin() / h as f32).sum();
                (0.25 * env * v * 32767.0).clamp(-32767.0, 32767.0) as i16
            })
            .collect();
        let delay_of = |out: &[i16]| -> (usize, f64) {
            let mut best = (0usize, f64::MIN);
            for lag in 0..4_000 {
                let c: f64 = (24_000..n - 4_000).map(|i| signal[i] as f64 * out[i + lag] as f64).sum();
                if c > best.1 {
                    best = (lag, c);
                }
            }
            best
        };
        let mut df = denoise_dfn::DeepFilter::new(100.0).unwrap();
        let mut out_df = Vec::with_capacity(n);
        for chunk in signal.chunks(480) {
            let mut f = chunk.to_vec();
            df.process(&mut f).unwrap();
            out_df.extend(f);
        }
        let mut rn = Denoiser::new();
        let mut out_rn = Vec::with_capacity(n);
        rn.process(&signal, &mut out_rn, 0.0);
        let (d_df, _) = delay_of(&out_df);
        let (d_rn, _) = delay_of(&out_rn);
        println!(
            "delay: DeepFilterNet3 {} samples ({:.1} ms), RNNoise {} samples ({:.1} ms)",
            d_df, d_df as f64 / 48.0, d_rn, d_rn as f64 / 48.0
        );
    }

    /// Offline A/B with recordings: processes `DISCORD2_DENOISE_WAV` (16-bit PCM WAV,
    /// mono, 48 kHz: `ffmpeg -i in.ogg -ac 1 -ar 48000 -c:a pcm_s16le in.wav`) through
    /// each suppressor and writes `<input>.<engine>.wav` next to it.
    #[test]
    #[ignore]
    fn compare_wav_engines() {
        let Ok(path) = std::env::var("DISCORD2_DENOISE_WAV") else {
            println!("set DISCORD2_DENOISE_WAV=/path/to/file.wav");
            return;
        };
        let bytes = std::fs::read(&path).expect("read wav");
        let samples = wav::read_mono16_48k(&bytes).expect("16-bit mono 48 kHz WAV");
        let frames: Vec<Vec<i16>> = samples.chunks_exact(480).map(|c| c.to_vec()).collect();
        let run = |name: &str, f: &mut dyn FnMut(&mut Vec<i16>)| {
            let t = Instant::now();
            let mut out = Vec::with_capacity(samples.len());
            for fr in &frames {
                let mut fr = fr.clone();
                f(&mut fr);
                out.extend(fr);
            }
            let ms = t.elapsed().as_secs_f64() * 1e3;
            let dst = format!("{path}.{name}.wav");
            std::fs::write(&dst, wav::write_mono16_48k(&out)).unwrap();
            println!("{name}: {:.1} µs/frame → {dst}", ms * 1e3 / frames.len() as f64);
        };
        // DISCORD2_DENOISE_VARIANTS="rnnoise;dfn:22:gate;webrtc": engine, optional attenuation
        // limit (dB, default none for the bare engines) and `gate` to add the voice filters
        // of the call (high-pass + gate, keyed on the engine's speech probability).
        let variants = std::env::var("DISCORD2_DENOISE_VARIANTS")
            .unwrap_or_else(|_| "rnnoise;webrtc;dfn:40;dfn:100".into());
        for v in variants.split(';').filter(|v| !v.is_empty()) {
            let mut parts = v.split(':');
            let engine = parts.next().unwrap();
            let lim: f32 = parts.next().map_or(100.0, |l| l.parse().unwrap());
            let gate = parts.next() == Some("gate");
            let mut filters = gate.then(VoiceFilters::new);
            let settings = VoiceFilterSettings { noise_suppression: false, high_pass: true, gate: true, clarity: false };
            let mut post = |f: &mut Vec<i16>, vad: Option<f32>| {
                if let Some(vf) = filters.as_mut() {
                    vf.pre_agc(f, settings);
                    vf.post_agc(f, settings, vad);
                }
            };
            let name = v.replace(':', "-");
            let mut buf = Vec::new();
            match engine {
                "rnnoise" => {
                    let mut rn = Denoiser::new();
                    let limit = atten_limit_gain(lim);
                    run(&name, &mut |f| {
                        buf.clear();
                        let vad = rn.process(f, &mut buf, limit);
                        f.copy_from_slice(&buf);
                        post(f, vad);
                    });
                }
                "webrtc" => {
                    let mixer = AudioMixer::new(48_000, 2);
                    let mut apm = EchoCanceller::with_stages(mixer, Arc::default(), false, true);
                    run(&name, &mut |f| {
                        buf.clear();
                        apm.process(f, &mut buf);
                        f.copy_from_slice(&buf);
                        post(f, None);
                    });
                }
                "dfn" => {
                    let mut df = denoise_dfn::DeepFilter::new(lim).unwrap();
                    run(&name, &mut |f| {
                        let lsnr = df.process(f).unwrap();
                        post(f, Some(denoise_dfn::lsnr_to_vad(lsnr)));
                    });
                }
                other => panic!("unknown engine {other}"),
            }
        }
    }

    /// Minimal 16-bit PCM WAV reader/writer for the offline comparison.
    mod wav {
        pub fn read_mono16_48k(b: &[u8]) -> Option<Vec<i16>> {
            if b.len() < 12 || &b[0..4] != b"RIFF" || &b[8..12] != b"WAVE" {
                return None;
            }
            let mut i = 12;
            let mut fmt_ok = false;
            while i + 8 <= b.len() {
                let id = &b[i..i + 4];
                let len = u32::from_le_bytes(b[i + 4..i + 8].try_into().ok()?) as usize;
                let body = b.get(i + 8..(i + 8 + len).min(b.len()))?;
                if id == b"fmt " {
                    let ch = u16::from_le_bytes(body[2..4].try_into().ok()?);
                    let rate = u32::from_le_bytes(body[4..8].try_into().ok()?);
                    let bits = u16::from_le_bytes(body[14..16].try_into().ok()?);
                    fmt_ok = ch == 1 && rate == 48_000 && bits == 16;
                } else if id == b"data" && fmt_ok {
                    return Some(body.chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]])).collect());
                }
                i += 8 + len + (len & 1);
            }
            None
        }

        pub fn write_mono16_48k(s: &[i16]) -> Vec<u8> {
            let data = (s.len() * 2) as u32;
            let mut v = Vec::with_capacity(44 + data as usize);
            v.extend_from_slice(b"RIFF");
            v.extend_from_slice(&(36 + data).to_le_bytes());
            v.extend_from_slice(b"WAVEfmt ");
            v.extend_from_slice(&16u32.to_le_bytes());
            v.extend_from_slice(&1u16.to_le_bytes());
            v.extend_from_slice(&1u16.to_le_bytes());
            v.extend_from_slice(&48_000u32.to_le_bytes());
            v.extend_from_slice(&96_000u32.to_le_bytes());
            v.extend_from_slice(&2u16.to_le_bytes());
            v.extend_from_slice(&16u16.to_le_bytes());
            v.extend_from_slice(b"data");
            v.extend_from_slice(&data.to_le_bytes());
            for x in s {
                v.extend_from_slice(&x.to_le_bytes());
            }
            v
        }
    }
}
