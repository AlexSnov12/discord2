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
//!   `PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE` on the Discord 2
//!   desktop app's PID (`DISCORD2_HOST_PID`, set by Electron when it spawns
//!   us; our own PID when run standalone): the OS mixes every process *except*
//!   that tree — Electron, its renderers (playlist, app sounds) and this engine
//!   — so the call never reaches the capture. No DSP needed.
//! * **Older Windows** – classic loopback of the default render endpoint plus
//!   echo subtraction against the mixer output ([`AudioMixer::output_since`]).
//! * **Linux (PipeWire)** – a capture node linked only to the playback streams
//!   of other applications, excluding the Discord 2 process tree
//!   ([`crate::system_audio_pipewire`]): the voices never reach the capture,
//!   no DSP needed. `DISCORD2_SYSTEM_AUDIO=monitor` forces the fallback below.
//! * **Linux fallback** – PipeWire/PulseAudio monitor of the default sink (a
//!   `cpal` input device whose name contains `monitor`, else `parec` /
//!   `pw-record`) plus the same echo subtraction.
//!
//! Echo subtraction: the mixer keeps the last second of what it handed to the
//! output device, indexed by an absolute sample position. A periodic normalized
//! cross-correlation between the captured monitor signal and that history
//! estimates a constant position offset (playback + monitor latency, up to
//! 400 ms) and the per-channel level change introduced by system/stream volume.
//! Every frame then cancels the aligned reference with a short NLMS filter and
//! a residual-echo suppressor (see the "Echo subtraction" section).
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

use crate::mixer::{AudioMixer, StreamingResampler};

/// Sample rate of emitted frames.
pub const SYSTEM_AUDIO_SAMPLE_RATE: u32 = 48_000;
/// Channel count of emitted frames.
pub const SYSTEM_AUDIO_CHANNELS: u16 = 2;
/// Interleaved samples per emitted 10 ms frame.
pub const SYSTEM_AUDIO_FRAME_SAMPLES: usize =
    (SYSTEM_AUDIO_SAMPLE_RATE as usize / 100) * SYSTEM_AUDIO_CHANNELS as usize;

const FRAME_FRAMES: usize = SYSTEM_AUDIO_FRAME_SAMPLES / SYSTEM_AUDIO_CHANNELS as usize;
const OUT_CH: usize = SYSTEM_AUDIO_CHANNELS as usize;

/// Log every N-th dropped frame when the consumer can't keep up.
const DROP_WARN_INTERVAL: u64 = 100;

/// Which mechanism is producing the system audio.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SystemAudioBackend {
    /// Windows process loopback excluding this process tree (no echo by design).
    WindowsProcessLoopback,
    /// Windows process loopback limited to the shared application's process tree.
    WindowsApplicationLoopback,
    /// Windows default-endpoint loopback + echo subtraction.
    WindowsEndpointLoopback,
    /// Linux PipeWire capture linked to other apps only (no echo by design).
    LinuxPipeWireApps,
    /// Linux `cpal` monitor device + echo subtraction.
    LinuxCpalMonitor,
    /// Linux `parec`/`pw-record` monitor subprocess + echo subtraction.
    LinuxMonitorProcess,
}

impl SystemAudioBackend {
    /// `true` when Discord 2 voices are removed by subtraction (best effort)
    /// instead of being excluded by the OS.
    pub fn uses_echo_subtraction(self) -> bool {
        !matches!(self, Self::WindowsProcessLoopback | Self::WindowsApplicationLoopback | Self::LinuxPipeWireApps)
    }
}

/// The window owner as resolved by the native capture worker. Keeping the
/// process handle alive prevents Windows from reusing its PID for a different app.
#[cfg(target_os = "windows")]
pub(crate) struct WindowAudioTarget {
    pid: u32,
    hwnd: isize,
    process: std::os::windows::io::OwnedHandle,
}

#[cfg(target_os = "windows")]
impl WindowAudioTarget {
    pub(crate) fn from_capture_target(target: Option<&scap::Target>) -> Result<Self> {
        use std::os::windows::io::FromRawHandle;
        use anyhow::{bail, Context};
        use windows::Win32::{
            System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE},
            UI::WindowsAndMessaging::GetWindowThreadProcessId,
        };

