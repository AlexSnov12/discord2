//! System ("desktop") audio capture for screen sharing, without echoing the
//! Discord 2 voices that this very process is playing back.
//!
//! Output: interleaved `i16` frames of 10 ms at 48 kHz stereo (960 samples)
//! sent on the provided `pcm_tx`, ready for `TrackSource::ScreenshareAudio`.
//!
//! Strategies, best first:
//!
//! * **Windows 10 20348+** – WASAPI *process loopback* activated through
//!   `ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK)` with
//!   `PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE` on our own PID: the OS
//!   mixes every process *except* this one, so remote voices never reach the
//!   capture. No DSP needed.
//! * **Older Windows** – classic loopback of the default render endpoint plus
//!   echo subtraction against [`AudioMixer::recent_output_snapshot`].
//! * **Linux** – PipeWire/PulseAudio monitor of the default sink (a `cpal`
//!   input device whose name contains `monitor`, else `parec` / `pw-record`)
//!   plus the same echo subtraction.
//!
//! Echo subtraction: the mixer keeps the last second of what it handed to the
//! output device. A periodic normalized cross-correlation between the captured
//! monitor signal and that history estimates the playback latency (delay) and
//! the level change introduced by system/stream volume (gain); every frame
//! then subtracts the delayed, scaled reference with [`subtract_echo_frame`].
//!
//! When no loopback source exists, [`SystemAudioCapture::start`] returns an
//! error so the caller can warn and keep sharing video only.

use std::collections::VecDeque;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::thread::JoinHandle;

use anyhow::Result;
use tokio::sync::mpsc;
use tracing::{debug, warn};

use crate::mixer::{resample_linear_i16, AudioMixer, StreamingResampler};

/// Sample rate of emitted frames.
pub const SYSTEM_AUDIO_SAMPLE_RATE: u32 = 48_000;
/// Channel count of emitted frames.
pub const SYSTEM_AUDIO_CHANNELS: u16 = 2;
/// Interleaved samples per emitted 10 ms frame.
pub const SYSTEM_AUDIO_FRAME_SAMPLES: usize =
    (SYSTEM_AUDIO_SAMPLE_RATE as usize / 100) * SYSTEM_AUDIO_CHANNELS as usize;

const FRAME_FRAMES: usize = SYSTEM_AUDIO_FRAME_SAMPLES / SYSTEM_AUDIO_CHANNELS as usize;
const OUT_CH: usize = SYSTEM_AUDIO_CHANNELS as usize;

/// Longest playback latency (mixer → speaker → monitor) we search for.
const MAX_ECHO_DELAY_FRAMES: usize = SYSTEM_AUDIO_SAMPLE_RATE as usize / 5; // 200 ms
/// Correlation window used for each delay/gain estimate.
const ESTIMATE_WINDOW_FRAMES: usize = SYSTEM_AUDIO_SAMPLE_RATE as usize * 3 / 20; // 150 ms
/// Re-estimate the echo path every N frames (250 ms).
const ESTIMATE_INTERVAL_FRAMES: usize = 25;
/// Decimation used for the coarse delay search.
const COARSE_DECIMATION: usize = 4;
/// Minimum normalized correlation to trust a delay estimate.
const LOCK_MIN_NCC: f64 = 0.3;
/// Below this RMS (i16 units) the reference is treated as silence.
const MIN_REFERENCE_RMS: f64 = 64.0;
/// Upper bound for the estimated echo gain.
const MAX_ECHO_GAIN: f32 = 2.0;
/// Log every N-th dropped frame when the consumer can't keep up.
const DROP_WARN_INTERVAL: u64 = 100;

/// Subtracts the playback reference from the captured audio, sample by sample
/// (saturating). Only the overlapping prefix of both slices is touched.
pub fn subtract_echo_frame(captured: &mut [i16], playback_ref: &[i16]) {
    for (c, &r) in captured.iter_mut().zip(playback_ref) {
        *c = c.saturating_sub(r);
    }
}

/// Which mechanism is producing the system audio.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SystemAudioBackend {
    /// Windows process loopback excluding this process tree (no echo by design).
    WindowsProcessLoopback,
    /// Windows default-endpoint loopback + echo subtraction.
    WindowsEndpointLoopback,
    /// Linux `cpal` monitor device + echo subtraction.
    LinuxCpalMonitor,
    /// Linux `parec`/`pw-record` monitor subprocess + echo subtraction.
    LinuxMonitorProcess,
}

impl SystemAudioBackend {
    /// `true` when Discord 2 voices are removed by subtraction (best effort)
    /// instead of being excluded by the OS.
    pub fn uses_echo_subtraction(self) -> bool {
        !matches!(self, Self::WindowsProcessLoopback)
    }
}

/// Running system-audio capture. Stops on [`SystemAudioCapture::stop`] or drop.
pub struct SystemAudioCapture {
    backend: SystemAudioBackend,
    running: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
    #[cfg(target_os = "linux")]
    child: Option<linux::SharedChild>,
}

impl SystemAudioCapture {
    /// Starts capturing system audio, emitting 10 ms 48 kHz stereo frames on
    /// `pcm_tx`. Returns an error when no loopback/monitor source is available.
    pub fn start(mixer: Arc<AudioMixer>, pcm_tx: mpsc::Sender<Vec<i16>>) -> Result<Self> {
        let running = Arc::new(AtomicBool::new(true));
        let capture = platform_start(mixer, pcm_tx, Arc::clone(&running))?;
        debug!(backend = ?capture.backend, "System audio capture started");
        Ok(capture)
    }

    /// Mechanism in use (lets the UI tell the user whether echo removal is exact).
    pub fn backend(&self) -> SystemAudioBackend {
        self.backend
    }

    /// Stops the capture and waits for the worker thread to exit.
    pub fn stop(mut self) {
        self.shutdown();
    }

