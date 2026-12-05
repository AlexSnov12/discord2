//! Dedicated real-time audio capture and playback pipeline.
//!
//! Runs `cpal` input + output streams (WASAPI on Windows, PipeWire/ALSA on
//! Linux) on a dedicated OS thread so audio callbacks never block on the async
//! runtime or share locks with the UI/IPC layer.
//!
//! * Input: opens the selected (or default) microphone in a format the device
//!   actually supports (preferring 48 kHz), converts to `i16`, resamples to the
//!   LiveKit format, optionally denoises with `nnnoiseless` (480-sample / 10 ms
//!   frames at 48 kHz mono) and forwards 10 ms frames on `pcm_tx`.
//! * Output: opens the selected (or default) speaker and renders
//!   [`AudioMixer::mix_into`] in the device's native format.

use std::sync::{
    atomic::{AtomicBool, Ordering},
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

use crate::mixer::{AudioMixer, StreamingResampler};

/// Frame size required by `nnnoiseless` (10 ms at 48 kHz, mono).
pub const RNNOISE_FRAME_SIZE: usize = 480;
/// Sample rate required by `nnnoiseless`.
const RNNOISE_SAMPLE_RATE: u32 = 48_000;
/// Log one warning per this many dropped frames to avoid spamming from the RT thread.
const DROP_WARN_INTERVAL: u64 = 100;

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

/// A selectable audio device. `id` is currently the device name (cpal 0.15
/// exposes no stable device id).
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

/// Enumerates input and output devices of the default host.
pub fn list_audio_devices() -> Result<AudioDevices> {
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

    Ok(AudioDevices {
        inputs: to_infos(inputs, &default_in),
        outputs: to_infos(outputs, &default_out),
    })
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
        debug!(enabled, "Noise suppression state updated");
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

fn effective_config(mut config: AudioConfig, settings: &RuntimeAudioSettings) -> AudioConfig {
    if settings.stereo_music_mode {
        config.channels = 2;
    }
    config.channels = config.channels.max(1);
    config
}

fn run_audio_thread(params: ThreadParams, ready_tx: std::sync::mpsc::Sender<Result<()>>) {
    let host = cpal::default_host();

    let input_stream = match open_input_stream(&host, &params) {
        Ok(stream) => stream,
        Err(err) => {
            error!(error = %format!("{err:#}"), "Failed to open audio input");
            let _ = ready_tx.send(Err(err));
            return;
        }
    };

    // Playback failures degrade to capture-only instead of aborting the call.
    let output_stream = match open_output_stream(&host, &params) {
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

    while params.running.load(Ordering::Relaxed) {
        thread::sleep(std::time::Duration::from_millis(25));
    }

    drop(output_stream);
    drop(input_stream);
    info!("Audio thread stopped");
}

// ---------------------------------------------------------------------------
// Device selection & format negotiation
// ---------------------------------------------------------------------------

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

fn open_input_stream(host: &cpal::Host, params: &ThreadParams) -> Result<cpal::Stream> {
    let devices = host
        .input_devices()
        .context("Failed to enumerate audio input devices")?;
    let device = pick_device(
        devices,
        host.default_input_device(),
        params.settings.input_device_id.as_deref(),
        "input",
    )?;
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

    let processor = CaptureProcessor::new(
        &params.config,
        neg.sample_rate,
        neg.channels,
        Arc::clone(&params.muted),
        Arc::clone(&params.rnnoise_enabled),
        params.pcm_tx.clone(),
    );
    let cfg = stream_config(&neg);

    let stream = match neg.format {
        SampleFormat::F32 => build_input::<f32>(&device, &cfg, processor),
        SampleFormat::I16 => build_input::<i16>(&device, &cfg, processor),
        SampleFormat::I32 => build_input::<i32>(&device, &cfg, processor),
        SampleFormat::U16 => build_input::<u16>(&device, &cfg, processor),
        SampleFormat::F64 => build_input::<f64>(&device, &cfg, processor),
        SampleFormat::U8 => build_input::<u8>(&device, &cfg, processor),
        other => bail!("Unsupported cpal input sample format: {other:?}"),
    }
    .context("Failed to build cpal input stream")?;
    Ok(stream)
}

fn build_input<T>(
    device: &cpal::Device,
    config: &StreamConfig,
    mut processor: CaptureProcessor,
) -> Result<cpal::Stream, cpal::BuildStreamError>
where
    T: SizedSample,
    i16: FromSample<T>,
{
    device.build_input_stream(
        config,
        move |data: &[T], _: &cpal::InputCallbackInfo| processor.process(data),
        |err| error!(error = %err, "cpal input stream error"),
        None,
    )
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
}

impl CaptureProcessor {
    fn new(
        target: &AudioConfig,
        device_rate: u32,
        device_channels: u16,
        muted: Arc<AtomicBool>,
        rnnoise_enabled: Arc<AtomicBool>,
        pcm_tx: mpsc::Sender<Vec<i16>>,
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
        self.resampled.clear();
        self.resampler.process(data, &mut self.resampled);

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
            let frame: Vec<i16> = self.staged.drain(..self.frame_len).collect();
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

fn open_output_stream(host: &cpal::Host, params: &ThreadParams) -> Result<cpal::Stream> {
    let devices = host
        .output_devices()
        .context("Failed to enumerate audio output devices")?;
    let device = pick_device(
        devices,
        host.default_output_device(),
        params.settings.output_device_id.as_deref(),
        "output",
    )?;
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

    let stream = match neg.format {
        SampleFormat::F32 => build_output::<f32>(&device, &cfg, renderer),
        SampleFormat::I16 => build_output::<i16>(&device, &cfg, renderer),
        SampleFormat::I32 => build_output::<i32>(&device, &cfg, renderer),
        SampleFormat::U16 => build_output::<u16>(&device, &cfg, renderer),
        SampleFormat::F64 => build_output::<f64>(&device, &cfg, renderer),
        SampleFormat::U8 => build_output::<u8>(&device, &cfg, renderer),
        other => bail!("Unsupported cpal output sample format: {other:?}"),
    }
    .context("Failed to build cpal output stream")?;
    Ok(stream)
}

fn build_output<T>(
    device: &cpal::Device,
    config: &StreamConfig,
    mut renderer: PlaybackRenderer,
) -> Result<cpal::Stream, cpal::BuildStreamError>
where
    T: SizedSample + FromSample<i16>,
{
    device.build_output_stream(
        config,
        move |data: &mut [T], _: &cpal::OutputCallbackInfo| renderer.render(data),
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
        );
        (p, muted, rn, rx)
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
        assert!(out.iter().all(|&s| s > 0.99));
    }

    #[test]
    fn settings_deserialize_with_defaults() {
        let s: RuntimeAudioSettings = serde_json::from_str(r#"{"rnnoise_enabled":true}"#).unwrap();
        assert!(s.rnnoise_enabled);
        assert!(s.input_device_id.is_none());
        assert!(!s.stereo_music_mode);
    }
}