        let Some(scap::Target::Window(window)) = target else {
            bail!("Application audio requires a window");
        };
        let mut pid = 0;
        if unsafe { GetWindowThreadProcessId(window.raw_handle, Some(&mut pid)) } == 0 || pid == 0 {
            bail!("The selected window no longer has an owner");
        }
        let own_pid = std::process::id();
        if pid == own_pid
            || pid == loopback_exclusion_pid(std::env::var(HOST_PID_ENV).ok().as_deref(), own_pid)
        {
            bail!("Application audio cannot capture Discord 2 itself");
        }
        let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) }
            .context("Cannot open the selected window's process")?;
        let process = unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(handle.0) };
        let mut current_pid = 0;
        if unsafe { GetWindowThreadProcessId(window.raw_handle, Some(&mut current_pid)) } == 0
            || current_pid != pid
        {
            bail!("The selected window changed owners");
        }
        Ok(Self { pid, hwnd: window.raw_handle.0 as isize, process })
    }

    fn is_available(&self) -> bool {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::{
            Foundation::{HANDLE, HWND, WAIT_TIMEOUT},
            System::Threading::WaitForSingleObject,
            UI::WindowsAndMessaging::GetWindowThreadProcessId,
        };
        let mut pid = 0;
        let thread = unsafe { GetWindowThreadProcessId(HWND(self.hwnd as _), Some(&mut pid)) };
        thread != 0 && pid == self.pid
            && unsafe { WaitForSingleObject(HANDLE(self.process.as_raw_handle()), 0) } == WAIT_TIMEOUT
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

    #[cfg(target_os = "windows")]
    pub(crate) fn start_application(
        target: WindowAudioTarget,
        mixer: Arc<AudioMixer>,
        pcm_tx: mpsc::Sender<Vec<i16>>,
    ) -> Result<Self> {
        let running = Arc::new(AtomicBool::new(true));
        let (worker, backend) = windows_impl::start(mixer, pcm_tx, Arc::clone(&running), Some(target))?;
        Ok(Self { backend, running, worker: Some(worker) })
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

/// Environment variable with the PID of the Discord 2 desktop app that spawned the engine.
pub const HOST_PID_ENV: &str = "DISCORD2_HOST_PID";

/// Process whose whole tree is kept out of the Windows process loopback: the desktop app
/// (Electron main, so its renderers and this engine are excluded too) when it told us its PID,
/// otherwise this process.
#[cfg_attr(not(any(target_os = "windows", target_os = "linux")), allow(dead_code))]
fn loopback_exclusion_pid(host_pid: Option<&str>, own_pid: u32) -> u32 {
    host_pid
        .and_then(|v| v.trim().parse::<u32>().ok())
        .filter(|&pid| pid != 0)
        .unwrap_or(own_pid)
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
pub(crate) struct FrameAssembler {
    resampler: StreamingResampler,
    resampled: Vec<i16>,
    staged: Vec<i16>,
}

impl FrameAssembler {
    pub(crate) fn new(device_rate: u32, device_channels: u16) -> Self {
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

    pub(crate) fn push(&mut self, data: &[i16], mut emit: impl FnMut(Vec<i16>)) {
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
pub(crate) struct FrameProcessor {
    echo: Option<EchoCanceller>,
    pcm_tx: mpsc::Sender<Vec<i16>>,
    dropped: u64,
}

impl FrameProcessor {
    pub(crate) fn new(echo: Option<EchoCanceller>, pcm_tx: mpsc::Sender<Vec<i16>>) -> Self {
        Self {
            echo,
            pcm_tx,
            dropped: 0,
        }
    }

    /// Returns `false` once the receiver is gone (capture should stop).
    pub(crate) fn process(&mut self, mut frame: Vec<i16>) -> bool {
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
//
// Why voices used to leak on Linux: the reference was "the last N samples the
// mixer produced *at the moment a capture frame was processed*". The cpal
// output callback refills the mixer in bursts (pipewire-alsa default buffers
// are 10–100 ms), so that tail jumps by a whole callback period relative to
// the monitor stream. The locked delay was therefore wrong for most frames and
// the subtraction hit a misaligned reference (which can even *add* energy).
//
// Now both streams carry absolute sample positions: the mixer exposes a
// monotonic output counter ([`AudioMixer::output_since`]) and the capture
// counts its own frames. Correlation finds a constant `lag` between the two
// positions that does not depend on callback timing. On top of that alignment:
//
// 1. per-channel least-squares gain (system / stream volume, balance),
// 2. a short NLMS FIR around the lag (sub-sample offsets, resampler colour),
//    adapted only while Discord playback is active,
// 3. residual-echo suppression that attenuates only frames dominated by the
//    estimated echo, never frames where nobody in Discord is speaking.

/// Longest mixer → monitor delay searched: output buffering + PipeWire graph +
/// monitor latency (20–250 ms in practice) plus the output burst size.
const MAX_ECHO_DELAY_FRAMES: usize = SYSTEM_AUDIO_SAMPLE_RATE as usize * 2 / 5; // 400 ms
/// Correlation window used for each delay/gain estimate.
const ESTIMATE_WINDOW_FRAMES: usize = SYSTEM_AUDIO_SAMPLE_RATE as usize * 3 / 20; // 150 ms
/// Re-estimate the echo path every N frames once locked (250 ms).
const ESTIMATE_INTERVAL_FRAMES: usize = 25;
/// Re-estimate every N frames while still searching for a lock (50 ms).
const ACQUIRE_INTERVAL_FRAMES: usize = 5;
/// Decimation used for the coarse delay search.
const COARSE_DECIMATION: usize = 8;
/// Normalized correlation that locks immediately.
const LOCK_MIN_NCC: f64 = 0.3;
/// Weaker correlation (echo buried under loud game audio) that locks only
/// when the same lag is seen twice in a row or confirms the current lock.
const WEAK_LOCK_NCC: f64 = 0.12;
/// Lag difference (frames) treated as "the same" lag.
const LAG_TOLERANCE: i64 = 2;
/// Below this RMS (i16 units) the reference is treated as silence.
const MIN_REFERENCE_RMS: f64 = 64.0;
/// Upper bound for the estimated echo gain.
const MAX_ECHO_GAIN: f32 = 2.0;
/// Reference history kept by the canceller (48 kHz frames).
const REFERENCE_RING_FRAMES: usize = SYSTEM_AUDIO_SAMPLE_RATE as usize; // 1 s
/// NLMS taps per channel, centred on the estimated lag.
const NLMS_TAPS: usize = 16;
const NLMS_CENTER: usize = NLMS_TAPS / 2;
/// Maximum NLMS step size. Game/browser audio is permanent "double talk" for
/// this canceller, so the effective step is scaled by how much of the capture
/// is echo (near zero when the game dominates); the LS seed does the bulk.
const NLMS_STEP_MAX: f32 = 0.002;
/// NLMS regularization (power of `NLMS_TAPS` samples at the silence floor).
const NLMS_EPS: f32 = (NLMS_TAPS as f64 * MIN_REFERENCE_RMS * MIN_REFERENCE_RMS) as f32;
/// Residual suppressor over-subtraction factor.
const SUPPRESS_OVERSUBTRACTION: f32 = 1.0;
/// Estimated-echo share of the capture power above which the residual is
/// assumed to be echo only (used to learn the residual-echo level).
const ECHO_ONLY_FRACTION: f64 = 0.95;
/// Cap for the learned residual-echo ratio (-10 dB).
const MAX_RESIDUAL_RATIO: f32 = 0.1;
/// Strongest attenuation applied by the residual suppressor (≈ -30 dB).
const SUPPRESS_FLOOR: f32 = 0.03;
/// Initial residual-echo / echo power ratio (≈ -17 dB after linear cancellation).
const INITIAL_RESIDUAL_RATIO: f32 = 0.02;

/// Result of a delay search between captured and reference signals.
#[derive(Debug, Clone, Copy, PartialEq)]
struct DelayEstimate {
    /// Frames between the reference tail and the matching capture.
    delay: usize,
    /// Normalized cross-correlation at `delay` (confidence, `-1..=1`).
    ncc: f64,
    /// Least-squares scale of the reference inside the capture.
    gain: f32,
    /// Sub-sample part of the delay (`-0.5..=0.5`, parabolic peak fit):
    /// the true delay is `delay + frac`.
    frac: f64,
}

/// Locked mixer-output → captured-monitor path.
#[derive(Debug, Clone, Copy, PartialEq)]
struct EchoPath {
    /// `reference_position = capture_position + lag` (48 kHz frames).
    /// Independent of when the output/capture callbacks happen to run.
    lag: i64,
    /// Sub-sample delay on top of `lag` (true position `lag - frac`).
    frac: f64,
    /// Physical delay measured at lock time (diagnostics).
    delay: usize,
    /// Correlation at lock time.
    ncc: f64,
    /// Per-channel least-squares gain used to seed the NLMS filter.
    gain: [f32; OUT_CH],
}

impl EchoPath {
    /// Fractional reference position relative to the capture position.
    fn position(&self) -> f64 {
        self.lag as f64 - self.frac
    }
}

/// Sub-sample delays below this are treated as integer (keeps exact paths exact).
const MIN_FRACTIONAL_DELAY: f64 = 0.05;

/// Windowed-sinc fractional-delay kernel centred on `NLMS_CENTER`, reading the
/// reference `frac` samples further in the past (unity DC gain).
fn fractional_delay_kernel(frac: f64) -> [f32; NLMS_TAPS] {
    let mut h = [0.0f32; NLMS_TAPS];
    if frac.abs() < MIN_FRACTIONAL_DELAY {
        h[NLMS_CENTER] = 1.0;
        return h;
    }
    let mut sum = 0.0f64;
    let mut tmp = [0.0f64; NLMS_TAPS];
    for (k, t) in tmp.iter_mut().enumerate() {
        let x = (k as f64 - NLMS_CENTER as f64) + frac;
        let sinc = if x.abs() < 1e-9 {
            1.0
        } else {
            (std::f64::consts::PI * x).sin() / (std::f64::consts::PI * x)
        };
        // Hann window over the taps, centred on the (fractional) peak.
        let wpos = (x / (NLMS_TAPS as f64 / 2.0)).clamp(-1.0, 1.0);
        let window = 0.5 * (1.0 + (std::f64::consts::PI * wpos).cos());
        *t = sinc * window;
        sum += *t;
    }
    for (o, t) in h.iter_mut().zip(tmp) {
        *o = (t / sum) as f32;
    }
    h
}

/// Removes Discord 2 playback (from the mixer output) out of a monitor capture.
pub(crate) struct EchoCanceller {
    mixer: Arc<AudioMixer>,
    /// Mixer format → 48 kHz stereo, continuous across pulls.
    ref_resampler: StreamingResampler,
    /// Next absolute mixer frame (internal format) to pull.
    next_mixer_frame: Option<u64>,
    /// 48 kHz stereo playback reference, interleaved.
    reference: VecDeque<f32>,
    /// Absolute 48 kHz position of `reference.front()`.
    ref_start: u64,
    /// Pre-cancellation 48 kHz stereo capture history (estimation window).
    captured: VecDeque<f32>,
    /// Absolute position of the next capture frame.
    cap_pos: u64,
    path: Option<EchoPath>,
    /// Weak lag waiting for confirmation.
    candidate: Option<i64>,
    countdown: usize,
    filter: [[f32; NLMS_TAPS]; OUT_CH],
    /// Current residual-suppressor gain (1.0 = transparent).
    suppress_gain: f32,
    /// Running estimate of residual echo power / estimated echo power.
    residual_ratio: f32,
    /// Smoothed estimated-echo / residual power ratio (drives the NLMS step).
    echo_dominance: f32,
    // Scratch buffers (reused, no per-frame allocation in steady state).
    pulled: Vec<i16>,
    resampled: Vec<i16>,
    segment: Vec<f32>,
    echo: Vec<f32>,
}

impl EchoCanceller {
    fn new(mixer: Arc<AudioMixer>) -> Self {
        let ref_resampler = StreamingResampler::new(
            mixer.sample_rate(),
            mixer.channels(),
            SYSTEM_AUDIO_SAMPLE_RATE,
            SYSTEM_AUDIO_CHANNELS,
        );
        Self {
            mixer,
            ref_resampler,
            next_mixer_frame: None,
            reference: VecDeque::with_capacity((REFERENCE_RING_FRAMES + FRAME_FRAMES * 8) * OUT_CH),
            ref_start: 0,
            captured: VecDeque::with_capacity((ESTIMATE_WINDOW_FRAMES + FRAME_FRAMES) * OUT_CH),
            cap_pos: 0,
            path: None,
            candidate: None,
            countdown: ACQUIRE_INTERVAL_FRAMES,
            filter: [[0.0; NLMS_TAPS]; OUT_CH],
            suppress_gain: 1.0,
            residual_ratio: INITIAL_RESIDUAL_RATIO,
            echo_dominance: 1.0,
            pulled: Vec::new(),
            resampled: Vec::new(),
            segment: Vec::new(),
            echo: Vec::new(),
        }
    }

    /// Processes one 48 kHz stereo frame in place.
    fn process(&mut self, frame: &mut [i16]) {
        let frames = frame.len() / OUT_CH;
        if frames == 0 {
            return;
        }
        self.pull_reference();

        let cap_start = self.cap_pos;
        self.cap_pos += frames as u64;
        self.captured
            .extend(frame[..frames * OUT_CH].iter().map(|&s| s as f32));
        let window = ESTIMATE_WINDOW_FRAMES * OUT_CH;
        if self.captured.len() > window {
            let excess = self.captured.len() - window;
            self.captured.drain(..excess);
        }

        self.countdown = self.countdown.saturating_sub(1);
        if self.countdown == 0 && self.captured.len() == window {
            self.update_path();
            self.countdown = if self.path.is_some() {
                ESTIMATE_INTERVAL_FRAMES
            } else {
                ACQUIRE_INTERVAL_FRAMES
            };
        }

        let Some(path) = self.path else {
            self.suppress_gain = 1.0;
            return;
        };
        self.cancel(frame, frames, cap_start, path);
    }

    fn ref_end(&self) -> u64 {
        self.ref_start + (self.reference.len() / OUT_CH) as u64
    }

    /// Reference sample at absolute 48 kHz position `pos` (0 outside history).
    fn reference_at(&self, pos: i64, channel: usize) -> f32 {
        let idx = pos - self.ref_start as i64;
        if idx < 0 {
            return 0.0;
        }
        self.reference
            .get(idx as usize * OUT_CH + channel)
            .copied()
            .unwrap_or(0.0)
    }

    /// Appends everything the mixer produced since the last pull.
    fn pull_reference(&mut self) {
        let rate = self.mixer.sample_rate().max(1) as u64;
        let ch = self.mixer.channels().max(1) as usize;
        let from = self.next_mixer_frame.unwrap_or(0);
        // T10: reuses `pulled` instead of a new `Vec` every 10 ms.
        let mut samples = std::mem::take(&mut self.pulled);
        let start = self.mixer.output_since_into(from, &mut samples);

        if self.next_mixer_frame.is_some() && start > from {
            // History was lost (capture thread stalled > 1 s): keep positions
            // continuous by padding the gap with silence.
            let gap = ((start - from) * SYSTEM_AUDIO_SAMPLE_RATE as u64 / rate) as usize;
            if gap >= REFERENCE_RING_FRAMES {
                self.ref_start = self.ref_end() + gap as u64;
                self.reference.clear();
            } else {
                self.reference.extend(std::iter::repeat(0.0).take(gap * OUT_CH));
            }
        }
        self.next_mixer_frame = Some(start + (samples.len() / ch) as u64);

        self.resampled.clear();
        self.ref_resampler.process(&samples, &mut self.resampled);
        self.pulled = samples;
        self.reference
            .extend(self.resampled.iter().map(|&s| s as f32));

        let cap = REFERENCE_RING_FRAMES * OUT_CH;
        if self.reference.len() > cap {
            let excess = (self.reference.len() - cap) / OUT_CH * OUT_CH;
            self.reference.drain(..excess);
            self.ref_start += (excess / OUT_CH) as u64;
        }
    }

    /// Cancels the locked echo out of `frame` (absolute position `cap_start`).
    fn cancel(&mut self, frame: &mut [i16], frames: usize, cap_start: u64, path: EchoPath) {
        // Reference covering every NLMS tap of every sample in this frame.
        let first = cap_start as i64 + path.lag - NLMS_CENTER as i64;
        let seg_frames = frames + NLMS_TAPS - 1;
        let mut segment = std::mem::take(&mut self.segment);
        segment.clear();
        for i in 0..seg_frames {
            for c in 0..OUT_CH {
                segment.push(self.reference_at(first + i as i64, c));
            }
        }
        let silent = segment.iter().all(|&v| v == 0.0);
        let centre = &segment[NLMS_CENTER * OUT_CH..(NLMS_CENTER + frames) * OUT_CH];
        let ref_power =
            centre.iter().map(|&v| (v as f64).powi(2)).sum::<f64>() / (frames * OUT_CH) as f64;
        let adapt = ref_power >= MIN_REFERENCE_RMS * MIN_REFERENCE_RMS;
        let mu = NLMS_STEP_MAX * self.echo_dominance / (1.0 + self.echo_dominance);

        // --- Linear cancellation (NLMS) -------------------------------------
        self.echo.clear();
        self.echo.resize(frames * OUT_CH, 0.0);
        let (mut p_cap, mut p_echo, mut p_res) = (0.0f64, 0.0f64, 0.0f64);
        for c in 0..OUT_CH {
            let w = &mut self.filter[c];
            for n in 0..frames {
                let cap = frame[n * OUT_CH + c] as f32;
                p_cap += (cap as f64).powi(2);
                if silent {
                    continue;
                }
                let (mut y, mut norm) = (0.0f32, 0.0f32);
                for (k, wk) in w.iter().enumerate() {
                    let x = segment[(n + k) * OUT_CH + c];
                    y += wk * x;
                    norm += x * x;
                }
                let e = cap - y;
                if adapt {
                    let step = mu * e / (norm + NLMS_EPS);
                    for (k, wk) in w.iter_mut().enumerate() {
                        *wk += step * segment[(n + k) * OUT_CH + c];
                    }
                }
                self.echo[n * OUT_CH + c] = y;
                p_echo += (y as f64).powi(2);
                p_res += (e as f64).powi(2);
            }
        }
        self.segment = segment;

        let floor = MIN_REFERENCE_RMS * MIN_REFERENCE_RMS * (frames * OUT_CH) as f64;
        if !silent && p_res > 4.0 * p_cap + floor {
            // The filter went astray (e.g. path changed abruptly): reseed it
            // and leave this frame untouched rather than adding echo.
            warn!("System audio echo filter diverged; reseeding");
            self.seed_filter(&path);
            self.echo.iter_mut().for_each(|v| *v = 0.0);
            p_echo = 0.0;
            p_res = p_cap;
        }

        if adapt {
            let r = (p_echo / p_res.max(1.0)).min(100.0) as f32;
            self.echo_dominance = 0.8 * self.echo_dominance + 0.2 * r;
        }

        // --- Residual echo suppression --------------------------------------
        let target = if silent || p_echo < floor * 0.0625 {
            1.0
        } else {
            if adapt && p_echo > ECHO_ONLY_FRACTION * p_cap {
                // Capture is essentially only Discord playback (≥ 13 dB above
                // anything else): what is left after cancellation is residual
                // echo, not game audio. Learn its level.
                let measured = (p_res / p_echo.max(1.0)) as f32;
                self.residual_ratio = 0.9 * self.residual_ratio
                    + 0.1 * measured.clamp(0.001, MAX_RESIDUAL_RATIO);
            }
            let expected_residual = self.residual_ratio as f64 * p_echo;
            let s = SUPPRESS_OVERSUBTRACTION as f64 * expected_residual / p_res.max(1.0);
            (1.1 - s).clamp(SUPPRESS_FLOOR as f64, 1.0) as f32
        };
        let prev = self.suppress_gain;
        let next = if target < prev {
            0.4 * prev + 0.6 * target
        } else {
            0.6 * prev + 0.4 * target
        };
        let next = if next > 0.999 { 1.0 } else { next };
        self.suppress_gain = next;

        if silent && prev == 1.0 && next == 1.0 {
            return; // Nobody in Discord is audible: bit-exact passthrough.
        }
        for n in 0..frames {
            let g = prev + (next - prev) * (n + 1) as f32 / frames as f32;
            for c in 0..OUT_CH {
                let i = n * OUT_CH + c;
                let v = (frame[i] as f32 - self.echo[i]) * g;
                frame[i] = v.round().clamp(i16::MIN as f32, i16::MAX as f32) as i16;
            }
        }
    }

    fn seed_filter(&mut self, path: &EchoPath) {
        let kernel = fractional_delay_kernel(path.frac);
        for (w, g) in self.filter.iter_mut().zip(path.gain) {
            for (wk, hk) in w.iter_mut().zip(kernel) {
                *wk = g * hk;
            }
        }
        self.echo_dominance = 1.0;
    }

    /// Shifts the NLMS taps when the lag moves by a frame or two, so a small
    /// re-estimate doesn't throw away the converged filter.
    fn shift_filter(&mut self, delta: i64) {
        for w in self.filter.iter_mut() {
            let old = *w;
            for (k, wk) in w.iter_mut().enumerate() {
                let src = k as i64 + delta;
                *wk = if (0..NLMS_TAPS as i64).contains(&src) {
                    old[src as usize]
                } else {
                    0.0
                };
            }
        }
    }

    fn update_path(&mut self) {
        let w = ESTIMATE_WINDOW_FRAMES;
        let ref_frames = self.reference.len() / OUT_CH;
        if ref_frames < w || self.captured.len() < w * OUT_CH {
            return;
        }
        let tail = (w + MAX_ECHO_DELAY_FRAMES).min(ref_frames);
        let offset = (ref_frames - tail) * OUT_CH;
        let reference_mono: Vec<f32> = (0..tail)
            .map(|i| {
                let base = offset + i * OUT_CH;
                (0..OUT_CH).map(|c| self.reference[base + c]).sum::<f32>() / OUT_CH as f32
            })
            .collect();
        let captured: Vec<f32> = self.captured.iter().copied().collect();
        let captured_mono: Vec<f32> = captured
            .chunks_exact(OUT_CH)
            .map(|f| f.iter().sum::<f32>() / OUT_CH as f32)
            .collect();

        let Some(found) = estimate_echo_path(&captured_mono, &reference_mono, MAX_ECHO_DELAY_FRAMES)
        else {
            return; // Reference silent: keep the previous lock.
        };
        let lag = self.ref_end() as i64 - found.delay as i64 - self.cap_pos as i64;
        let near_current = self
            .path
            .is_some_and(|p| (p.lag - lag).abs() <= LAG_TOLERANCE);
        let confirmed = self
            .candidate
            .is_some_and(|c| (c - lag).abs() <= LAG_TOLERANCE);
        let weak_ok = found.ncc >= WEAK_LOCK_NCC && (near_current || confirmed);
        if found.ncc < LOCK_MIN_NCC && !weak_ok {
            self.candidate = (found.ncc >= WEAK_LOCK_NCC).then_some(lag);
            return;
        }
        self.candidate = None;

        let frac = if found.frac.abs() < MIN_FRACTIONAL_DELAY {
            0.0
        } else {
            found.frac
        };
        let kernel = fractional_delay_kernel(frac);
        let gain = self.channel_gains(&captured, lag, &kernel, found.gain);
        let next = EchoPath {
            lag,
            frac,
            delay: found.delay,
            ncc: found.ncc,
            gain,
        };
        match self.path {
            // Same (sub-sample) position: the NLMS filter keeps tracking fine
            // changes; only re-index the taps if the integer lag flipped.
            Some(prev) if (prev.position() - next.position()).abs() < 0.3 => {
                if prev.lag != lag {
                    self.shift_filter(lag - prev.lag);
                }
                // Keep the converged filter's reference point.
                self.path = Some(EchoPath {
                    lag,
                    frac: lag as f64 - prev.position(),
                    ..next
                });
            }
            _ => {
                debug!(
                    delay = found.delay,
                    frac,
                    lag,
                    ncc = found.ncc,
                    gain_l = gain[0],
                    gain_r = gain[OUT_CH - 1],
                    "System audio echo path locked"
                );
                self.seed_filter(&next);
                self.path = Some(next);
            }
        }
    }

    /// Per-channel least-squares gain of the reference (at `lag`, through the
    /// fractional-delay `kernel`) inside the estimation window; falls back to
    /// the mono gain for silent channels.
    fn channel_gains(
        &self,
        captured: &[f32],
        lag: i64,
        kernel: &[f32; NLMS_TAPS],
        fallback: f32,
    ) -> [f32; OUT_CH] {
        let frames = captured.len() / OUT_CH;
        let first = self.cap_pos as i64 - frames as i64 + lag - NLMS_CENTER as i64;
        let mut gains = [fallback; OUT_CH];
        for (c, g) in gains.iter_mut().enumerate() {
            let (mut num, mut den) = (0.0f64, 0.0f64);
            for i in 0..frames {
                let r: f64 = kernel
                    .iter()
                    .enumerate()
                    .filter(|(_, &h)| h != 0.0)
                    .map(|(k, &h)| h as f64 * self.reference_at(first + (i + k) as i64, c) as f64)
                    .sum();
                num += captured[i * OUT_CH + c] as f64 * r;
                den += r * r;
            }
            if den >= MIN_REFERENCE_RMS * MIN_REFERENCE_RMS * frames as f64 {
                *g = (num / den).clamp(0.0, MAX_ECHO_GAIN as f64) as f32;
            }
        }
        gains
    }
}

/// Finds the delay `d` (in frames, `0..=max_lag`) for which
/// `reference[len - d - w .. len - d]` best matches `captured` (length `w`).
/// `reference` must be tail-aligned with `captured` (same "now").
///
/// Returns `None` when inputs are too short or the reference is silent.
fn estimate_echo_path(
    captured: &[f32],
    reference: &[f32],
    max_lag: usize,
) -> Option<DelayEstimate> {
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

    // Refine at full resolution around the coarse estimate (±2 groups, so a
    // peak straddling group boundaries is still found).
    let center = coarse * COARSE_DECIMATION;
    let lo = center.saturating_sub(2 * COARSE_DECIMATION);
    let hi = (center + 2 * COARSE_DECIMATION).min(max_lag);
    let cap_energy: f64 = captured.iter().map(|&v| (v as f64).powi(2)).sum();
    let mut refined: Option<DelayEstimate> = None;
    let mut curve = vec![f64::NAN; hi - lo + 1];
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
        curve[delay - lo] = ncc;
        if refined.map(|p| ncc > p.ncc).unwrap_or(true) {
            let gain = (corr / ref_energy).clamp(0.0, MAX_ECHO_GAIN as f64) as f32;
            refined = Some(DelayEstimate {
                delay,
                ncc,
                gain,
                frac: 0.0,
            });
        }
    }
    // Sub-sample peak: parabola through the neighbours of the best delay.
    if let Some(best) = refined.as_mut() {
        let i = best.delay - lo;
        if i > 0 && i + 1 < curve.len() {
            let (a, b, c) = (curve[i - 1], curve[i], curve[i + 1]);
            let denom = a - 2.0 * b + c;
            if a.is_finite() && c.is_finite() && denom < 0.0 {
                best.frac = (0.5 * (a - c) / denom).clamp(-0.5, 0.5);
            }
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
pub(crate) enum PcmEncoding {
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
pub(crate) fn decode_pcm_le(bytes: &[u8], encoding: PcmEncoding, out: &mut Vec<i16>) {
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
    let mut errors = Vec::new();
    if linux_mode_allows_per_app() {
        let host_pid = loopback_exclusion_pid(std::env::var(HOST_PID_ENV).ok().as_deref(), std::process::id());
        match crate::system_audio_pipewire::start(&pcm_tx, &running, Some(host_pid)) {
            Ok(worker) => {
                return Ok(SystemAudioCapture {
                    backend: SystemAudioBackend::LinuxPipeWireApps,
                    running,
                    worker: Some(worker),
                    child: None,
                })
            }
            Err(err) => {
                tracing::warn!(
                    error = %format!("{err:#}"),
                    "Per-app PipeWire capture unavailable; falling back to the sink monitor + echo filter"
                );
                errors.push(format!("pipewire: {err:#}"));
                // The failed attempt may have flipped `running` on a startup timeout.
                running.store(true, Ordering::Relaxed);
            }
        }
    }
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

    errors.push(format!("cpal: {cpal_err:#}"));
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

/// `DISCORD2_SYSTEM_AUDIO=monitor` skips the per-app capture (diagnosis / workaround).
#[cfg(target_os = "linux")]
pub const SYSTEM_AUDIO_MODE_ENV: &str = "DISCORD2_SYSTEM_AUDIO";

#[cfg(target_os = "linux")]
fn linux_mode_allows_per_app() -> bool {
    !std::env::var(SYSTEM_AUDIO_MODE_ENV).is_ok_and(|v| v.trim().eq_ignore_ascii_case("monitor"))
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
                let (report_tx, report_rx) = sync_channel::<crate::audio_stats::IoReport>(4);
                let stream = match open_monitor_stream(frame_tx, report_tx) {
                    Ok(stream) => stream,
                    Err(err) => {
                        let _ = ready_tx.send(Err(err));
                        return;
                    }
                };
                let _ = ready_tx.send(Ok(()));

                let mut processor = FrameProcessor::new(Some(EchoCanceller::new(mixer)), pcm_tx);
                while running_t.load(Ordering::Relaxed) {
                    crate::audio_stats::drain_reports(&report_rx, |_| None);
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

    fn open_monitor_stream(
        frame_tx: SyncSender<Vec<i16>>,
        report_tx: SyncSender<crate::audio_stats::IoReport>,
    ) -> Result<cpal::Stream> {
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
        let stats = crate::audio_stats::IoStats::new(
            "system-audio-monitor",
            config.sample_rate.0,
            config.channels,
            Some(report_tx),
        );

        let stream = match format {
            SampleFormat::I16 => build::<i16>(&device, &config, assembler, frame_tx, stats),
            SampleFormat::U16 => build::<u16>(&device, &config, assembler, frame_tx, stats),
            SampleFormat::I32 => build::<i32>(&device, &config, assembler, frame_tx, stats),
            SampleFormat::F32 => build::<f32>(&device, &config, assembler, frame_tx, stats),
            SampleFormat::F64 => build::<f64>(&device, &config, assembler, frame_tx, stats),
            SampleFormat::U8 => build::<u8>(&device, &config, assembler, frame_tx, stats),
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
        mut stats: crate::audio_stats::IoStats,
    ) -> Result<cpal::Stream, cpal::BuildStreamError>
    where
        T: SizedSample,
        i16: FromSample<T>,
    {
        let mut converted: Vec<i16> = Vec::new();
        device.build_input_stream(
            config,
            move |data: &[T], _: &cpal::InputCallbackInfo| {
                crate::gpu::register_audio_thread();
                stats.on_callback(data.len());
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
                let (report_tx, report_rx) = sync_channel::<crate::audio_stats::IoReport>(4);
                let mut stats = crate::audio_stats::IoStats::new(
                    program,
                    SYSTEM_AUDIO_SAMPLE_RATE,
                    SYSTEM_AUDIO_CHANNELS,
                    Some(report_tx),
                );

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
                    stats.on_callback(samples.len());
                    crate::audio_stats::drain_reports(&report_rx, |_| None);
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
    let (worker, backend) = windows_impl::start(mixer, pcm_tx, Arc::clone(&running), None)?;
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
        PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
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
        SystemAudioBackend, WindowAudioTarget, SYSTEM_AUDIO_CHANNELS, SYSTEM_AUDIO_SAMPLE_RATE,
    };
    use crate::mixer::AudioMixer;

    /// 100-ns units: 200 ms shared-mode buffer.
    const BUFFER_DURATION_HNS: i64 = 2_000_000;
    const ACTIVATION_TIMEOUT: Duration = Duration::from_secs(5);
    /// Endpoint loopback without an event (old Windows): 20 ms polls (T11: was 10 ms,
    /// 100 wake-ups/s) are far inside the 200 ms buffer and under `SILENCE_GAP`.
    const POLL_INTERVAL: Duration = Duration::from_millis(20);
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
        target: Option<WindowAudioTarget>,
    ) -> Result<(JoinHandle<()>, SystemAudioBackend)> {
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<SystemAudioBackend>>();
        let worker = thread::Builder::new()
            .name("native-sysaudio-wasapi".to_string())
            .spawn(move || {
                // Real-time priority even while the process class is lowered for sharing.
                crate::gpu::register_audio_thread();
                run(mixer, pcm_tx, running, target, ready_tx)
            })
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
        target: Option<WindowAudioTarget>,
        ready_tx: std::sync::mpsc::Sender<Result<SystemAudioBackend>>,
    ) {
        if let Err(err) = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.ok() {
            let _ = ready_tx.send(Err(anyhow!("CoInitializeEx failed: {err}")));
            return;
        }
        let _com = ComGuard;

        let session = match &target {
            Some(target) => {
                // A failed application request must never enter the system or endpoint fallback.
                check_application_alive(target).and_then(|()| open_process_loopback(target.pid, true))
            }
            None => open_system_loopback(),
        };
        let session = match session.and_then(|s| {
            unsafe { s.client.Start() }.context("IAudioClient::Start failed")?;
            Ok(s)
        }) {
            Ok(session) => session,
            Err(err) => {
                let _ = ready_tx.send(Err(err));
                return;
            }
        };
        info!(
            backend = ?session.backend,
            rate = session.rate,
            channels = session.channels,
            "Capturing screen-share audio via WASAPI"
        );
        let _ = ready_tx.send(Ok(session.backend));

        let echo = session.backend.uses_echo_subtraction().then(|| EchoCanceller::new(mixer));
        let mut processor = FrameProcessor::new(echo, pcm_tx);
        let mut assembler = FrameAssembler::new(session.rate, session.channels);
        if let Err(err) = capture_loop(&session, &running, target.as_ref(), &mut assembler, &mut processor) {
            error!(error = %format!("{err:#}"), "Screen-share audio capture stopped");
        }
        unsafe { let _ = session.client.Stop(); }
    }

    fn check_application_alive(target: &WindowAudioTarget) -> Result<()> {
        if !target.is_available() {
            bail!("The selected application or window is no longer available");
        }
        Ok(())
    }

    fn open_system_loopback() -> Result<LoopbackSession> {
        let own_pid = unsafe { GetCurrentProcessId() };
        let exclude_pid =
            super::loopback_exclusion_pid(std::env::var(super::HOST_PID_ENV).ok().as_deref(), own_pid);
        let process_loopback = open_process_loopback(exclude_pid, false).or_else(|err| {
            if exclude_pid == own_pid {
                return Err(err);
            }
            warn!(
                error = %format!("{err:#}"),
                exclude_pid,
                "Process loopback excluding the desktop app failed; excluding only the engine"
            );
            open_process_loopback(own_pid, false)
        });
        if process_loopback.is_ok() {
            info!(exclude_pid, own_pid, "System audio: process loopback excluding the Discord 2 process tree");
        }
        match process_loopback {
            Ok(session) => Ok(session),
            Err(err) => {
                warn!(
                    error = %format!("{err:#}"),
                    "Process loopback unavailable (needs Windows 10 20348+); \
                     falling back to endpoint loopback with echo subtraction"
                );
                open_endpoint_loopback()
            }
        }
    }

    fn capture_loop(
        session: &LoopbackSession,
        running: &AtomicBool,
        target: Option<&WindowAudioTarget>,
        assembler: &mut FrameAssembler,
        processor: &mut FrameProcessor,
    ) -> Result<()> {
        let frame_bytes = session.channels as usize * session.encoding.bytes_per_sample();
        let mut samples: Vec<i16> = Vec::new();
        let mut last_audio = Instant::now();
        let mut last_target_check = Instant::now();
        let mut alive = true;

        while running.load(Ordering::Relaxed) && alive {
            if let Some(target) = target.filter(|_| last_target_check.elapsed() >= Duration::from_millis(250)) {
                check_application_alive(target)?;
                last_target_check = Instant::now();
            }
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

    fn open_process_loopback(pid: u32, include_tree: bool) -> Result<LoopbackSession> {
        let (mode, backend) = if include_tree {
            (PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE, SystemAudioBackend::WindowsApplicationLoopback)
        } else {
            (PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE, SystemAudioBackend::WindowsProcessLoopback)
        };
        let mut params = AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
                ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                    TargetProcessId: pid,
                    ProcessLoopbackMode: mode,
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
            backend,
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
    #[test]
    fn loopback_excludes_the_desktop_app_tree_when_known() {
        use super::loopback_exclusion_pid;
        assert_eq!(loopback_exclusion_pid(Some("4321"), 99), 4321);
        assert_eq!(loopback_exclusion_pid(Some(" 4321\n"), 99), 4321);
        assert_eq!(loopback_exclusion_pid(None, 99), 99);
        assert_eq!(loopback_exclusion_pid(Some("0"), 99), 99);
        assert_eq!(loopback_exclusion_pid(Some("abc"), 99), 99);
    }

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

    /// Speech-like reference: low-passed noise with a ~4 Hz syllable envelope,
    /// identical on both channels (interleaved 48 kHz stereo).
    fn speech_like(frames: usize, seed: u32, amplitude: f32) -> Vec<i16> {
        let raw = noise(frames, seed, 10_000.0);
        let mut lp = 0.0f32;
        let mut out = Vec::with_capacity(frames * OUT_CH);
        for (i, &x) in raw.iter().enumerate() {
            lp = 0.75 * lp + 0.25 * (x as f32 / 10_000.0);
            let env = 0.6 + 0.4 * (2.0 * std::f32::consts::PI * 4.0 * i as f32 / 48_000.0).sin();
            let v = (lp * 2.5 * env * amplitude).clamp(-32_000.0, 32_000.0) as i16;
            out.extend([v, v]);
        }
        out
    }

    fn ms(v: usize) -> usize {
        v * 48
    }

    #[derive(Clone, Copy)]
    struct Scenario {
        mixer_rate: u32,
        mixer_channels: u16,
        /// Device playback → captured monitor frame latency (48 kHz frames).
        monitor_delay: usize,
        /// Optional `(capture frame, new monitor delay)` latency jump (xrun).
        delay_change: Option<(usize, usize)>,
        /// Output callback size: the mixer is rendered in bursts of this many frames.
        output_period: usize,
        /// How far ahead of playback the output callback renders.
        output_lead: usize,
        /// Per-channel monitor level (system/stream volume, balance).
        gain: [f32; 2],
        /// Half-sample monitor offset (resampler phase): `0.5·x[n] + 0.5·x[n-1]`.
        half_sample: bool,
        voice_amp: f32,
        game_amp: f32,
        frames: usize,
        /// First capture frame included in the metrics (after convergence).
        eval_from: usize,
    }

    impl Default for Scenario {
        fn default() -> Self {
            Self {
                mixer_rate: 48_000,
                mixer_channels: 2,
                monitor_delay: ms(120),
                delay_change: None,
                output_period: 1024,
                output_lead: ms(20),
                gain: [0.5, 0.42],
                half_sample: false,
                voice_amp: 8000.0,
                game_amp: 2500.0,
                frames: 400,
                eval_from: 150,
            }
        }
    }

    struct Outcome {
        path: Option<EchoPath>,
        /// RMS of the Discord echo present in the evaluated echo-active frames.
        echo_rms: f64,
        /// RMS of `output - game` in those frames (residual echo + game damage).
        leak_rms: f64,
        game_rms: f64,
        /// RMS of `output - game` in frames without any echo (should be ~0).
        quiet_err_rms: f64,
        quiet_frames: usize,
    }

    /// Talk spurts: 450 ms speaking, 250 ms silent (by playback position).
    fn voice_active(played_frame: usize) -> bool {
        (played_frame / 480) % 70 < 45
    }

    fn simulate(sc: Scenario) -> Outcome {
        let mixer = AudioMixer::new(sc.mixer_rate, sc.mixer_channels);
        let mut canceller = EchoCanceller::new(Arc::clone(&mixer));

        let horizon = sc.frames * FRAME_FRAMES + sc.output_lead + sc.output_period * 2;
        let voice = speech_like(horizon, 11, sc.voice_amp);
        let game = noise(sc.frames * SYSTEM_AUDIO_FRAME_SAMPLES, 23, sc.game_amp);

        let mut played: Vec<i16> = Vec::new(); // device output, 48 kHz stereo
        let mut out_buf = vec![0i16; sc.output_period * OUT_CH];
        let mut echo_zero = Vec::with_capacity(sc.frames);
        let mut outputs: Vec<(Vec<i16>, Vec<f32>)> = Vec::with_capacity(sc.frames);
        let (mut echo_e, mut leak_e, mut game_e, mut n_active) = (0.0f64, 0.0f64, 0.0f64, 0usize);
        let (mut quiet_e, mut n_quiet) = (0.0f64, 0usize);

        for k in 0..sc.frames {
            let now = (k + 1) * FRAME_FRAMES;
            // Bursty output callback renders ahead of playback.
            while played.len() / OUT_CH < now + sc.output_lead {
                let p0 = played.len() / OUT_CH;
                let chunk: Vec<i16> = (p0..p0 + sc.output_period)
                    .flat_map(|i| {
                        if voice_active(i) {
                            [voice[i * 2], voice[i * 2 + 1]]
                        } else {
                            [0, 0]
                        }
                    })
                    .collect();
                mixer.push_remote_samples("alice", &chunk, 48_000, 2);
                mixer.mix_into(&mut out_buf, 48_000, 2);
                played.extend_from_slice(&out_buf);
            }

            let delay = match sc.delay_change {
                Some((at, d)) if k >= at => d,
                _ => sc.monitor_delay,
            };
            let mut frame = Vec::with_capacity(SYSTEM_AUDIO_FRAME_SAMPLES);
            let mut echo = Vec::with_capacity(SYSTEM_AUDIO_FRAME_SAMPLES);
            for c_abs in k * FRAME_FRAMES..(k + 1) * FRAME_FRAMES {
                let i = c_abs as isize - delay as isize;
                for ch in 0..OUT_CH {
                    let at = |j: isize| {
                        if j >= 0 {
                            played[j as usize * OUT_CH + ch] as f32
                        } else {
                            0.0
                        }
                    };
                    let x = if sc.half_sample {
                        0.5 * (at(i) + at(i - 1))
                    } else {
                        at(i)
                    };
                    let e = x * sc.gain[ch];
                    let g = game[c_abs * OUT_CH + ch] as f32;
                    echo.push(e);
                    frame.push((e + g).round().clamp(-32768.0, 32767.0) as i16);
                }
            }
            echo_zero.push(echo.iter().all(|&e| e == 0.0));
            canceller.process(&mut frame);
            outputs.push((frame, echo));
        }

        for (k, (frame, echo)) in outputs.iter().enumerate().skip(sc.eval_from) {
            let g = &game[k * SYSTEM_AUDIO_FRAME_SAMPLES..(k + 1) * SYSTEM_AUDIO_FRAME_SAMPLES];
            let frame_echo_rms =
                (echo.iter().map(|&e| (e as f64).powi(2)).sum::<f64>() / echo.len() as f64).sqrt();
            // Quiet: no echo in this frame, the next one (NLMS look-ahead taps)
            // or the previous 150 ms (suppressor release).
            let quiet_span = k.saturating_sub(15)..(k + 2).min(echo_zero.len());
            if frame_echo_rms > 200.0 {
                n_active += 1;
                for ((&o, &gs), &e) in frame.iter().zip(g).zip(echo) {
                    leak_e += (o as f64 - gs as f64).powi(2);
                    game_e += (gs as f64).powi(2);
                    echo_e += (e as f64).powi(2);
                }
            } else if echo_zero[quiet_span].iter().all(|&z| z) {
                n_quiet += 1;
                for (&o, &gs) in frame.iter().zip(g) {
                    quiet_e += (o as f64 - gs as f64).powi(2);
                }
            }
        }
        let norm = |e: f64, n: usize| (e / (n * SYSTEM_AUDIO_FRAME_SAMPLES).max(1) as f64).sqrt();
        assert!(n_active > 50, "scenario must contain echo ({n_active} frames)");
        Outcome {
            path: canceller.path,
            echo_rms: norm(echo_e, n_active),
            leak_rms: norm(leak_e, n_active),
            game_rms: norm(game_e, n_active),
            quiet_err_rms: norm(quiet_e, n_quiet),
            quiet_frames: n_quiet,
        }
    }

    fn assert_no_leak(sc: Scenario, max_leak_ratio: f64) -> Outcome {
        let o = simulate(sc);
        let path = o.path.expect("echo path should lock");
        let delay = sc.delay_change.map_or(sc.monitor_delay, |(_, d)| d);
        // Mixer and capture positions both start at 0, so the lag is exactly
        // the monitor latency, whatever the output burst timing was.
        if sc.mixer_rate == 48_000 {
            assert!(
                (path.lag + delay as i64).abs() <= 1,
                "lag {} (expected {})",
                path.lag,
                -(delay as i64)
            );
        }
        assert!(
            o.leak_rms < o.echo_rms * max_leak_ratio,
            "leak {:.1} vs echo {:.1} (ratio {:.4}, max {max_leak_ratio})",
            o.leak_rms,
            o.echo_rms,
            o.leak_rms / o.echo_rms
        );
        println!(
            "delay {delay}: echo {:.1} leak {:.1} ({:.1} dB) quiet err {:.3}",
            o.echo_rms,
            o.leak_rms,
            20.0 * (o.leak_rms.max(1e-9) / o.echo_rms).log10(),
            o.quiet_err_rms
        );
        assert!(o.quiet_frames > 20, "{} quiet frames", o.quiet_frames);
        // Game/browser audio passes untouched when nobody in Discord speaks.
        assert!(o.quiet_err_rms < 1.0, "quiet err {:.2}", o.quiet_err_rms);
        o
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
    fn estimate_echo_path_covers_250ms_pipewire_latency() {
        let w = ESTIMATE_WINDOW_FRAMES;
        let delay = ms(250) + 37;
        let reference: Vec<f32> = speech_like(w + MAX_ECHO_DELAY_FRAMES, 5, 8000.0)
            .chunks_exact(2)
            .map(|f| f[0] as f32)
            .collect();
        let end = reference.len() - delay;
        let captured: Vec<f32> = reference[end - w..end].iter().map(|&r| r * 0.3).collect();
        let path = estimate_echo_path(&captured, &reference, MAX_ECHO_DELAY_FRAMES).expect("path");
        assert_eq!(path.delay, delay);
        assert!((path.gain - 0.3).abs() < 0.01, "gain {}", path.gain);
    }

    #[test]
    fn estimate_echo_path_ignores_silent_reference() {
        let reference = vec![0.0f32; 5000];
        let captured: Vec<f32> = noise(1000, 3, 5000.0).into_iter().map(f32::from).collect();
        assert!(estimate_echo_path(&captured, &reference, 2000).is_none());
        assert!(estimate_echo_path(&[], &reference, 2000).is_none());
    }

    #[test]
    fn echo_canceller_removes_voices_at_realistic_pipewire_delays() {
        for delay_ms in [80, 130, 180] {
            let o = assert_no_leak(
                Scenario {
                    monitor_delay: ms(delay_ms),
                    ..Default::default()
                },
                0.05, // ≥ 26 dB echo reduction, game included
            );
            assert!(o.game_rms > 1000.0);
        }
    }

    #[test]
    fn echo_canceller_handles_250ms_delay_with_large_output_bursts() {
        assert_no_leak(
            Scenario {
                monitor_delay: ms(250),
                output_period: 4096, // ~85 ms callbacks
                output_lead: ms(40),
                frames: 500,
                eval_from: 200,
                ..Default::default()
            },
            0.05,
        );
    }

    #[test]
    fn echo_canceller_locks_when_echo_is_buried_under_loud_game_audio() {
        // Echo ~17 dB below the game: weak correlation, confirmed lock.
        assert_no_leak(
            Scenario {
                monitor_delay: ms(150),
                gain: [0.25, 0.22],
                game_amp: 8000.0,
                frames: 500,
                eval_from: 250,
                ..Default::default()
            },
            0.15,
        );
    }

    #[test]
    fn echo_canceller_silences_voice_only_monitor() {
        // Only Discord voices on the sink (no game audio): nothing may leak.
        let o = assert_no_leak(
            Scenario {
                monitor_delay: ms(100),
                game_amp: 0.0,
                ..Default::default()
            },
            0.03, // ≥ 30 dB
        );
        assert_eq!(o.game_rms, 0.0);
    }

    #[test]
    fn echo_canceller_relocks_after_latency_jump() {
        assert_no_leak(
            Scenario {
                monitor_delay: ms(90),
                delay_change: Some((200, ms(140))),
                frames: 600,
                eval_from: 330,
                ..Default::default()
            },
            0.05,
        );
    }

    #[test]
    fn echo_canceller_nlms_handles_fractional_delay() {
        // A half-sample offset (PipeWire resampler phase) leaves ~-9 dB with a
        // scalar gain alone; the NLMS taps must absorb it.
        assert_no_leak(
            Scenario {
                monitor_delay: ms(110),
                half_sample: true,
                game_amp: 1500.0,
                frames: 500,
                eval_from: 250,
                ..Default::default()
            },
            0.06,
        );
    }

    #[test]
    fn echo_canceller_handles_mixer_format_conversion() {
        // Mixer running at 48 kHz mono: reference is up-mixed to stereo.
        assert_no_leak(
            Scenario {
                mixer_channels: 1,
                gain: [0.5, 0.5],
                ..Default::default()
            },
            0.05,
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