    fn shutdown(&mut self) {
        self.running.store(false, Ordering::Relaxed);
        #[cfg(target_os = "linux")]
        if let Some(child) = self.child.take() {
            linux::kill_child(&child);
        }
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for SystemAudioCapture {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
fn platform_start(
    _mixer: Arc<AudioMixer>,
    _pcm_tx: mpsc::Sender<Vec<i16>>,
    _running: Arc<AtomicBool>,
) -> Result<SystemAudioCapture> {
    anyhow::bail!("System audio capture is not supported on this platform")
}

// ---------------------------------------------------------------------------
// Shared frame plumbing
// ---------------------------------------------------------------------------

/// Converts arbitrary device chunks to 48 kHz stereo and regroups them into
/// exact 960-sample frames.
struct FrameAssembler {
    resampler: StreamingResampler,
    resampled: Vec<i16>,
    staged: Vec<i16>,
}

impl FrameAssembler {
    fn new(device_rate: u32, device_channels: u16) -> Self {
        Self {
            resampler: StreamingResampler::new(
                device_rate,
                device_channels,
                SYSTEM_AUDIO_SAMPLE_RATE,
                SYSTEM_AUDIO_CHANNELS,
            ),
            resampled: Vec::with_capacity(SYSTEM_AUDIO_FRAME_SAMPLES * 4),
            staged: Vec::with_capacity(SYSTEM_AUDIO_FRAME_SAMPLES * 4),
        }
    }

    fn push(&mut self, data: &[i16], mut emit: impl FnMut(Vec<i16>)) {
        self.resampled.clear();
        self.resampler.process(data, &mut self.resampled);
        self.staged.extend_from_slice(&self.resampled);
        self.drain(&mut emit);
    }

    /// Appends already-converted silence (used to fill capture gaps).
    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
    fn push_silence(&mut self, frames: usize, mut emit: impl FnMut(Vec<i16>)) {
        let len = self.staged.len() + frames * OUT_CH;
        self.staged.resize(len, 0);
        self.drain(&mut emit);
    }

    fn drain(&mut self, emit: &mut impl FnMut(Vec<i16>)) {
        while self.staged.len() >= SYSTEM_AUDIO_FRAME_SAMPLES {
            emit(self.staged.drain(..SYSTEM_AUDIO_FRAME_SAMPLES).collect());
        }
    }
}

/// Final per-frame stage: optional echo subtraction, then non-blocking send.
struct FrameProcessor {
    echo: Option<EchoCanceller>,
    pcm_tx: mpsc::Sender<Vec<i16>>,
    dropped: u64,
}

impl FrameProcessor {
    fn new(echo: Option<EchoCanceller>, pcm_tx: mpsc::Sender<Vec<i16>>) -> Self {
        Self {
            echo,
            pcm_tx,
            dropped: 0,
        }
    }

    /// Returns `false` once the receiver is gone (capture should stop).
    fn process(&mut self, mut frame: Vec<i16>) -> bool {
        if let Some(echo) = self.echo.as_mut() {
            echo.process(&mut frame);
        }
        match self.pcm_tx.try_send(frame) {
            Ok(()) => true,
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.dropped += 1;
                if self.dropped % DROP_WARN_INTERVAL == 1 {
                    warn!(
                        dropped = self.dropped,
                        "System audio channel full; dropping 10ms frames"
                    );
                }
                true
            }
            Err(mpsc::error::TrySendError::Closed(_)) => false,
        }
    }
}

// ---------------------------------------------------------------------------
// Echo subtraction
// ---------------------------------------------------------------------------

/// Estimated mixer-output → captured-monitor path.
#[derive(Debug, Clone, Copy, PartialEq)]
struct EchoPath {
    /// Delay in 48 kHz frames between the mixer history tail and the capture.
    delay: usize,
    /// Normalized cross-correlation at `delay` (confidence, `-1..=1`).
    ncc: f64,
    /// Least-squares scale of the reference inside the capture.
    gain: f32,
}

/// Removes Discord 2 playback (from the mixer history) out of a monitor capture.
struct EchoCanceller {
    mixer: Arc<AudioMixer>,
    /// Mono downmix of the most recent captured audio (pre-subtraction).
    history: VecDeque<f32>,
    path: Option<EchoPath>,
    countdown: usize,
    scaled: Vec<i16>,
}

impl EchoCanceller {
    fn new(mixer: Arc<AudioMixer>) -> Self {
        Self {
            mixer,
            history: VecDeque::with_capacity(ESTIMATE_WINDOW_FRAMES + FRAME_FRAMES),
            path: None,
            countdown: ESTIMATE_INTERVAL_FRAMES,
            scaled: Vec::with_capacity(SYSTEM_AUDIO_FRAME_SAMPLES),
        }
    }

    /// Processes one 48 kHz stereo frame in place.
    fn process(&mut self, frame: &mut [i16]) {
        let frames = frame.len() / OUT_CH;
        if frames == 0 {
            return;
        }

        self.history.extend(
            frame
                .chunks_exact(OUT_CH)
                .map(|f| f.iter().map(|&s| s as f32).sum::<f32>() / OUT_CH as f32),
        );
        if self.history.len() > ESTIMATE_WINDOW_FRAMES {
            let excess = self.history.len() - ESTIMATE_WINDOW_FRAMES;
            self.history.drain(..excess);
        }

        self.countdown = self.countdown.saturating_sub(1);
        let estimate = self.countdown == 0 && self.history.len() == ESTIMATE_WINDOW_FRAMES;

        let mut need = self.path.map_or(0, |p| p.delay + frames);
        if estimate {
            need = need.max(ESTIMATE_WINDOW_FRAMES + MAX_ECHO_DELAY_FRAMES);
        }
        if need == 0 {
            return;
        }
        let reference = self.reference(need);

        if estimate {
            self.countdown = ESTIMATE_INTERVAL_FRAMES;
            self.update_path(&reference);
        }

        let Some(path) = self.path else { return };
        if path.gain <= 0.0 {
            return;
        }
        let end = need - path.delay;
        let start = end - frames;
        let segment = &reference[start * OUT_CH..end * OUT_CH];
        if segment.iter().all(|&s| s == 0) {
            return;
        }
        self.scaled.clear();
        self.scaled.extend(segment.iter().map(|&s| {
            (s as f32 * path.gain)
                .round()
                .clamp(i16::MIN as f32, i16::MAX as f32) as i16
        }));
        subtract_echo_frame(frame, &self.scaled);
    }

    /// Last `frames` frames of mixer output, converted to 48 kHz stereo
    /// (left-padded with silence when less history exists).
    fn reference(&self, frames: usize) -> Vec<i16> {
        let rate = self.mixer.sample_rate();
        let ch = self.mixer.channels();
        let in_frames =
            (frames as u64 * rate as u64).div_ceil(SYSTEM_AUDIO_SAMPLE_RATE as u64) as usize + 2;
        let snapshot = self.mixer.recent_output_snapshot(in_frames * ch as usize);
        let converted = if rate == SYSTEM_AUDIO_SAMPLE_RATE && ch == SYSTEM_AUDIO_CHANNELS {
            snapshot
        } else {
            resample_linear_i16(
                &snapshot,
                rate,
                ch,
                SYSTEM_AUDIO_SAMPLE_RATE,
                SYSTEM_AUDIO_CHANNELS,
            )
        };
        let want = frames * OUT_CH;
        if converted.len() >= want {
            converted[converted.len() - want..].to_vec()
        } else {
            let mut padded = vec![0i16; want - converted.len()];
            padded.extend_from_slice(&converted);
            padded
        }
    }

    fn update_path(&mut self, reference: &[i16]) {
        let reference_mono: Vec<f32> = reference
            .chunks_exact(OUT_CH)
            .map(|f| f.iter().map(|&s| s as f32).sum::<f32>() / OUT_CH as f32)
            .collect();
        let captured: Vec<f32> = self.history.iter().copied().collect();
        let Some(found) = estimate_echo_path(&captured, &reference_mono, MAX_ECHO_DELAY_FRAMES)
        else {
            return; // Reference silent: keep the previous lock.
        };
        if found.ncc < LOCK_MIN_NCC {
            return;
        }
        let gain = match self.path {
            Some(prev) if prev.delay.abs_diff(found.delay) <= COARSE_DECIMATION => {
                0.7 * prev.gain + 0.3 * found.gain
            }
            _ => found.gain,
        };
        if self.path.map(|p| p.delay) != Some(found.delay) {
            debug!(
                delay = found.delay,
                ncc = found.ncc,
                gain,
                "System audio echo path locked"
            );
        }
        self.path = Some(EchoPath { gain, ..found });
    }
}

/// Finds the delay `d` (in frames, `0..=max_lag`) for which
/// `reference[len - d - w .. len - d]` best matches `captured` (length `w`).
/// `reference` must be tail-aligned with `captured` (same "now").
///
/// Returns `None` when inputs are too short or the reference is silent.
fn estimate_echo_path(captured: &[f32], reference: &[f32], max_lag: usize) -> Option<EchoPath> {
    let w = captured.len();
    if w < COARSE_DECIMATION * 8 || reference.len() < w {
        return None;
    }
    let max_lag = max_lag.min(reference.len() - w);

    // Coarse search on decimated signals, groups aligned to the shared tail.
    let cap_d = decimate_tail(captured, COARSE_DECIMATION);
    let ref_d = decimate_tail(reference, COARSE_DECIMATION);
    let wd = cap_d.len();
    let max_lag_d = (max_lag / COARSE_DECIMATION).min(ref_d.len().saturating_sub(wd));
    let cap_energy_d: f64 = cap_d.iter().map(|&v| (v as f64).powi(2)).sum();
    if cap_energy_d <= 0.0 {
        return None;
    }

    let mut prefix = Vec::with_capacity(ref_d.len() + 1);
    prefix.push(0.0f64);
    for &v in &ref_d {
        prefix.push(prefix.last().unwrap() + (v as f64).powi(2));
    }
    let min_energy_d = MIN_REFERENCE_RMS.powi(2) * wd as f64;

    let mut best: Option<(usize, f64)> = None;
    for lag in 0..=max_lag_d {
        let end = ref_d.len() - lag;
        let start = end - wd;
        let ref_energy = prefix[end] - prefix[start];
        if ref_energy < min_energy_d {
            continue;
        }
        let corr: f64 = cap_d
            .iter()
            .zip(&ref_d[start..end])
            .map(|(&c, &r)| c as f64 * r as f64)
            .sum();
        let ncc = corr / (cap_energy_d * ref_energy).sqrt();
        if best.map(|(_, b)| ncc > b).unwrap_or(true) {
            best = Some((lag, ncc));
        }
    }
    let (coarse, _) = best?;

    // Refine at full resolution around the coarse estimate.
    let center = coarse * COARSE_DECIMATION;
    let lo = center.saturating_sub(COARSE_DECIMATION);
    let hi = (center + COARSE_DECIMATION).min(max_lag);
    let cap_energy: f64 = captured.iter().map(|&v| (v as f64).powi(2)).sum();
    let mut refined: Option<EchoPath> = None;
    for delay in lo..=hi {
        let end = reference.len() - delay;
        let seg = &reference[end - w..end];
        let (mut corr, mut ref_energy) = (0.0f64, 0.0f64);
        for (&c, &r) in captured.iter().zip(seg) {
            corr += c as f64 * r as f64;
            ref_energy += (r as f64).powi(2);
        }
        if ref_energy <= 0.0 {
            continue;
        }
        let ncc = corr / (cap_energy * ref_energy).sqrt();
        if refined.map(|p| ncc > p.ncc).unwrap_or(true) {
            let gain = (corr / ref_energy).clamp(0.0, MAX_ECHO_GAIN as f64) as f32;
            refined = Some(EchoPath { delay, ncc, gain });
        }
    }
    refined
}

/// Averages groups of `factor` samples, dropping the oldest remainder so the
/// last group ends exactly at the last input sample.
fn decimate_tail(input: &[f32], factor: usize) -> Vec<f32> {
    let skip = input.len() % factor;
    input[skip..]
        .chunks_exact(factor)
        .map(|g| g.iter().sum::<f32>() / factor as f32)
        .collect()
}

// ---------------------------------------------------------------------------
// Raw PCM decoding helpers (WASAPI buffers / subprocess pipes)
// ---------------------------------------------------------------------------

/// Sample encodings found in loopback buffers.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PcmEncoding {
    I16,
    I24,
    I32,
    F32,
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
impl PcmEncoding {
    fn bytes_per_sample(self) -> usize {
        match self {
            Self::I16 => 2,
            Self::I24 => 3,
            Self::I32 | Self::F32 => 4,
        }
    }
}

/// Decodes little-endian interleaved PCM bytes into `i16` samples, appending to `out`.
fn decode_pcm_le(bytes: &[u8], encoding: PcmEncoding, out: &mut Vec<i16>) {
    match encoding {
        PcmEncoding::I16 => out.extend(
            bytes
                .chunks_exact(2)
                .map(|b| i16::from_le_bytes([b[0], b[1]])),
        ),
        PcmEncoding::I24 => out.extend(
            bytes
                .chunks_exact(3)
                .map(|b| i16::from_le_bytes([b[1], b[2]])),
        ),
        PcmEncoding::I32 => out.extend(
            bytes
                .chunks_exact(4)
                .map(|b| (i32::from_le_bytes([b[0], b[1], b[2], b[3]]) >> 16) as i16),
        ),
        PcmEncoding::F32 => out.extend(bytes.chunks_exact(4).map(|b| {
            let v = f32::from_le_bytes([b[0], b[1], b[2], b[3]]);
            (v.clamp(-1.0, 1.0) * i16::MAX as f32).round() as i16
        })),
    }
}

// ---------------------------------------------------------------------------
// Linux: PipeWire / PulseAudio monitor
// ---------------------------------------------------------------------------

#[cfg(target_os = "linux")]
fn platform_start(
    mixer: Arc<AudioMixer>,
    pcm_tx: mpsc::Sender<Vec<i16>>,
    running: Arc<AtomicBool>,
) -> Result<SystemAudioCapture> {
    let cpal_err = match linux::start_cpal_monitor(&mixer, &pcm_tx, &running) {
        Ok(worker) => {
            return Ok(SystemAudioCapture {
                backend: SystemAudioBackend::LinuxCpalMonitor,
                running,
                worker: Some(worker),
                child: None,
            })
        }
        Err(err) => err,
    };
    debug!(error = %format!("{cpal_err:#}"), "No cpal monitor device; trying monitor subprocess");

    let mut errors = vec![format!("cpal: {cpal_err:#}")];
    for cmd in linux::MONITOR_COMMANDS {
        match linux::start_monitor_process(cmd, &mixer, &pcm_tx, &running) {
            Ok((worker, child)) => {
                return Ok(SystemAudioCapture {
                    backend: SystemAudioBackend::LinuxMonitorProcess,
                    running,
                    worker: Some(worker),
                    child: Some(child),
                })
            }
            Err(err) => errors.push(format!("{}: {err:#}", cmd.program)),
        }
    }
    anyhow::bail!(
        "No system audio monitor source available ({})",
        errors.join("; ")
    )
}

#[cfg(target_os = "linux")]
mod linux {
    use std::io::Read;
    use std::process::{Child, Command, Stdio};
    use std::sync::mpsc::{sync_channel, RecvTimeoutError, SyncSender};
    use std::sync::{atomic::AtomicBool, atomic::Ordering, Arc, Mutex};
    use std::thread::{self, JoinHandle};
    use std::time::Duration;

    use anyhow::{anyhow, bail, Context, Result};
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use cpal::{FromSample, SampleFormat, SizedSample, StreamConfig};
    use tokio::sync::mpsc;
    use tracing::{info, warn};

    use super::{
        decode_pcm_le, EchoCanceller, FrameAssembler, FrameProcessor, PcmEncoding,
        SYSTEM_AUDIO_CHANNELS, SYSTEM_AUDIO_FRAME_SAMPLES, SYSTEM_AUDIO_SAMPLE_RATE,
    };
    use crate::mixer::AudioMixer;

    pub(super) type SharedChild = Arc<Mutex<Option<Child>>>;

    const STARTUP_TIMEOUT: Duration = Duration::from_secs(3);

    pub(super) struct MonitorCommand {
        pub program: &'static str,
        pub args: &'static [&'static str],
    }

    /// Raw s16le / 48 kHz / stereo monitor recorders, tried in order.
    pub(super) const MONITOR_COMMANDS: &[MonitorCommand] = &[
        MonitorCommand {
            program: "parec",
            args: &[
                "--device=@DEFAULT_MONITOR@",
                "--format=s16le",
                "--rate=48000",
                "--channels=2",
                "--latency-msec=20",
                "--raw",
                "--client-name=Discord 2 screen share",
            ],
        },
        MonitorCommand {
            program: "pw-record",
            args: &[
                "-P",
                "{ stream.capture.sink=true node.name=discord2-system-audio }",
                "--format=s16",
                "--rate=48000",
                "--channels=2",
                "--latency=20ms",
                "-",
            ],
        },
    ];

    pub(super) fn kill_child(child: &SharedChild) {
        let mut guard = child.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(mut c) = guard.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }

    // --- cpal monitor device -------------------------------------------------

    pub(super) fn start_cpal_monitor(
        mixer: &Arc<AudioMixer>,
        pcm_tx: &mpsc::Sender<Vec<i16>>,
        running: &Arc<AtomicBool>,
    ) -> Result<JoinHandle<()>> {
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<()>>();
        let mixer = Arc::clone(mixer);
        let pcm_tx = pcm_tx.clone();
        let running_t = Arc::clone(running);

        let worker = thread::Builder::new()
            .name("native-sysaudio-monitor".to_string())
            .spawn(move || {
                // Frames from the RT callback are processed here, off the RT thread.
                let (frame_tx, frame_rx) = sync_channel::<Vec<i16>>(32);
                let stream = match open_monitor_stream(frame_tx) {
                    Ok(stream) => stream,
                    Err(err) => {
                        let _ = ready_tx.send(Err(err));
                        return;
                    }
                };
                let _ = ready_tx.send(Ok(()));

                let mut processor = FrameProcessor::new(Some(EchoCanceller::new(mixer)), pcm_tx);
                while running_t.load(Ordering::Relaxed) {
                    match frame_rx.recv_timeout(Duration::from_millis(50)) {
                        Ok(frame) => {
                            if !processor.process(frame) {
                                break;
                            }
                        }
                        Err(RecvTimeoutError::Timeout) => {}
                        Err(RecvTimeoutError::Disconnected) => {
                            warn!("System audio monitor stream ended");
                            break;
                        }
                    }
                }
                drop(stream);
            })
            .context("Failed to spawn system audio monitor thread")?;

        match ready_rx.recv() {
            Ok(Ok(())) => Ok(worker),
            Ok(Err(err)) => {
                let _ = worker.join();
                Err(err)
            }
            Err(_) => {
                let _ = worker.join();
                Err(anyhow!("System audio monitor thread exited during startup"))
            }
        }
    }

    fn open_monitor_stream(frame_tx: SyncSender<Vec<i16>>) -> Result<cpal::Stream> {
        let host = cpal::default_host();
        let device = host
            .input_devices()
            .context("Failed to enumerate input devices")?
            .find(|d| {
                d.name()
                    .map(|n| n.to_lowercase().contains("monitor"))
                    .unwrap_or(false)
            })
            .ok_or_else(|| anyhow!("no input device with 'monitor' in its name"))?;
        let name = device.name().unwrap_or_else(|_| "<unknown>".into());

        let supported = device
            .default_input_config()
            .with_context(|| format!("No input config for monitor device '{name}'"))?;
        let format = supported.sample_format();
        let config: StreamConfig = supported.into();
        let assembler = FrameAssembler::new(config.sample_rate.0, config.channels);

        let stream = match format {
            SampleFormat::I16 => build::<i16>(&device, &config, assembler, frame_tx),
            SampleFormat::U16 => build::<u16>(&device, &config, assembler, frame_tx),
            SampleFormat::I32 => build::<i32>(&device, &config, assembler, frame_tx),
            SampleFormat::F32 => build::<f32>(&device, &config, assembler, frame_tx),
            SampleFormat::F64 => build::<f64>(&device, &config, assembler, frame_tx),
            SampleFormat::U8 => build::<u8>(&device, &config, assembler, frame_tx),
            other => bail!("Unsupported monitor sample format: {other:?}"),
        }
        .with_context(|| format!("Failed to open monitor device '{name}'"))?;
        stream.play().context("Failed to start monitor stream")?;
        info!(
            device = %name,
            rate = config.sample_rate.0,
            channels = config.channels,
            "Capturing system audio from monitor device"
        );
        Ok(stream)
    }

    fn build<T>(
        device: &cpal::Device,
        config: &StreamConfig,
        mut assembler: FrameAssembler,
        frame_tx: SyncSender<Vec<i16>>,
    ) -> Result<cpal::Stream, cpal::BuildStreamError>
    where
        T: SizedSample,
        i16: FromSample<T>,
    {
        let mut converted: Vec<i16> = Vec::new();
        device.build_input_stream(
            config,
            move |data: &[T], _: &cpal::InputCallbackInfo| {
                converted.clear();
                converted.extend(data.iter().map(|&s| i16::from_sample_(s)));
                assembler.push(&converted, |frame| {
                    let _ = frame_tx.try_send(frame);
                });
            },
            |err| warn!(error = %err, "System audio monitor stream error"),
            None,
        )
    }

    // --- parec / pw-record subprocess ---------------------------------------

    pub(super) fn start_monitor_process(
        cmd: &MonitorCommand,
        mixer: &Arc<AudioMixer>,
        pcm_tx: &mpsc::Sender<Vec<i16>>,
        running: &Arc<AtomicBool>,
    ) -> Result<(JoinHandle<()>, SharedChild)> {
        let mut child = Command::new(cmd.program)
            .args(cmd.args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .with_context(|| format!("Failed to spawn {}", cmd.program))?;
        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow!("{} has no stdout", cmd.program))?;
        let shared: SharedChild = Arc::new(Mutex::new(Some(child)));

        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<()>>();
        let mixer = Arc::clone(mixer);
        let pcm_tx = pcm_tx.clone();
        let running_t = Arc::clone(running);
        let program = cmd.program;

        let worker = thread::Builder::new()
            .name("native-sysaudio-pipe".to_string())
            .spawn(move || {
                let mut bytes = vec![0u8; SYSTEM_AUDIO_FRAME_SAMPLES * 2];
                let mut samples = Vec::with_capacity(SYSTEM_AUDIO_FRAME_SAMPLES);
                let mut assembler =
                    FrameAssembler::new(SYSTEM_AUDIO_SAMPLE_RATE, SYSTEM_AUDIO_CHANNELS);
                let mut processor = FrameProcessor::new(Some(EchoCanceller::new(mixer)), pcm_tx);
                let mut ready = Some(ready_tx);

                while running_t.load(Ordering::Relaxed) {
                    if let Err(err) = stdout.read_exact(&mut bytes) {
                        match ready.take() {
                            Some(tx) => {
                                let _ = tx.send(Err(anyhow!("{program} produced no audio: {err}")));
                            }
                            None if running_t.load(Ordering::Relaxed) => {
                                warn!(error = %err, "{program} system audio stream ended");
                            }
                            None => {}
                        }
                        return;
                    }
                    if let Some(tx) = ready.take() {
                        let _ = tx.send(Ok(()));
                    }
                    samples.clear();
                    decode_pcm_le(&bytes, PcmEncoding::I16, &mut samples);
                    let mut alive = true;
                    assembler.push(&samples, |frame| alive &= processor.process(frame));
                    if !alive {
                        return;
                    }
                }
            })
            .context("Failed to spawn system audio pipe thread")?;

        match ready_rx.recv_timeout(STARTUP_TIMEOUT) {
            Ok(Ok(())) => {
                info!(program, "Capturing system audio from default sink monitor");
                Ok((worker, shared))
            }
            Ok(Err(err)) => {
                kill_child(&shared);
                let _ = worker.join();
                Err(err)
            }
            Err(_) => {
                kill_child(&shared);
                let _ = worker.join();
                bail!("{program} produced no audio within {STARTUP_TIMEOUT:?}")
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Windows: WASAPI process loopback (+ endpoint loopback fallback)
// ---------------------------------------------------------------------------

#[cfg(target_os = "windows")]
fn platform_start(
    mixer: Arc<AudioMixer>,
    pcm_tx: mpsc::Sender<Vec<i16>>,
    running: Arc<AtomicBool>,
) -> Result<SystemAudioCapture> {
    let (worker, backend) = windows_impl::start(mixer, pcm_tx, Arc::clone(&running))?;
    Ok(SystemAudioCapture {
        backend,
        running,
        worker: Some(worker),
    })
}

#[cfg(target_os = "windows")]
mod windows_impl {
    use std::ffi::c_void;
    use std::sync::{atomic::AtomicBool, atomic::Ordering, Arc, Condvar, Mutex};
    use std::thread::{self, JoinHandle};
    use std::time::{Duration, Instant};

    use anyhow::{anyhow, bail, Context, Result};
    use tokio::sync::mpsc;
    use tracing::{error, info, warn};
    use windows::core::{implement, Interface, GUID, HRESULT, PROPVARIANT};
    use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
    use windows::Win32::Media::Audio::{
        eConsole, eRender, ActivateAudioInterfaceAsync, IActivateAudioInterfaceAsyncOperation,
        IActivateAudioInterfaceCompletionHandler, IActivateAudioInterfaceCompletionHandler_Impl,
        IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator,
        AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
        AUDCLNT_STREAMFLAGS_EVENTCALLBACK, AUDCLNT_STREAMFLAGS_LOOPBACK,
        AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, AUDIOCLIENT_ACTIVATION_PARAMS,
        AUDIOCLIENT_ACTIVATION_PARAMS_0, AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS, PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
        VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, WAVEFORMATEX, WAVEFORMATEXTENSIBLE,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IAgileObject,
        IAgileObject_Impl, CLSCTX_ALL, COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Threading::{
        CreateEventW, GetCurrentProcessId, WaitForSingleObject,
    };

    use super::{
        decode_pcm_le, EchoCanceller, FrameAssembler, FrameProcessor, PcmEncoding,
        SystemAudioBackend, SYSTEM_AUDIO_CHANNELS, SYSTEM_AUDIO_SAMPLE_RATE,
    };
    use crate::mixer::AudioMixer;

    /// 100-ns units: 200 ms shared-mode buffer.
    const BUFFER_DURATION_HNS: i64 = 2_000_000;
    const ACTIVATION_TIMEOUT: Duration = Duration::from_secs(5);
    const POLL_INTERVAL: Duration = Duration::from_millis(10);
    /// Without packets for this long, emit silence so the track keeps its clock.
    const SILENCE_GAP: Duration = Duration::from_millis(40);

    const WAVE_FORMAT_PCM_TAG: u16 = 1;
    const WAVE_FORMAT_IEEE_FLOAT_TAG: u16 = 3;
    const WAVE_FORMAT_EXTENSIBLE_TAG: u16 = 0xFFFE;
    const SUBTYPE_PCM: GUID = GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);
    const SUBTYPE_IEEE_FLOAT: GUID = GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);
    const VT_BLOB: u16 = 65;

    /// Binary layout of a `PROPVARIANT` holding a `VT_BLOB`.
    #[repr(C)]
    struct BlobPropVariant {
        vt: u16,
        reserved1: u16,
        reserved2: u16,
        reserved3: u16,
        cb_size: u32,
        blob_data: *mut u8,
    }

    const _: () =
        assert!(std::mem::size_of::<BlobPropVariant>() == std::mem::size_of::<PROPVARIANT>());

    pub(super) fn start(
        mixer: Arc<AudioMixer>,
        pcm_tx: mpsc::Sender<Vec<i16>>,
        running: Arc<AtomicBool>,
    ) -> Result<(JoinHandle<()>, SystemAudioBackend)> {
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<SystemAudioBackend>>();
        let worker = thread::Builder::new()
            .name("native-sysaudio-wasapi".to_string())
            .spawn(move || run(mixer, pcm_tx, running, ready_tx))
            .context("Failed to spawn WASAPI loopback thread")?;
        match ready_rx.recv() {
            Ok(Ok(backend)) => Ok((worker, backend)),
            Ok(Err(err)) => {
                let _ = worker.join();
                Err(err)
            }
            Err(_) => {
                let _ = worker.join();
                Err(anyhow!("WASAPI loopback thread exited during startup"))
            }
        }
    }

    struct ComGuard;
    impl Drop for ComGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    struct EventHandle(HANDLE);
    impl Drop for EventHandle {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    /// An initialized loopback client ready to start.
    struct LoopbackSession {
        client: IAudioClient,
        capture: IAudioCaptureClient,
        event: Option<EventHandle>,
        rate: u32,
        channels: u16,
        encoding: PcmEncoding,
        backend: SystemAudioBackend,
    }

    fn run(
        mixer: Arc<AudioMixer>,
        pcm_tx: mpsc::Sender<Vec<i16>>,
        running: Arc<AtomicBool>,
        ready_tx: std::sync::mpsc::Sender<Result<SystemAudioBackend>>,
    ) {
        if let Err(err) = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.ok() {
            let _ = ready_tx.send(Err(anyhow!("CoInitializeEx failed: {err}")));
            return;
        }
        let _com = ComGuard;

        let session = match open_process_loopback() {
            Ok(session) => Ok(session),
            Err(err) => {
                warn!(
                    error = %format!("{err:#}"),
                    "Process loopback unavailable (needs Windows 10 20348+); \
                     falling back to endpoint loopback with echo subtraction"
                );
                open_endpoint_loopback()
            }
        };
        let session = match session.and_then(|s| {
            unsafe { s.client.Start() }.context("IAudioClient::Start failed")?;
            Ok(s)
        }) {
            Ok(session) => session,
            Err(err) => {
                let _ = ready_tx.send(Err(err.context("No system audio loopback available")));
                return;
            }
        };
        info!(
            backend = ?session.backend,
            rate = session.rate,
            channels = session.channels,
            "Capturing system audio via WASAPI"
        );
        let _ = ready_tx.send(Ok(session.backend));

        let echo = session
            .backend
            .uses_echo_subtraction()
            .then(|| EchoCanceller::new(mixer));
        let mut processor = FrameProcessor::new(echo, pcm_tx);
        let mut assembler = FrameAssembler::new(session.rate, session.channels);
        if let Err(err) = capture_loop(&session, &running, &mut assembler, &mut processor) {
            error!(error = %format!("{err:#}"), "System audio capture stopped");
        }
        unsafe {
            let _ = session.client.Stop();
        }
    }

    fn capture_loop(
        session: &LoopbackSession,
        running: &AtomicBool,
        assembler: &mut FrameAssembler,
        processor: &mut FrameProcessor,
    ) -> Result<()> {
        let frame_bytes = session.channels as usize * session.encoding.bytes_per_sample();
        let mut samples: Vec<i16> = Vec::new();
        let mut last_audio = Instant::now();
        let mut alive = true;

        while running.load(Ordering::Relaxed) && alive {
            match &session.event {
                Some(event) => {
                    let wait = unsafe { WaitForSingleObject(event.0, 20) };
                    if wait != WAIT_OBJECT_0 {
                        fill_silence(&mut last_audio, assembler, processor, &mut alive);
                        continue;
                    }
                }
                None => thread::sleep(POLL_INTERVAL),
            }

            let mut got_packet = false;
            loop {
                let next = unsafe { session.capture.GetNextPacketSize() }
                    .context("GetNextPacketSize failed")?;
                if next == 0 {
                    break;
                }
                let mut data: *mut u8 = std::ptr::null_mut();
                let mut frames = 0u32;
                let mut flags = 0u32;
                unsafe {
                    session
                        .capture
                        .GetBuffer(&mut data, &mut frames, &mut flags, None, None)
                }
                .context("IAudioCaptureClient::GetBuffer failed")?;

                samples.clear();
                if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || data.is_null() {
                    samples.resize(frames as usize * session.channels as usize, 0);
                } else {
                    let bytes =
                        unsafe { std::slice::from_raw_parts(data, frames as usize * frame_bytes) };
                    decode_pcm_le(bytes, session.encoding, &mut samples);
                }
                unsafe { session.capture.ReleaseBuffer(frames) }
                    .context("IAudioCaptureClient::ReleaseBuffer failed")?;

                assembler.push(&samples, |frame| alive &= processor.process(frame));
                got_packet = true;
            }

            if got_packet {
                last_audio = Instant::now();
            } else {
                fill_silence(&mut last_audio, assembler, processor, &mut alive);
            }
        }
        Ok(())
    }

    /// Endpoint loopback delivers no packets while nothing plays; keep the
    /// outgoing track fed with silence instead of stalling it.
    fn fill_silence(
        last_audio: &mut Instant,
        assembler: &mut FrameAssembler,
        processor: &mut FrameProcessor,
        alive: &mut bool,
    ) {
        let gap = last_audio.elapsed();
        if gap < SILENCE_GAP {
            return;
        }
        let frames = (gap.as_secs_f64() * SYSTEM_AUDIO_SAMPLE_RATE as f64) as usize;
        assembler.push_silence(frames, |frame| *alive &= processor.process(frame));
        *last_audio += Duration::from_secs_f64(frames as f64 / SYSTEM_AUDIO_SAMPLE_RATE as f64);
    }

    // --- Process loopback (excludes our own process tree) -------------------

    #[implement(IActivateAudioInterfaceCompletionHandler, IAgileObject)]
    struct ActivationHandler {
        done: Arc<(Mutex<bool>, Condvar)>,
    }

    impl IActivateAudioInterfaceCompletionHandler_Impl for ActivationHandler_Impl {
        fn ActivateCompleted(
            &self,
            _operation: Option<&IActivateAudioInterfaceAsyncOperation>,
        ) -> windows::core::Result<()> {
            let (lock, cvar) = &*self.done;
            *lock.lock().unwrap_or_else(|p| p.into_inner()) = true;
            cvar.notify_all();
            Ok(())
        }
    }

    impl IAgileObject_Impl for ActivationHandler_Impl {}

    fn open_process_loopback() -> Result<LoopbackSession> {
        let mut params = AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
                ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                    TargetProcessId: unsafe { GetCurrentProcessId() },
                    ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
                },
            },
        };
        let prop = BlobPropVariant {
            vt: VT_BLOB,
            reserved1: 0,
            reserved2: 0,
            reserved3: 0,
            cb_size: std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
            blob_data: &mut params as *mut _ as *mut u8,
        };

        let done = Arc::new((Mutex::new(false), Condvar::new()));
        let handler: IActivateAudioInterfaceCompletionHandler = ActivationHandler {
            done: Arc::clone(&done),
        }
        .into();

        let operation = unsafe {
            ActivateAudioInterfaceAsync(
                VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
                &IAudioClient::IID,
                Some(&prop as *const BlobPropVariant as *const PROPVARIANT),
                &handler,
            )
        }
        .context("ActivateAudioInterfaceAsync failed")?;

        {
            let (lock, cvar) = &*done;
            let guard = lock.lock().unwrap_or_else(|p| p.into_inner());
            let (guard, timeout) = cvar
                .wait_timeout_while(guard, ACTIVATION_TIMEOUT, |finished| !*finished)
                .unwrap_or_else(|p| p.into_inner());
            if timeout.timed_out() && !*guard {
                bail!("Process loopback activation timed out");
            }
        }

        let mut activate_hr = HRESULT(0);
        let mut unknown = None;
        unsafe { operation.GetActivateResult(&mut activate_hr, &mut unknown) }
            .context("GetActivateResult failed")?;
        activate_hr
            .ok()
            .context("Process loopback activation failed")?;
        let client: IAudioClient = unknown
            .ok_or_else(|| anyhow!("Process loopback returned no interface"))?
            .cast()
            .context("Process loopback interface is not IAudioClient")?;

        // Process loopback clients don't support GetMixFormat: request our format.
        let block_align = SYSTEM_AUDIO_CHANNELS * 2;
        let format = WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_PCM_TAG,
            nChannels: SYSTEM_AUDIO_CHANNELS,
            nSamplesPerSec: SYSTEM_AUDIO_SAMPLE_RATE,
            nAvgBytesPerSec: SYSTEM_AUDIO_SAMPLE_RATE * block_align as u32,
            nBlockAlign: block_align,
            wBitsPerSample: 16,
            cbSize: 0,
        };
        unsafe {
            client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK
                    | AUDCLNT_STREAMFLAGS_EVENTCALLBACK
                    | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                    | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                BUFFER_DURATION_HNS,
                0,
                &format,
                None,
            )
        }
        .context("Process loopback IAudioClient::Initialize failed")?;

        let event = EventHandle(
            unsafe { CreateEventW(None, false, false, None) }.context("CreateEventW failed")?,
        );
        unsafe { client.SetEventHandle(event.0) }.context("SetEventHandle failed")?;
        let capture: IAudioCaptureClient =
            unsafe { client.GetService() }.context("GetService(IAudioCaptureClient) failed")?;

        Ok(LoopbackSession {
            client,
            capture,
            event: Some(event),
            rate: SYSTEM_AUDIO_SAMPLE_RATE,
            channels: SYSTEM_AUDIO_CHANNELS,
            encoding: PcmEncoding::I16,
            backend: SystemAudioBackend::WindowsProcessLoopback,
        })
    }

    // --- Endpoint loopback fallback ----------------------------------------

    struct MixFormat(*mut WAVEFORMATEX);
    impl Drop for MixFormat {
        fn drop(&mut self) {
            unsafe { CoTaskMemFree(Some(self.0 as *const c_void)) };
        }
    }

    fn open_endpoint_loopback() -> Result<LoopbackSession> {
        let enumerator: IMMDeviceEnumerator =
            unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
                .context("Failed to create IMMDeviceEnumerator")?;
        let device = unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) }
            .context("No default render endpoint")?;
        let client: IAudioClient = unsafe { device.Activate(CLSCTX_ALL, None) }
            .context("Failed to activate IAudioClient on render endpoint")?;

        let mix = MixFormat(unsafe { client.GetMixFormat() }.context("GetMixFormat failed")?);
        let wf = unsafe { std::ptr::read_unaligned(mix.0) };
        let (tag, bits) = (wf.wFormatTag, wf.wBitsPerSample);
        let (rate, channels) = (wf.nSamplesPerSec, wf.nChannels);
        let sub_format = if tag == WAVE_FORMAT_EXTENSIBLE_TAG {
            let ext = unsafe { std::ptr::read_unaligned(mix.0 as *const WAVEFORMATEXTENSIBLE) };
            Some(ext.SubFormat)
        } else {
            None
        };
        let is_float = tag == WAVE_FORMAT_IEEE_FLOAT_TAG || sub_format == Some(SUBTYPE_IEEE_FLOAT);
        let is_pcm = tag == WAVE_FORMAT_PCM_TAG || sub_format == Some(SUBTYPE_PCM);
        let encoding = match (is_float, is_pcm, bits) {
            (true, _, 32) => PcmEncoding::F32,
            (_, true, 16) => PcmEncoding::I16,
            (_, true, 24) => PcmEncoding::I24,
            (_, true, 32) => PcmEncoding::I32,
            _ => bail!("Unsupported endpoint mix format (tag {tag:#x}, {bits} bits)"),
        };
        if channels == 0 || rate == 0 {
            bail!("Invalid endpoint mix format ({rate} Hz, {channels} channels)");
        }

        unsafe {
            client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK,
                BUFFER_DURATION_HNS,
                0,
                mix.0,
                None,
            )
        }
        .context("Endpoint loopback IAudioClient::Initialize failed")?;
        let capture: IAudioCaptureClient =
            unsafe { client.GetService() }.context("GetService(IAudioCaptureClient) failed")?;

        Ok(LoopbackSession {
            client,
            capture,
            event: None,
            rate,
            channels,
            encoding,
            backend: SystemAudioBackend::WindowsEndpointLoopback,
        })
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    /// Deterministic pseudo-random noise (speech-like broadband reference).
    fn noise(len: usize, seed: u32, amplitude: f32) -> Vec<i16> {
        let mut state = seed.wrapping_mul(2_654_435_761).max(1);
        (0..len)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                ((state as f32 / u32::MAX as f32) * 2.0 - 1.0) * amplitude
            })
            .map(|v| v as i16)
            .collect()
    }

    fn rms(samples: &[i16]) -> f64 {
        if samples.is_empty() {
            return 0.0;
        }
        (samples.iter().map(|&s| (s as f64).powi(2)).sum::<f64>() / samples.len() as f64).sqrt()
    }

    #[test]
    fn subtract_echo_removes_matching_discord_playback_preserving_game_audio() {
        let game = vec![1000i16, -1000, 500, -500];
        let voice = vec![400i16, 200, -300, 100];
        let mut captured: Vec<i16> = game.iter().zip(&voice).map(|(g, v)| g + v).collect();
        subtract_echo_frame(&mut captured, &voice);
        assert_eq!(captured, game);
    }

    #[test]
    fn subtract_echo_saturates_and_tolerates_length_mismatch() {
        let mut captured = vec![i16::MIN, i16::MAX, 10, 20];
        subtract_echo_frame(&mut captured, &[1, -1]);
        assert_eq!(captured, vec![i16::MIN, i16::MAX, 10, 20]);

        let mut short = vec![100i16];
        subtract_echo_frame(&mut short, &[40, 50, 60]);
        assert_eq!(short, vec![60]);

        let mut untouched = vec![5i16, 6];
        subtract_echo_frame(&mut untouched, &[]);
        assert_eq!(untouched, vec![5, 6]);
    }

    #[test]
    fn estimate_echo_path_finds_delay_and_gain() {
        let max_lag = 2000;
        let w = 3000;
        let delay = 777;
        let gain = 0.6f32;
        let reference: Vec<f32> = noise(w + max_lag, 7, 8000.0)
            .into_iter()
            .map(f32::from)
            .collect();
        let game: Vec<f32> = noise(w, 99, 2000.0).into_iter().map(f32::from).collect();
        let end = reference.len() - delay;
        let captured: Vec<f32> = reference[end - w..end]
            .iter()
            .zip(&game)
            .map(|(&r, &g)| r * gain + g)
            .collect();

        let path = estimate_echo_path(&captured, &reference, max_lag).expect("path");
        assert_eq!(path.delay, delay);
        assert!(path.ncc > 0.8, "ncc {}", path.ncc);
        assert!((path.gain - gain).abs() < 0.05, "gain {}", path.gain);
    }

    #[test]
    fn estimate_echo_path_ignores_silent_reference() {
        let reference = vec![0.0f32; 5000];
        let captured: Vec<f32> = noise(1000, 3, 5000.0).into_iter().map(f32::from).collect();
        assert!(estimate_echo_path(&captured, &reference, 2000).is_none());
        assert!(estimate_echo_path(&[], &reference, 2000).is_none());
    }

    /// End-to-end: mixer plays voices, the monitor captures game audio plus the
    /// voices delayed and attenuated by "system volume"; the canceller must
    /// lock and strip the voices while leaving the game audio intact.
    fn run_canceller(mixer_rate: u32, mixer_channels: u16) -> (f64, f64) {
        let mixer = AudioMixer::new(mixer_rate, mixer_channels);
        let mut canceller = EchoCanceller::new(Arc::clone(&mixer));

        let total_frames = 200usize; // 2 s
        let delay_frames = 1_440usize; // 30 ms playback latency
        let gain = 0.5f32;
        // Voice as played by the mixer, generated at the mixer's own format.
        let mixer_frame_samples = (mixer_rate as usize / 100) * mixer_channels as usize;
        let voice_native = noise(total_frames * mixer_frame_samples, 11, 6000.0);
        // The same voice as it appears at 48 kHz stereo on the monitor.
        let voice_48k = resample_linear_i16(&voice_native, mixer_rate, mixer_channels, 48_000, 2);
        let game = noise(total_frames * SYSTEM_AUDIO_FRAME_SAMPLES, 23, 3000.0);

        let mut out = vec![0i16; mixer_frame_samples];
        let mut residual_err = Vec::new();
        let mut residual_game = Vec::new();
        for k in 0..total_frames {
            let chunk = &voice_native[k * mixer_frame_samples..(k + 1) * mixer_frame_samples];
            mixer.push_remote_samples("alice", chunk, mixer_rate, mixer_channels);
            mixer.mix_into(&mut out, mixer_rate, mixer_channels);

            let mut frame = Vec::with_capacity(SYSTEM_AUDIO_FRAME_SAMPLES);
            for i in 0..FRAME_FRAMES {
                let t = (k * FRAME_FRAMES + i) as isize - delay_frames as isize;
                for c in 0..OUT_CH {
                    let g = game[(k * FRAME_FRAMES + i) * OUT_CH + c] as f32;
                    let v = if t >= 0 && (t as usize) * OUT_CH + c < voice_48k.len() {
                        voice_48k[t as usize * OUT_CH + c] as f32 * gain
                    } else {
                        0.0
                    };
                    frame.push((g + v).round() as i16);
                }
            }
            canceller.process(&mut frame);

            if k >= total_frames / 2 {
                let g = &game[k * SYSTEM_AUDIO_FRAME_SAMPLES..(k + 1) * SYSTEM_AUDIO_FRAME_SAMPLES];
                residual_err.extend(frame.iter().zip(g).map(|(&f, &g)| f.saturating_sub(g)));
                residual_game.extend_from_slice(g);
            }
        }
        let path = canceller.path.expect("echo path should lock");
        assert!(
            path.delay.abs_diff(delay_frames) <= 2,
            "delay {} (expected {delay_frames})",
            path.delay
        );
        (rms(&residual_err), rms(&residual_game))
    }

    #[test]
    fn echo_canceller_strips_delayed_voices_from_monitor_capture() {
        let (err, game) = run_canceller(48_000, 2);
        let voice_level = 6000.0 / 3f64.sqrt() * 0.5;
        assert!(
            err < voice_level * 0.05,
            "residual {err:.1} vs voice {voice_level:.1}"
        );
        assert!(game > 1000.0);
    }

    #[test]
    fn echo_canceller_handles_mixer_format_conversion() {
        // Mixer running at 48 kHz mono: reference is up-mixed to stereo.
        let (err, _) = run_canceller(48_000, 1);
        let voice_level = 6000.0 / 3f64.sqrt() * 0.5;
        assert!(
            err < voice_level * 0.1,
            "residual {err:.1} vs voice {voice_level:.1}"
        );
    }

    #[test]
    fn echo_canceller_is_transparent_without_discord_playback() {
        let mixer = AudioMixer::new(48_000, 2);
        let mut canceller = EchoCanceller::new(Arc::clone(&mixer));
        let game = noise(100 * SYSTEM_AUDIO_FRAME_SAMPLES, 5, 4000.0);
        let mut out = vec![0i16; SYSTEM_AUDIO_FRAME_SAMPLES];
        for chunk in game.chunks(SYSTEM_AUDIO_FRAME_SAMPLES) {
            mixer.mix_into(&mut out, 48_000, 2); // silence
            let mut frame = chunk.to_vec();
            canceller.process(&mut frame);
            assert_eq!(frame, chunk);
        }
        assert!(canceller.path.is_none());
    }

    #[test]
    fn frame_assembler_emits_10ms_48k_stereo_frames() {
        let mut assembler = FrameAssembler::new(44_100, 1);
        let mut frames = Vec::new();
        // 1 s of 44.1 kHz mono in odd-sized chunks.
        let input = vec![1000i16; 44_100];
        for chunk in input.chunks(437) {
            assembler.push(chunk, |f| frames.push(f));
        }
        assert!(
            (frames.len() as i64 - 100).abs() <= 1,
            "{} frames",
            frames.len()
        );
        assert!(frames.iter().all(|f| f.len() == SYSTEM_AUDIO_FRAME_SAMPLES));
        assert!(frames.iter().flatten().all(|&s| s == 1000));

        let mut silent = Vec::new();
        assembler.push_silence(FRAME_FRAMES * 2, |f| silent.push(f));
        assert!(!silent.is_empty());
    }

    #[test]
    fn frame_processor_forwards_frames_and_reports_closed_channel() {
        let (tx, mut rx) = mpsc::channel(1);
        let mut processor = FrameProcessor::new(None, tx);
        assert!(processor.process(vec![1; SYSTEM_AUDIO_FRAME_SAMPLES]));
        // Full channel drops without blocking.
        assert!(processor.process(vec![2; SYSTEM_AUDIO_FRAME_SAMPLES]));
        assert_eq!(processor.dropped, 1);
        assert_eq!(rx.try_recv().unwrap()[0], 1);
        drop(rx);
        assert!(!processor.process(vec![3; SYSTEM_AUDIO_FRAME_SAMPLES]));
    }

    #[test]
    fn decode_pcm_le_handles_loopback_encodings() {
        let mut out = Vec::new();
        decode_pcm_le(&[0x34, 0x12, 0xFF, 0xFF], PcmEncoding::I16, &mut out);
        assert_eq!(out, vec![0x1234, -1]);

        out.clear();
        decode_pcm_le(&[0x00, 0x34, 0x12], PcmEncoding::I24, &mut out);
        assert_eq!(out, vec![0x1234]);

        out.clear();
        decode_pcm_le(&0x1234_5678i32.to_le_bytes(), PcmEncoding::I32, &mut out);
        assert_eq!(out, vec![0x1234]);

        out.clear();
        let mut bytes = Vec::new();
        for v in [1.0f32, -1.0, 0.0, 2.0] {
            bytes.extend_from_slice(&v.to_le_bytes());
        }
        decode_pcm_le(&bytes, PcmEncoding::F32, &mut out);
        assert_eq!(out, vec![i16::MAX, -i16::MAX, 0, i16::MAX]);
    }
}
