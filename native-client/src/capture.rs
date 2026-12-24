//! Cross-platform OS screen and window capture abstraction.
//!
//! - **Windows**: Windows Graphics Capture through `windows-capture`, pacing
//!   and optional D3D11 video conversion/scaling before staging readback.
//!   `scap` lists sources.
//! - **macOS**: `scap` (ScreenCaptureKit).
//! - **Linux**: own panic-free xdg-desktop-portal ScreenCast + PipeWire
//!   implementation in [`linux`] (Wayland & X11). `scap` is not used on Linux
//!   because it panics on portal/PipeWire failures and takes the whole
//!   process (including voice) down with it.
//!
//! Captured packed-RGB frames are scaled and converted **directly** to I420
//! (BT.601, limited range) on the capture thread in a single pass, so no
//! intermediate RGBA buffer is ever allocated. The resulting
//! [`CapturedI420Frame`] can be copied straight into a LiveKit `I420Buffer`
//! for `NativeVideoSource`, where `libwebrtc` handles (hardware-accelerated
//! when available) H.264 encoding. Windows can also deliver DXGI textures
//! or packed NV12 directly, depending on the selected encoder.

use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::thread::{self, JoinHandle};

use anyhow::{anyhow, bail, Context, Result};
#[cfg(target_os = "macos")]
use scap::capturer::{Capturer, Options};
#[cfg(target_os = "macos")]
use scap::frame::{Frame, FrameType};
#[cfg(not(target_os = "linux"))]
use scap::Target;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
#[cfg(not(target_os = "linux"))]
use tracing::info;
use tracing::{error, warn};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
use self::windows::run_capture_thread;
pub mod pacing;

/// Prefix used for display (monitor) source identifiers, e.g. `display:1`.
const DISPLAY_PREFIX: &str = "display";
/// Prefix used for window source identifiers, e.g. `window:4242`.
const WINDOW_PREFIX: &str = "window";

// ---------------------------------------------------------------------------
// Source enumeration
// ---------------------------------------------------------------------------

/// A capturable screen or window, as exposed to the UI source picker.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CaptureSourceInfo {
    /// Stable identifier to pass back as [`CaptureConfig::source_id`]
    /// (`"display:<id>"` or `"window:<id>"`).
    pub id: String,
    /// Human-readable title (monitor name or window title).
    pub title: String,
    /// Source kind: `"display"` or `"window"`.
    pub kind: String,
}

/// Lists every display and window that the OS capture backend exposes.
///
/// Linux: forgets the screen the portal remembered (`persist_mode`), so the next share shows the
/// portal dialog again. No-op elsewhere (there the page's own picker chooses every time).
pub fn forget_screen_share_source() {
    #[cfg(target_os = "linux")]
    linux::forget_restore_token();
}

/// On Linux/Wayland the xdg-desktop-portal usually hides individual targets
/// (the user picks in the portal dialog instead), so an empty list is a
/// valid, non-error result.
pub fn list_capture_sources() -> Result<Vec<CaptureSourceInfo>> {
    if !ScreenCaptureSession::is_supported() {
        bail!("Native screen capture is not supported on this host/session");
    }
    #[cfg(target_os = "linux")]
    {
        // The portal dialog is the source picker on Linux.
        Ok(Vec::new())
    }
    #[cfg(not(target_os = "linux"))]
    {
        Ok(scap::get_all_targets().iter().map(target_to_info).collect())
    }
}

#[cfg(not(target_os = "linux"))]
fn target_to_info(target: &Target) -> CaptureSourceInfo {
    match target {
        Target::Display(d) => CaptureSourceInfo {
            id: format_source_id(SourceKind::Display, d.id),
            title: non_empty_title(&d.title, || format!("Display {}", d.id)),
            kind: DISPLAY_PREFIX.to_string(),
        },
        Target::Window(w) => CaptureSourceInfo {
            id: format_source_id(SourceKind::Window, w.id),
            title: non_empty_title(&w.title, || format!("Window {}", w.id)),
            kind: WINDOW_PREFIX.to_string(),
        },
    }
}

#[cfg(not(target_os = "linux"))]
fn non_empty_title(title: &str, fallback: impl FnOnce() -> String) -> String {
    let trimmed = title.trim();
    if trimmed.is_empty() {
        fallback()
    } else {
        trimmed.to_string()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SourceKind {
    Display,
    Window,
}

#[cfg_attr(target_os = "linux", allow(dead_code))]
fn format_source_id(kind: SourceKind, id: u32) -> String {
    match kind {
        SourceKind::Display => format!("{DISPLAY_PREFIX}:{id}"),
        SourceKind::Window => format!("{WINDOW_PREFIX}:{id}"),
    }
}

/// Parses `"display:<n>"`, `"window:<n>"` or a bare `"<n>"` (kind unknown).
fn parse_source_id(source_id: &str) -> Option<(Option<SourceKind>, u32)> {
    let s = source_id.trim();
    match s.split_once(':') {
        Some((prefix, num)) => {
            let kind = match prefix.trim().to_ascii_lowercase().as_str() {
                DISPLAY_PREFIX | "screen" | "monitor" => SourceKind::Display,
                WINDOW_PREFIX => SourceKind::Window,
                _ => return None,
            };
            num.trim().parse().ok().map(|id| (Some(kind), id))
        }
        None => s.parse().ok().map(|id| (None, id)),
    }
}

#[cfg(not(target_os = "linux"))]
fn target_matches(target: &Target, kind: Option<SourceKind>, id: u32) -> bool {
    match target {
        Target::Display(d) => kind != Some(SourceKind::Window) && d.id == id,
        Target::Window(w) => kind != Some(SourceKind::Display) && w.id == id,
    }
}

/// Resolves an optional `source_id` to a concrete `scap::Target`.
///
/// `None`/empty means "let the backend pick" (primary display or portal
/// dialog). A bare numeric id prefers displays over windows.
#[cfg(not(target_os = "linux"))]
fn resolve_target(source_id: Option<&str>) -> Result<Option<Target>> {
    let Some(raw) = source_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let (kind, id) =
        parse_source_id(raw).ok_or_else(|| anyhow!("Malformed capture source_id: {raw:?}"))?;

    let targets = scap::get_all_targets();
    let found = targets
        .iter()
        .filter(|t| matches!(t, Target::Display(_)))
        .chain(targets.iter().filter(|t| matches!(t, Target::Window(_))))
        .find(|t| target_matches(t, kind, id))
        .cloned();

    match found {
        Some(target) => Ok(Some(target)),
        None => bail!("Capture source {raw:?} not found (it may have been closed or disconnected)"),
    }
}

/// Linux: validates `source_id`, but the xdg-desktop-portal always lets the
/// user choose the source in its own dialog, so a concrete id is only advisory.
#[cfg(target_os = "linux")]
fn resolve_target(source_id: Option<&str>) -> Result<Option<(Option<SourceKind>, u32)>> {
    let Some(raw) = source_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let parsed =
        parse_source_id(raw).ok_or_else(|| anyhow!("Malformed capture source_id: {raw:?}"))?;
    warn!(source_id = raw, "Linux portal picks the capture source; ignoring source_id");
    Ok(Some(parsed))
}

// ---------------------------------------------------------------------------
// Configuration & frames
// ---------------------------------------------------------------------------

/// Configuration for a native screen-share capture session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaptureConfig {
    /// Target capture frame rate (typically 30 or 60 fps).
    pub fps: u32,
    /// Maximum output width (bounding box; aspect ratio is preserved).
    pub width: u32,
    /// Maximum output height (bounding box; aspect ratio is preserved).
    pub height: u32,
    /// Target encoder bitrate in bits per second (consumed by the publisher).
    pub bitrate_bps: u64,
    /// Optional source identifier from [`list_capture_sources`].
    pub source_id: Option<String>,
    /// Whether to include the mouse cursor in captured frames.
    pub show_cursor: bool,
    /// Moving content (games, video): favour framerate over sharpness when the encoder is
    /// constrained. `false` = text/UI ("detail"): keep resolution, drop frames instead.
    pub motion: bool,
    /// Emit throttled still preview frames (`screen_preview_frame`) for UIs without WebRTC.
    pub preview_frames: bool,
    /// Live height cap set by the bandwidth adapter (`resolution_adapt.rs`); read per frame.
    pub resolution_cap: ResolutionCap,
    /// Live frame-rate cap (N5): read by the pacer on every frame, by the PipeWire stream
    /// (`maxFramerate`) and by WGC (`MinUpdateInterval`).
    pub fps_cap: CaptureFpsCap,
    /// Set while no simulcast layer is being encoded (nobody watches, audit 2, T2): the
    /// capture stops converting frames (and, on Linux, pauses the PipeWire stream).
    pub rest: CaptureRest,
}

/// Height cap shared between the capture converter and the resolution adapter. `0` = none
/// (use `CaptureConfig::width/height`). Ignored by `PartialEq` (it is runtime state).
/// A separate ceiling (set when the encoder falls back to software, P4) bounds whatever
/// the adapter asks for.
#[derive(Debug, Clone, Default)]
pub struct ResolutionCap {
    adapt: Arc<std::sync::atomic::AtomicU32>,
    ceiling: Arc<std::sync::atomic::AtomicU32>,
}

impl ResolutionCap {
    /// Height chosen by the bandwidth adapter (`0` = none).
    pub fn set(&self, max_height: u32) {
        self.adapt.store(max_height, Ordering::Relaxed);
    }

    /// Hard ceiling that the adapter cannot exceed (`0` = none).
    pub fn set_ceiling(&self, max_height: u32) {
        self.ceiling.store(max_height, Ordering::Relaxed);
    }

    /// Effective cap: the lower non-zero of the adapter's height and the ceiling.
    pub fn get(&self) -> u32 {
        let adapt = self.adapt.load(Ordering::Relaxed);
        let ceiling = self.ceiling.load(Ordering::Relaxed);
        match (adapt, ceiling) {
            (0, c) => c,
            (a, 0) => a,
            (a, c) => a.min(c),
        }
    }

    /// Bounding box for the next frame: the configured one, lowered to the cap's height.
    pub fn bounds(&self, max_w: u32, max_h: u32) -> (u32, u32) {
        match self.get() {
            0 => (max_w, max_h),
            cap => (max_w, max_h.min(cap)),
        }
    }
}

/// Who lowers the capture frame rate (audit N5). Each source has its own slot; the
/// effective cap is the lowest one set.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FpsCapSource {
    /// The hardware encoder fell back to software: the share is limited to 720p30 (P4).
    SoftwareFallback = 0,
    /// Dynacast left only the lower simulcast layers active: the fastest of them.
    Layers = 1,
    /// WebRTC says the top layer is limited by CPU and encodes far below the target.
    Cpu = 2,
}

/// Frame-rate cap shared by the capture (pacer, PipeWire `maxFramerate`, WGC
/// `MinUpdateInterval`) and the code that knows fewer frames are encoded than captured,
/// so nothing captures and converts 60 fps that are encoded at 30. `0` = no cap.
/// Ignored by `PartialEq` (it is runtime state).
#[derive(Debug, Clone, Default)]
pub struct CaptureFpsCap(Arc<[std::sync::atomic::AtomicU32; 3]>);

impl CaptureFpsCap {
    /// Sets `source`'s cap (`0` = that source no longer limits).
    pub fn set(&self, source: FpsCapSource, fps: u32) {
        self.0[source as usize].store(fps, Ordering::Relaxed);
    }

    /// The cap `source` set, `0` = none.
    pub fn get_source(&self, source: FpsCapSource) -> u32 {
        self.0[source as usize].load(Ordering::Relaxed)
    }

    /// Lowest cap set by any source, `0` = none.
    pub fn get(&self) -> u32 {
        self.0
            .iter()
            .map(|slot| slot.load(Ordering::Relaxed))
            .filter(|&fps| fps > 0)
            .min()
            .unwrap_or(0)
    }

    /// Frame rate to capture at when `configured` was asked for.
    pub fn effective(&self, configured: u32) -> u32 {
        let configured = configured.max(1);
        match self.get() {
            0 => configured,
            cap => configured.min(cap),
        }
    }
}

impl PartialEq for CaptureFpsCap {
    fn eq(&self, _: &Self) -> bool {
        true
    }
}
impl Eq for CaptureFpsCap {}

/// Frame rate to ask WGC's `MinUpdateInterval` for when capturing at `fps`: 1.5 times
/// faster, so that the compositor's vsync quantisation (a 144 Hz monitor delivers on
/// 6.9 ms steps) never pushes the delivered rate under what the pacer keeps.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn wgc_min_update_fps(fps: u32) -> u32 {
    fps.max(1).saturating_mul(3).div_ceil(2)
}

/// How the capture rests while no simulcast layer is active (`DISCORD2_CAPTURE_REST`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureRestMode {
    /// Linux: pause the PipeWire stream, so the compositor stops capturing and copying
    /// frames. Windows/macOS: keep only the newest frame and pause CPU
    /// conversion and publishing. Default.
    Pause,
    /// Keep receiving frames but do not convert them (Linux fallback if a compositor
    /// misbehaves after a pause). Same as `Pause` on Windows/macOS.
    Convert,
    /// Never rest: capture and convert every frame, as before.
    Off,
}

impl CaptureRestMode {
    pub const ENV: &'static str = "DISCORD2_CAPTURE_REST";

    /// Parses [`Self::ENV`]: `off`/`0`/`false` = [`Self::Off`], `convert` = [`Self::Convert`],
    /// anything else (unset included) = [`Self::Pause`].
    pub fn parse(value: Option<&str>) -> Self {
        match value.map(|v| v.trim().to_ascii_lowercase()).as_deref() {
            Some("off") | Some("0") | Some("false") | Some("no") => Self::Off,
            Some("convert") | Some("skip") => Self::Convert,
            _ => Self::Pause,
        }
    }

    pub fn from_env() -> Self {
        Self::parse(std::env::var(Self::ENV).ok().as_deref())
    }
}

/// Shared "nobody needs frames" flag between the dynacast monitor (`livekit_client.rs`),
/// the video pump and the capture threads. `true` = resting. Ignored by `PartialEq`.
#[derive(Debug, Clone)]
pub struct CaptureRest(Arc<tokio::sync::watch::Sender<bool>>);

impl Default for CaptureRest {
    fn default() -> Self {
        Self(Arc::new(tokio::sync::watch::Sender::new(false)))
    }
}

impl CaptureRest {
    /// Whether the capture should rest now (cheap: readable from any thread).
    pub fn is_resting(&self) -> bool {
        *self.0.borrow()
    }

    /// Sets the state; returns `true` if it changed.
    pub fn set_resting(&self, resting: bool) -> bool {
        self.0.send_if_modified(|current| {
            let changed = *current != resting;
            *current = resting;
            changed
        })
    }

    /// Receiver that wakes on every change (for async consumers such as the video pump).
    pub fn subscribe(&self) -> tokio::sync::watch::Receiver<bool> {
        self.0.subscribe()
    }
}

impl PartialEq for CaptureRest {
    fn eq(&self, _: &Self) -> bool {
        true
    }
}
impl Eq for CaptureRest {}

impl PartialEq for ResolutionCap {
    fn eq(&self, _: &Self) -> bool {
        true
    }
}
impl Eq for ResolutionCap {}

impl Default for CaptureConfig {
    fn default() -> Self {
        Self {
            fps: 60,
            width: 1920,
            height: 1080,
            // 1080p60 games need ~8 Mbps with hardware H.264 Baseline (see voiceConfig.ts).
            bitrate_bps: 8_000_000,
            source_id: None,
            show_cursor: true,
            motion: false,
            preview_frames: true,
            resolution_cap: ResolutionCap::default(),
            fps_cap: CaptureFpsCap::default(),
            rest: CaptureRest::default(),
        }
    }
}

/// Frame produced by native capture. Windows may carry an immutable DXGI
/// surface or a shared WebRTC NV12 buffer rather than I420 planes.
///
/// For CPU frames, `y.len() == width * height` and
/// `u.len() == v.len() == ceil(width/2) * ceil(height/2)`.
#[derive(Debug, Clone)]
pub struct CapturedI420Frame {
    pub width: u32,
    pub height: u32,
    pub y: Vec<u8>,
    pub u: Vec<u8>,
    pub v: Vec<u8>,
    pub timestamp_us: u64,
    #[cfg(target_os = "windows")]
    pub dxgi: Option<livekit::webrtc::native::DxgiFrame>,
    #[cfg(target_os = "windows")]
    pub nv12: Option<Arc<livekit::webrtc::video_frame::NV12Buffer>>,
}

// ---------------------------------------------------------------------------
// Capture session
// ---------------------------------------------------------------------------

/// Handle to an active OS screen-capture worker thread.
pub struct ScreenCaptureSession {
    running: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
    #[cfg(target_os = "windows")]
    pub(crate) window_audio_target: Option<Result<crate::system_audio::WindowAudioTarget>>,
}

impl ScreenCaptureSession {
    /// Checks whether the current OS session supports native screen capture
    /// (e.g., WGC on Windows 10/11 or PipeWire portal on Linux).
    pub fn is_supported() -> bool {
        #[cfg(target_os = "linux")]
        {
            linux::is_supported()
        }
        #[cfg(target_os = "windows")]
        {
            windows_capture::graphics_capture_api::GraphicsCaptureApi::is_supported()
                .unwrap_or_else(|err| {
                    warn!(error = %err, "Windows Graphics Capture support check failed");
                    false
                })
        }
        #[cfg(target_os = "macos")]
        {
            scap::is_supported()
        }
    }

    /// Starts native screen capture on a dedicated thread and sends frames
    /// to `frame_tx` in the selected capture format.
    pub fn start(
        config: CaptureConfig,
        frame_tx: mpsc::Sender<CapturedI420Frame>,
        #[cfg_attr(not(target_os = "windows"), allow(unused_variables))] application_audio: bool,
        #[cfg_attr(not(target_os = "windows"), allow(unused_variables))] encoder_backend: livekit::options::VideoEncoderBackend,
    ) -> Result<Self> {
        if !Self::is_supported() {
            bail!("Native screen capture is not supported on this host/session");
        }

        #[cfg(not(target_os = "linux"))]
        if !scap::has_permission() && !scap::request_permission() {
            bail!("Screen capture permission was denied by the OS or user");
        }

        // Validate before spawning so an invalid source fails fast to the caller.
        // The target itself is resolved again on the capture thread: on Windows it
        // holds raw OS handles, which are not `Send`.
        resolve_target(config.source_id.as_deref())?;

        let running = Arc::new(AtomicBool::new(true));
        let running_clone = Arc::clone(&running);
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<()>>();
        #[cfg(target_os = "windows")]
        let (window_audio_tx, window_audio_rx) = std::sync::mpsc::channel();

        let worker = thread::Builder::new()
            .name("native-screen-capture".to_string())
            .spawn(move || {
                // Never let a capture backend panic escape: screen share must be
                // able to fail without affecting voice or the rest of the process.
                let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    #[cfg(target_os = "linux")]
                    {
                        linux::run_capture_thread(config, frame_tx, running_clone, &ready_tx)
                    }
                    #[cfg(not(target_os = "linux"))]
                    {
                        let target = resolve_target(config.source_id.as_deref())?;
                        #[cfg(target_os = "windows")]
                        if application_audio {
                            let _ = window_audio_tx.send(
                                crate::system_audio::WindowAudioTarget::from_capture_target(target.as_ref()),
                            );
                        }
                        run_capture_thread(config, target, frame_tx, running_clone, &ready_tx,
                            #[cfg(target_os = "windows")]
                            encoder_backend,
                        )
                    }
                }))
                .unwrap_or_else(|panic| Err(anyhow!("Screen capture backend panicked: {}", panic_message(&panic))));
                if let Err(err) = outcome {
                    error!(error = %err, "Screen capture thread exited with error");
                    // Unblocks `start` if initialization failed (no-op afterwards).
                    let _ = ready_tx.send(Err(err));
                }
            })
            .context("Failed to spawn screen capture thread")?;

        let init = ready_rx
            .recv()
            .context("Capture thread terminated before initialization");
        match init {
            Ok(Ok(())) => Ok(Self {
                running,
                worker: Some(worker),
                #[cfg(target_os = "windows")]
                window_audio_target: window_audio_rx.try_recv().ok(),
            }),
            Ok(Err(err)) | Err(err) => {
                running.store(false, Ordering::Relaxed);
                let _ = worker.join();
                Err(err)
            }
        }
    }

    /// Stops screen capture and joins the worker thread.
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

impl Drop for ScreenCaptureSession {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn panic_message(panic: &Box<dyn std::any::Any + Send>) -> String {
    panic
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| panic.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown panic".to_string())
}

/// Latest frame read back from the capture backend and owned by the converter.
#[cfg(not(target_os = "linux"))]
struct PendingFrame {
    width: u32,
    height: u32,
    pixels: PendingPixels,
    received: std::time::Instant,
}

#[cfg(not(target_os = "linux"))]
enum PendingPixels {
    #[cfg(not(target_os = "windows"))]
    Bgra(Vec<u8>),
    #[cfg(target_os = "windows")]
    Bgra(windows::ReadbackBuffer),
    #[cfg(target_os = "windows")]
    Nv12 { width: u32, height: u32, data: windows::ReadbackBuffer },
    #[cfg(target_os = "windows")]
    Dxgi(livekit::webrtc::native::DxgiFrame),
}

/// macOS capture through `scap`.
///
/// `scap` queues OS frames in an unbounded channel, so a converter slower than
/// capture used to build an ever-growing
/// backlog: seconds of delay and frames played back stretched ("slow motion"). This thread
/// now only drains that channel as fast as it fills, paces frames to the requested fps and
/// parks the newest one in a one-element [`pacing::LatestSlot`]; a separate converter
/// thread takes whatever is newest, so a slow conversion drops stale frames instead of
/// queueing them. Every [`pacing::CAPTURE_STATS_INTERVAL`] it logs `native capture stats`.
#[cfg(target_os = "macos")]
fn run_capture_thread(
    config: CaptureConfig,
    target: Option<Target>,
    frame_tx: mpsc::Sender<CapturedI420Frame>,
    running: Arc<AtomicBool>,
    ready_tx: &std::sync::mpsc::Sender<Result<()>>,
) -> Result<()> {
    use std::sync::atomic::Ordering::Relaxed;
    use std::time::Instant;

    let fps = config.fps.max(1);
    let options = Options {
        fps,
        show_cursor: config.show_cursor,
        show_highlight: false,
        target,
        output_type: FrameType::BGRAFrame,
        ..Default::default()
    };

    let mut capturer =
        Capturer::build(options).map_err(|e| anyhow!("Failed to build scap Capturer: {e:?}"))?;

    let slot: Arc<pacing::LatestSlot<PendingFrame>> = Arc::new(pacing::LatestSlot::new());
    let counters = Arc::new(pacing::CaptureCounters::default());
    // Frames replaced in the slot while resting (T2): not "stale drops", nobody wanted them.
    let rested = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let rest_mode = CaptureRestMode::from_env();
    let converter = {
        let slot = Arc::clone(&slot);
        let counters = Arc::clone(&counters);
        let rested = Arc::clone(&rested);
        let running = Arc::clone(&running);
        let config = config.clone();
        thread::Builder::new()
            .name("native-screen-convert".to_string())
            .spawn(move || {
                run_convert_thread(config, slot, counters, rested, rest_mode, frame_tx, running)
            })
            .context("Failed to spawn screen conversion thread")?
    };

    capturer.start_capture();
    info!(
        fps,
        max_width = config.width,
        max_height = config.height,
        source_id = ?config.source_id,
        "Native screen capture started (scap; drain + latest-frame converter, no backlog)"
    );

    let _ = ready_tx.send(Ok(()));

    let mut pacer = pacing::FramePacer::new(fps);
    let mut failures = FailureStreak::default();
    while running.load(Relaxed) && !slot.is_closed() {
        match capturer.get_next_frame() {
            Ok(Frame::BGRA(frame)) => {
                failures.reset();
                let received = Instant::now();
                if frame.width <= 0 || frame.height <= 0 || frame.data.is_empty() {
                    continue;
                }
                counters.delivered.fetch_add(1, Relaxed);
                pacer.set_fps(config.fps_cap.effective(fps));
                if !pacer.admit(received) {
                    counters.paced_out.fetch_add(1, Relaxed);
                    continue;
                }
                if slot.put(PendingFrame {
                    width: frame.width as u32,
                    height: frame.height as u32,
                    pixels: PendingPixels::Bgra(frame.data),
                    received,
                }) {
                    if rest_mode != CaptureRestMode::Off && config.rest.is_resting() {
                        rested.fetch_add(1, Relaxed);
                    } else {
                        counters.stale_dropped.fetch_add(1, Relaxed);
                    }
                }
            }
            Ok(_) => {
                // Ignore non-BGRA frame variants (not requested).
            }
            Err(err) => {
                if !running.load(Relaxed) {
                    break;
                }
                // A closed window (or unplugged display) makes scap fail on every
                // call: give up instead of spinning, so the share stops by itself.
                if failures.record(Instant::now()) {
                    warn!(error = ?err, "Capture source is gone; ending screen capture");
                    break;
                }
                if failures.count() == 1 {
                    warn!(error = ?err, "Error reading next captured frame");
                }
                thread::sleep(std::time::Duration::from_millis(10));
            }
        }
    }

    slot.close();
    let _ = converter.join();
    capturer.stop_capture();
    info!("Native screen capture stopped");
    Ok(())
}

/// How long frame reads may fail back to back before the capture source is
/// considered gone (window closed, display unplugged).
const CAPTURE_GONE_AFTER: std::time::Duration = std::time::Duration::from_secs(2);

/// Tracks an uninterrupted run of failed frame reads.
#[derive(Debug, Default)]
#[cfg_attr(target_os = "linux", allow(dead_code))]
struct FailureStreak {
    since: Option<std::time::Instant>,
    count: u32,
}

#[cfg_attr(target_os = "linux", allow(dead_code))]
impl FailureStreak {
    /// Records a failure at `now`; `true` once failures have lasted
    /// [`CAPTURE_GONE_AFTER`] without a single successful frame.
    fn record(&mut self, now: std::time::Instant) -> bool {
        self.count = self.count.saturating_add(1);
        let since = *self.since.get_or_insert(now);
        now.duration_since(since) >= CAPTURE_GONE_AFTER
    }

    fn count(&self) -> u32 {
        self.count
    }

    fn reset(&mut self) {
        self.since = None;
        self.count = 0;
    }
}

/// Converter half of [`run_capture_thread`]: newest BGRA or GPU-converted NV12
/// frame -> I420 -> video pump, plus the periodic `native capture stats` log line.
///
/// While resting (no simulcast layer active, T2) the CPU converter sleeps: capture
/// keeps replacing the newest frame in the slot, so the first conversion after the rest
/// is the current screen, without waiting for the next change. Windows reads
/// and optionally converts on the GPU at most at the configured cadence while
/// the CPU converter is resting.
#[cfg(not(target_os = "linux"))]
fn run_convert_thread(
    config: CaptureConfig,
    slot: Arc<pacing::LatestSlot<PendingFrame>>,
    counters: Arc<pacing::CaptureCounters>,
    rested: Arc<std::sync::atomic::AtomicU64>,
    rest_mode: CaptureRestMode,
    frame_tx: mpsc::Sender<CapturedI420Frame>,
    running: Arc<AtomicBool>,
    #[cfg(target_os = "windows")] preserve_nv12: bool,
) {
    use std::sync::atomic::Ordering::Relaxed;
    use std::time::{Duration, Instant};

    let max_w = if config.width == 0 { u32::MAX } else { config.width };
    let max_h = if config.height == 0 { u32::MAX } else { config.height };
    let mut repeats = FrameRepeatDetector::default();
    let mut last_report = Instant::now();
    let mut dims: Option<(u32, u32, u32, u32)> = None;
    let mut rest_started: Option<Instant> = None;
    #[cfg(target_os = "windows")]
    let mut logged_nv12 = false;

    loop {
        if last_report.elapsed() >= pacing::CAPTURE_STATS_INTERVAL {
            let report = counters.take_report(last_report.elapsed());
            let (frames, same, back) = repeats.take();
            let (src_w, src_h, dst_w, dst_h) = dims.unwrap_or_default();
            let line = format!(
                "source_fps={:.1} sent_fps={:.1} target_fps={} paced_out={} stale_dropped={} \
                 channel_full={} convert_ms_avg={:.1} convert_ms_max={:.1} latency_ms_avg={:.1} \
                 latency_ms_max={:.1} scalar_conversions={} src={}x{} dst={}x{} static={}/{} \
                 back={} rest={} rested={}",
                report.source_fps,
                report.sent_fps,
                config.fps,
                report.paced_out,
                report.stale_dropped,
                report.channel_full,
                report.convert_ms_avg,
                report.convert_ms_max,
                report.latency_ms_avg,
                report.latency_ms_max,
                report.scalar_conversions,
                src_w,
                src_h,
                dst_w,
                dst_h,
                same,
                frames,
                back,
                if rest_started.is_some() { "on" } else { "off" },
                rested.swap(0, Relaxed),
            );
            #[cfg(target_os = "windows")]
            let line = format!(
                "{line} readback_fps={:.1} readback_mib_s={:.1} readback_ms_avg={:.1} staging_allocations={} gpu_readback_fps={:.1} dxgi_fps={:.1} dxgi_pool_full={}",
                report.readback_fps,
                report.readback_mib_s,
                report.readback_ms_avg,
                report.staging_allocations,
                report.gpu_readback_fps,
                report.dxgi_fps,
                report.dxgi_pool_full,
            );
            if report.converter_overloaded {
                warn!(
                    stats = %line,
                    "native capture stats: conversion cannot keep up; dropping stale frames \
                     (no backlog). Lower the resolution/fps of the share"
                );
            } else {
                info!(stats = %line, "native capture stats");
            }
            last_report = Instant::now();
        }

        let want_rest = rest_mode != CaptureRestMode::Off && config.rest.is_resting();
        match (want_rest, rest_started) {
            (true, None) => {
                rest_started = Some(Instant::now());
                info!("capture rest: on (no simulcast layer active; frames are not converted)");
            }
            (false, Some(since)) => {
                rest_started = None;
                info!(
                    rested_s = format!("{:.1}", since.elapsed().as_secs_f64()),
                    "capture rest: off (a viewer needs frames again)"
                );
            }
            _ => {}
        }
        if want_rest {
            if slot.is_closed() || !running.load(Relaxed) {
                break;
            }
            thread::sleep(Duration::from_millis(20));
            continue;
        }

        let Some(frame) = slot.take(Duration::from_millis(100))
        else {
            if slot.is_closed() || !running.load(Relaxed) {
                break;
            }
            continue;
        };

        // Skip conversion work entirely if the consumer is saturated.
        if frame_tx.capacity() == 0 {
            counters.channel_full.fetch_add(1, Relaxed);
            continue;
        }

        let started = Instant::now();
        let src_w = frame.width;
        let src_h = frame.height;
        let received = frame.received;
        #[cfg(target_os = "windows")]
        let mut dxgi = None;
        #[cfg(target_os = "windows")]
        let mut nv12 = None;
        let (dst_w, dst_h, planes, scalar) = match frame.pixels {
            PendingPixels::Bgra(data) => {
                let (cap_w, cap_h) = config.resolution_cap.bounds(max_w, max_h);
                let (dst_w, dst_h) = fit_target_dimensions(src_w, src_h, cap_w, cap_h);
                let stride = data.len() / src_h as usize;
                let (planes, scalar) = match packed_rgb_to_i420_scaled_simd(
                    &data, src_w, src_h, stride, PixelLayout::BGRX, dst_w, dst_h,
                ) {
                    Some(planes) => (planes, false),
                    None => (bgra_to_i420_scaled(&data, src_w, src_h, dst_w, dst_h), true),
                };
                (dst_w, dst_h, planes, scalar)
            }
            #[cfg(target_os = "windows")]
            PendingPixels::Nv12 { width, height, data } => {
                // The callback already scaled and converted on the GPU. VAOn12
                // can receive its interleaved UV plane as-is through WebRTC.
                let native = if preserve_nv12 {
                    windows::nv12_video_buffer(&data, width, height)
                } else {
                    None
                };
                if let Some(buffer) = native {
                    if !logged_nv12 {
                        info!(width, height, "WGC preserving NV12 for VAOn12");
                        logged_nv12 = true;
                    }
                    nv12 = Some(Arc::new(buffer));
                    (width, height, (Vec::new(), Vec::new(), Vec::new()), false)
                } else {
                    let Some(planes) = windows::nv12_to_i420(&data, width, height) else {
                        warn!(width, height, "Invalid packed NV12 capture frame");
                        continue;
                    };
                    (width, height, planes, false)
                }
            }
            #[cfg(target_os = "windows")]
            PendingPixels::Dxgi(texture) => {
                let width = texture.width();
                let height = texture.height();
                dxgi = Some(texture);
                (width, height, (Vec::new(), Vec::new(), Vec::new()), false)
            }
        };
        if dims != Some((src_w, src_h, dst_w, dst_h)) {
            info!(src_w, src_h, dst_w, dst_h, "Native screen capture frame size");
            dims = Some((src_w, src_h, dst_w, dst_h));
        }
        let (y, u, v) = planes;
        if !y.is_empty() {
            repeats.push(FrameRepeatDetector::fingerprint(&y));
        }
        #[cfg(target_os = "windows")]
        if let Some(buffer) = &nv12 {
            repeats.push(FrameRepeatDetector::fingerprint(buffer.data().0));
        }
        let converted = Instant::now();

        let video_frame = CapturedI420Frame {
            width: dst_w,
            height: dst_h,
            y,
            u,
            v,
            // Capture time (before Windows readback, or on macOS hand-over).
            timestamp_us: pacing::monotonic_timestamp_us(received),
            #[cfg(target_os = "windows")]
            dxgi,
            #[cfg(target_os = "windows")]
            nv12,
        };

        match frame_tx.try_send(video_frame) {
            Ok(()) => counters.record_sent(
                converted - started,
                converted.saturating_duration_since(received),
                scalar,
            ),
            Err(mpsc::error::TrySendError::Full(_)) => {
                counters.channel_full.fetch_add(1, Relaxed);
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                info!("Video frame consumer dropped; stopping capture");
                // Also stops the drain loop at its next frame.
                slot.close();
                break;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Scaling & colour conversion
// ---------------------------------------------------------------------------

/// Fits `src_w x src_h` inside the `max_w x max_h` bounding box, preserving
/// aspect ratio, never upscaling, and rounding both sides down to even
/// numbers (required by I420 chroma subsampling and H.264). Minimum `2x2`.
pub fn fit_target_dimensions(src_w: u32, src_h: u32, max_w: u32, max_h: u32) -> (u32, u32) {
    let even = |v: u64| -> u32 { ((v.min(u32::MAX as u64) as u32) & !1).max(2) };

    if src_w == 0 || src_h == 0 {
        return (even(max_w.min(2) as u64), even(max_h.min(2) as u64));
    }

    let (sw, sh) = (src_w as u64, src_h as u64);
    let (mw, mh) = (max_w.max(2) as u64, max_h.max(2) as u64);

    if sw <= mw && sh <= mh {
        return (even(sw), even(sh));
    }

    // Compare sw/sh vs mw/mh without floats: limiting side is the one that overflows more.
    if sw * mh >= sh * mw {
        // Width-limited.
        let h = (sh * mw + sw / 2) / sw;
        (even(mw), even(h))
    } else {
        // Height-limited.
        let w = (sw * mh + sh / 2) / sh;
        (even(w), even(mh))
    }
}

/// BT.601 limited-range luma from 8-bit RGB (fixed point, 8 fractional bits).
#[inline(always)]
fn rgb_to_y(r: i32, g: i32, b: i32) -> u8 {
    (((66 * r + 129 * g + 25 * b + 128) >> 8) + 16).clamp(0, 255) as u8
}

/// BT.601 limited-range chroma from 8-bit RGB.
#[inline(always)]
fn rgb_to_uv(r: i32, g: i32, b: i32) -> (u8, u8) {
    let u = (((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128).clamp(0, 255) as u8;
    let v = (((112 * r - 94 * g - 18 * b + 128) >> 8) + 128).clamp(0, 255) as u8;
    (u, v)
}

/// Builds a nearest-neighbour (pixel-centre) source index map for one axis.
fn build_axis_map(src: u32, dst: u32) -> Vec<usize> {
    let (src, dst) = (src as u64, dst as u64);
    (0..dst)
        .map(|d| (((2 * d + 1) * src) / (2 * dst)).min(src - 1) as usize)
        .collect()
}

/// Byte layout of a packed 8-bit RGB pixel format.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub struct PixelLayout {
    pub bytes_per_pixel: usize,
    pub r: usize,
    pub g: usize,
    pub b: usize,
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
impl PixelLayout {
    /// `BGRx` / `BGRA` (memory order B, G, R, X).
    pub const BGRX: Self = Self { bytes_per_pixel: 4, r: 2, g: 1, b: 0 };
    /// `RGBx` / `RGBA`.
    pub const RGBX: Self = Self { bytes_per_pixel: 4, r: 0, g: 1, b: 2 };
    /// `xRGB` / `ARGB`.
    pub const XRGB: Self = Self { bytes_per_pixel: 4, r: 1, g: 2, b: 3 };
    /// `xBGR` / `ABGR`.
    pub const XBGR: Self = Self { bytes_per_pixel: 4, r: 3, g: 2, b: 1 };
    /// 24-bit `RGB`.
    pub const RGB: Self = Self { bytes_per_pixel: 3, r: 0, g: 1, b: 2 };
    /// 24-bit `BGR`.
    pub const BGR: Self = Self { bytes_per_pixel: 3, r: 2, g: 1, b: 0 };

    fn is_valid(&self) -> bool {
        let bpp = self.bytes_per_pixel;
        bpp > 0 && self.r < bpp && self.g < bpp && self.b < bpp
    }
}

/// SIMD (libyuv) version of [`packed_rgb_to_i420_scaled`] for 4-byte BGRx / RGBx frames:
/// full-resolution RGB->I420 conversion followed by a box-filtered I420 downscale.
///
/// The scalar path cost ~1 CPU core at 2560x1440 -> 1080p and capped native screen shares
/// at ~33 fps; libyuv does the same work in a few milliseconds per frame (and its box
/// filter also looks better than nearest-neighbour when downscaling text).
///
/// Returns `None` (caller falls back to the scalar path) for other layouts or when
/// `pixels` is shorter than `stride * src_h`.
pub fn packed_rgb_to_i420_scaled_simd(
    pixels: &[u8],
    src_w: u32,
    src_h: u32,
    stride: usize,
    layout: PixelLayout,
    dst_w: u32,
    dst_h: u32,
) -> Option<(Vec<u8>, Vec<u8>, Vec<u8>)> {
    use livekit::webrtc::native::yuv_helper;
    use livekit::webrtc::prelude::I420Buffer;

    if src_w == 0 || src_h == 0 || dst_w == 0 || dst_h == 0 {
        return None;
    }
    // libyuv names formats by 32-bit word order: "ARGB" is B,G,R,A in memory.
    let convert = if layout == PixelLayout::BGRX {
        yuv_helper::argb_to_i420
    } else if layout == PixelLayout::RGBX {
        yuv_helper::abgr_to_i420
    } else {
        return None;
    };
    let row_bytes = src_w as usize * 4;
    if stride < row_bytes || pixels.len() < stride.checked_mul(src_h as usize)? {
        return None;
    }

    let mut full = I420Buffer::new(src_w, src_h);
    {
        let (sy, su, sv) = full.strides();
        let (y, u, v) = full.data_mut();
        convert(pixels, stride as u32, y, sy, u, su, v, sv, src_w as i32, src_h as i32);
    }
    let scaled = if (dst_w, dst_h) == (src_w, src_h) {
        full
    } else {
        full.scale(dst_w as i32, dst_h as i32)
    };

    // Copy out with tight strides (what `CapturedI420Frame` expects).
    let (sy, su, sv) = scaled.strides();
    let (y, u, v) = scaled.data();
    let (dw, dh) = (dst_w as usize, dst_h as usize);
    let (cw, ch) = (dw.div_ceil(2), dh.div_ceil(2));
    let tight = |plane: &[u8], stride: u32, w: usize, h: usize| -> Vec<u8> {
        let stride = stride as usize;
        if stride == w {
            return plane[..w * h].to_vec();
        }
        let mut out = Vec::with_capacity(w * h);
        for row in 0..h {
            out.extend_from_slice(&plane[row * stride..row * stride + w]);
        }
        out
    };
    Some((tight(y, sy, dw, dh), tight(u, su, cw, ch), tight(v, sv, cw, ch)))
}

/// Scales a BGRA8 frame and converts it to planar I420 in a single pass.
///
/// Row stride is inferred from `bgra.len() / src_h`; see
/// [`packed_rgb_to_i420_scaled`] for the details.
pub fn bgra_to_i420_scaled(
    bgra: &[u8],
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let stride = if src_h == 0 { 0 } else { bgra.len() / src_h as usize };
    packed_rgb_to_i420_scaled(bgra, src_w, src_h, stride, PixelLayout::BGRX, dst_w, dst_h)
}

/// Scales a packed 8-bit RGB frame (any [`PixelLayout`]) and converts it to
/// planar I420 in a single pass.
///
/// - Scaling is nearest-neighbour (pixel-centre sampling); chroma is the
///   average of the four scaled luma-site colours of each 2x2 block.
/// - `stride` is the byte distance between rows (padded rows are fine).
/// - Odd destination sizes are supported (`ceil(w/2) x ceil(h/2)` chroma).
/// - If the input buffer is too small for `src_w x src_h` at `stride`, a
///   black frame of the requested size is returned instead of panicking.
///
/// Returns `(y, u, v)` planes with tight strides (`dst_w`, `ceil(dst_w/2)`).
pub fn packed_rgb_to_i420_scaled(
    pixels: &[u8],
    src_w: u32,
    src_h: u32,
    stride: usize,
    layout: PixelLayout,
    dst_w: u32,
    dst_h: u32,
) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let dw = dst_w as usize;
    let dh = dst_h as usize;
    let cw = dw.div_ceil(2);
    let ch = dh.div_ceil(2);

    let mut y_plane = vec![16u8; dw * dh];
    let mut u_plane = vec![128u8; cw * ch];
    let mut v_plane = vec![128u8; cw * ch];

    if dw == 0 || dh == 0 || src_w == 0 || src_h == 0 || !layout.is_valid() {
        return (y_plane, u_plane, v_plane);
    }

    let bpp = layout.bytes_per_pixel;
    let row_bytes = src_w as usize * bpp;
    let required = stride
        .checked_mul(src_h as usize - 1)
        .and_then(|v| v.checked_add(row_bytes));
    if stride < row_bytes || required.map_or(true, |r| pixels.len() < r) {
        warn!(
            len = pixels.len(),
            stride,
            src_w,
            src_h,
            "Pixel buffer smaller than declared frame size; emitting black frame"
        );
        return (y_plane, u_plane, v_plane);
    }
    let (ro, go, bo) = (layout.r, layout.g, layout.b);

    let x_map = build_axis_map(src_w, dst_w);
    let y_map = build_axis_map(src_h, dst_h);

    // Process two destination rows at a time so each chroma sample is
    // computed from the same RGB values that produced its luma samples.
    for cy in 0..ch {
        let dy0 = cy * 2;
        let dy1 = (dy0 + 1).min(dh - 1);
        let has_row1 = dy0 + 1 < dh;
        let row0 = &pixels[y_map[dy0] * stride..y_map[dy0] * stride + row_bytes];
        let row1 = &pixels[y_map[dy1] * stride..y_map[dy1] * stride + row_bytes];

        for cx in 0..cw {
            let dx0 = cx * 2;
            let has_col1 = dx0 + 1 < dw;
            let dx1 = if has_col1 { dx0 + 1 } else { dx0 };

            let (mut sr, mut sg, mut sb, mut n) = (0i32, 0i32, 0i32, 0i32);

            let mut sample = |row: &[u8], dy: usize, dx: usize| {
                let o = x_map[dx] * bpp;
                let b = row[o + bo] as i32;
                let g = row[o + go] as i32;
                let r = row[o + ro] as i32;
                y_plane[dy * dw + dx] = rgb_to_y(r, g, b);
                sr += r;
                sg += g;
                sb += b;
                n += 1;
            };

            sample(row0, dy0, dx0);
            if has_col1 {
                sample(row0, dy0, dx1);
            }
            if has_row1 {
                sample(row1, dy1, dx0);
                if has_col1 {
                    sample(row1, dy1, dx1);
                }
            }

            let half = n / 2;
            let (u, v) = rgb_to_uv((sr + half) / n, (sg + half) / n, (sb + half) / n);
            u_plane[cy * cw + cx] = u;
            v_plane[cy * cw + cx] = v;
        }
    }

    (y_plane, u_plane, v_plane)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {

    #[test]
    fn fps_cap_takes_the_lowest_source_and_never_raises_the_configured_rate() {
        use super::{CaptureFpsCap, FpsCapSource};
        let cap = CaptureFpsCap::default();
        assert_eq!(cap.effective(60), 60);
        cap.set(FpsCapSource::Layers, 30);
        assert_eq!(cap.effective(60), 30);
        cap.set(FpsCapSource::Cpu, 24);
        assert_eq!(cap.effective(60), 24);
        cap.set(FpsCapSource::SoftwareFallback, 30);
        assert_eq!(cap.get(), 24);
        cap.set(FpsCapSource::Cpu, 0);
        assert_eq!(cap.effective(60), 30);
        assert_eq!(cap.effective(15), 15, "a cap never raises a lower configured rate");
        let shared = cap.clone();
        shared.set(FpsCapSource::Layers, 0);
        shared.set(FpsCapSource::SoftwareFallback, 0);
        assert_eq!(cap.get(), 0);
    }

    #[test]
    fn wgc_is_asked_for_more_frames_than_the_pacer_keeps() {
        assert_eq!(super::wgc_min_update_fps(60), 90);
        assert_eq!(super::wgc_min_update_fps(30), 45);
        assert_eq!(super::wgc_min_update_fps(15), 23);
        assert_eq!(super::wgc_min_update_fps(0), 2);
    }

    #[test]
    fn resolution_cap_ceiling_bounds_the_adapter() {
        let cap = super::ResolutionCap::default();
        assert_eq!(cap.bounds(1920, 1080), (1920, 1080));
        cap.set(900);
        assert_eq!(cap.bounds(1920, 1080), (1920, 900));
        cap.set_ceiling(720);
        assert_eq!(cap.bounds(1920, 1080), (1920, 720));
        cap.set(540);
        assert_eq!(cap.get(), 540);
        cap.set(0);
        assert_eq!(cap.get(), 720);
        // Clones share the state (capture thread vs stats loop).
        let other = cap.clone();
        other.set_ceiling(0);
        assert_eq!(cap.get(), 0);
    }

    use super::*;

    fn solid_bgra(w: u32, h: u32, b: u8, g: u8, r: u8) -> Vec<u8> {
        [b, g, r, 255].repeat((w * h) as usize)
    }

    #[test]
    fn simd_conversion_matches_scalar_colours_and_sizes() {
        // Solid colour: scalar and libyuv paths must agree within rounding.
        let (w, h) = (64u32, 36u32);
        let stride = w as usize * 4 + 16; // padded rows
        let mut px = vec![0u8; stride * h as usize];
        for row in 0..h as usize {
            for col in 0..w as usize {
                let o = row * stride + col * 4;
                px[o..o + 4].copy_from_slice(&[40, 160, 220, 255]); // B, G, R, X
            }
        }
        let (sy, su, sv) =
            packed_rgb_to_i420_scaled(&px, w, h, stride, PixelLayout::BGRX, 32, 18);
        let (fy, fu, fv) =
            packed_rgb_to_i420_scaled_simd(&px, w, h, stride, PixelLayout::BGRX, 32, 18)
                .expect("BGRx is supported");
        assert_eq!((fy.len(), fu.len(), fv.len()), (32 * 18, 16 * 9, 16 * 9));
        let close = |a: u8, b: u8| (a as i32 - b as i32).abs() <= 2;
        assert!(close(fy[100], sy[100]), "Y {} vs {}", fy[100], sy[100]);
        assert!(close(fu[20], su[20]), "U {} vs {}", fu[20], su[20]);
        assert!(close(fv[20], sv[20]), "V {} vs {}", fv[20], sv[20]);

        // RGBx maps to libyuv ABGR and gives the same result.
        let mut rgbx = px.clone();
        for chunk in rgbx.chunks_exact_mut(4) {
            chunk.swap(0, 2);
        }
        let (ry, _, _) =
            packed_rgb_to_i420_scaled_simd(&rgbx, w, h, stride, PixelLayout::RGBX, 32, 18)
                .expect("RGBx is supported");
        assert!(close(ry[100], fy[100]));
    }

    #[test]
    fn simd_conversion_declines_unsupported_input() {
        let px = vec![0u8; 16 * 9 * 3];
        assert!(packed_rgb_to_i420_scaled_simd(&px, 16, 9, 48, PixelLayout::RGB, 8, 4).is_none());
        let short = vec![0u8; 16 * 4 * 8];
        assert!(
            packed_rgb_to_i420_scaled_simd(&short, 16, 9, 64, PixelLayout::BGRX, 8, 4).is_none()
        );
    }

    #[test]
    fn bgra_to_i420_scaled_produces_exact_plane_sizes_even_when_downscaling() {
        let bgra = solid_bgra(4, 4, 10, 20, 30);
        let (y, u, v) = bgra_to_i420_scaled(&bgra, 4, 4, 2, 2);
        assert_eq!(y.len(), 4);
        assert_eq!(u.len(), 1);
        assert_eq!(v.len(), 1);
    }

    #[test]
    fn bgra_to_i420_scaled_handles_odd_dimensions_and_upscaling() {
        let bgra = solid_bgra(3, 3, 0, 0, 0);
        let (y, u, v) = bgra_to_i420_scaled(&bgra, 3, 3, 5, 3);
        assert_eq!(y.len(), 15);
        assert_eq!(u.len(), 3 * 2);
        assert_eq!(v.len(), 3 * 2);
    }

    #[test]
    fn bgra_to_i420_scaled_converts_reference_colours() {
        // White -> Y=235, U=V=128; black -> Y=16, U=V=128 (BT.601 limited).
        let (y, u, v) = bgra_to_i420_scaled(&solid_bgra(4, 4, 255, 255, 255), 4, 4, 4, 4);
        assert!(y.iter().all(|&p| p == 235));
        assert!(u.iter().chain(v.iter()).all(|&p| p == 128));

        let (y, u, v) = bgra_to_i420_scaled(&solid_bgra(4, 4, 0, 0, 0), 4, 4, 2, 2);
        assert!(y.iter().all(|&p| p == 16));
        assert!(u.iter().chain(v.iter()).all(|&p| p == 128));

        // Pure red: Y≈82, U≈90, V≈240.
        let (y, u, v) = bgra_to_i420_scaled(&solid_bgra(2, 2, 0, 0, 255), 2, 2, 2, 2);
        assert!(y.iter().all(|&p| (81..=83).contains(&p)), "{y:?}");
        assert!((89..=91).contains(&u[0]), "{u:?}");
        assert!((239..=241).contains(&v[0]), "{v:?}");
    }

    #[test]
    fn bgra_to_i420_scaled_respects_padded_row_stride() {
        // 2x2 white image with 8 bytes of black padding per row.
        let mut bgra = Vec::new();
        for _ in 0..2 {
            bgra.extend_from_slice(&[255; 8]);
            bgra.extend_from_slice(&[0; 8]);
        }
        let (y, _, _) = bgra_to_i420_scaled(&bgra, 2, 2, 2, 2);
        assert!(y.iter().all(|&p| p == 235), "{y:?}");
    }

    #[test]
    fn bgra_to_i420_scaled_returns_black_frame_on_short_buffer() {
        let (y, u, v) = bgra_to_i420_scaled(&[0u8; 10], 4, 4, 2, 2);
        assert_eq!((y.len(), u.len(), v.len()), (4, 1, 1));
        assert!(y.iter().all(|&p| p == 16));
        assert!(u.iter().chain(v.iter()).all(|&p| p == 128));
    }

    #[test]
    fn bgra_to_i420_scaled_samples_correct_quadrants_when_downscaling() {
        // 4x4: left half black, right half white -> 2x2: [16, 235] per row.
        let mut bgra = Vec::new();
        for _ in 0..4 {
            bgra.extend_from_slice(&[0, 0, 0, 255, 0, 0, 0, 255]);
            bgra.extend_from_slice(&[255; 8]);
        }
        let (y, _, _) = bgra_to_i420_scaled(&bgra, 4, 4, 2, 2);
        assert_eq!(y, vec![16, 235, 16, 235]);
    }

    #[test]
    fn packed_rgb_layouts_convert_pure_red_identically() {
        // Pure red in every supported layout -> Y≈82, U≈90, V≈240.
        let cases: [(PixelLayout, Vec<u8>); 6] = [
            (PixelLayout::BGRX, vec![0, 0, 255, 0]),
            (PixelLayout::RGBX, vec![255, 0, 0, 0]),
            (PixelLayout::XRGB, vec![0, 255, 0, 0]),
            (PixelLayout::XBGR, vec![0, 0, 0, 255]),
            (PixelLayout::RGB, vec![255, 0, 0]),
            (PixelLayout::BGR, vec![0, 0, 255]),
        ];
        for (layout, px) in cases {
            let buf = px.repeat(4);
            let stride = 2 * layout.bytes_per_pixel;
            let (y, u, v) = packed_rgb_to_i420_scaled(&buf, 2, 2, stride, layout, 2, 2);
            assert!(y.iter().all(|&p| (81..=83).contains(&p)), "{layout:?} {y:?}");
            assert!((89..=91).contains(&u[0]), "{layout:?} {u:?}");
            assert!((239..=241).contains(&v[0]), "{layout:?} {v:?}");
        }
    }

    #[test]
    fn packed_rgb_accepts_unpadded_last_row_and_rejects_short_buffers() {
        // 2x2 RGB with 8-byte stride; last row carries no padding (6 bytes).
        let mut buf = vec![255u8; 6];
        buf.extend_from_slice(&[0, 0]);
        buf.extend_from_slice(&[255u8; 6]);
        let (y, _, _) = packed_rgb_to_i420_scaled(&buf, 2, 2, 8, PixelLayout::RGB, 2, 2);
        assert!(y.iter().all(|&p| p == 235), "{y:?}");

        let (y, _, _) = packed_rgb_to_i420_scaled(&buf[..13], 2, 2, 8, PixelLayout::RGB, 2, 2);
        assert!(y.iter().all(|&p| p == 16), "{y:?}");
        let (y, _, _) = packed_rgb_to_i420_scaled(&buf, 2, 2, 4, PixelLayout::RGB, 2, 2);
        assert!(y.iter().all(|&p| p == 16), "stride < row bytes must not panic: {y:?}");
    }

    #[test]
    fn fit_target_dimensions_preserves_aspect_ratio_and_even_alignment() {
        let cases = [
            // (src, bbox, expected)
            ((3840, 2160), (1920, 1080), (1920, 1080)),
            ((2560, 1440), (1280, 720), (1280, 720)),
            ((3440, 1440), (1920, 1080), (1920, 804)), // ultrawide, width-limited
            ((1080, 1920), (1920, 1080), (608, 1080)), // portrait, height-limited
            ((1366, 768), (1280, 720), (1280, 720)),
            ((1281, 721), (1920, 1080), (1280, 720)), // no upscale, odd -> even
            ((640, 480), (1280, 720), (640, 480)),
        ];
        for ((sw, sh), (mw, mh), expected) in cases {
            let (w, h) = fit_target_dimensions(sw, sh, mw, mh);
            assert_eq!((w, h), expected, "src {sw}x{sh} in {mw}x{mh}");
            assert!(w % 2 == 0 && h % 2 == 0, "not even: {w}x{h}");
            assert!(w <= mw && h <= mh, "exceeds bbox: {w}x{h}");
            let src_ar = sw as f64 / sh as f64;
            let dst_ar = w as f64 / h as f64;
            assert!(
                (src_ar - dst_ar).abs() / src_ar < 0.01,
                "aspect drift {src_ar} vs {dst_ar}"
            );
        }
    }

    #[test]
    fn fit_target_dimensions_handles_degenerate_inputs() {
        assert_eq!(fit_target_dimensions(1, 1, 1920, 1080), (2, 2));
        assert_eq!(fit_target_dimensions(0, 0, 1920, 1080), (2, 2));
        let (w, h) = fit_target_dimensions(10_000, 10, 1920, 1080);
        assert_eq!(w, 1920);
        assert!(h >= 2 && h % 2 == 0);
    }

    #[test]
    fn failure_streak_gives_up_only_after_continuous_failures() {
        use std::time::{Duration, Instant};
        let t0 = Instant::now();
        let mut streak = FailureStreak::default();
        assert!(!streak.record(t0));
        assert!(!streak.record(t0 + Duration::from_millis(1500)));
        // A good frame in between starts the count again.
        streak.reset();
        assert!(!streak.record(t0 + Duration::from_millis(1600)));
        assert!(!streak.record(t0 + Duration::from_millis(3000)));
        assert!(streak.record(t0 + Duration::from_millis(3600)));
        assert_eq!(streak.count(), 3);
    }

    #[test]
    fn parse_source_id_accepts_prefixed_and_bare_ids() {
        assert_eq!(
            parse_source_id("display:3"),
            Some((Some(SourceKind::Display), 3))
        );
        assert_eq!(
            parse_source_id(" window:4242 "),
            Some((Some(SourceKind::Window), 4242))
        );
        assert_eq!(
            parse_source_id("screen:1"),
            Some((Some(SourceKind::Display), 1))
        );
        assert_eq!(parse_source_id("7"), Some((None, 7)));
        assert_eq!(parse_source_id("tab:1"), None);
        assert_eq!(parse_source_id("display:abc"), None);
        assert_eq!(parse_source_id(""), None);
    }

    #[test]
    fn source_ids_round_trip_through_format_and_parse() {
        for (kind, id) in [(SourceKind::Display, 0), (SourceKind::Window, u32::MAX)] {
            assert_eq!(
                parse_source_id(&format_source_id(kind, id)),
                Some((Some(kind), id))
            );
        }
    }

    #[test]
    fn resolve_target_without_source_id_lets_backend_choose() {
        assert!(resolve_target(None).unwrap().is_none());
        assert!(resolve_target(Some("   ")).unwrap().is_none());
        assert!(resolve_target(Some("not-an-id")).is_err());
    }

    #[test]
    fn capture_config_default_is_1080p60() {
        let cfg = CaptureConfig::default();
        assert_eq!((cfg.fps, cfg.width, cfg.height), (60, 1920, 1080));
        assert!(cfg.bitrate_bps > 0);
        assert!(cfg.source_id.is_none());
        assert!(cfg.show_cursor);
    }
}

/// Detects captured frames whose content goes back to an older frame (A, B, A, B...).
/// The compositor/PipeWire handing out stale buffers shows up as `back` > 0 even though
/// frames keep flowing; a static screen shows up as `same` instead.
#[derive(Debug, Default)]
pub struct FrameRepeatDetector {
    prev: [Option<u64>; 2],
    pub frames: u64,
    pub same: u64,
    pub back: u64,
}

impl FrameRepeatDetector {
    /// Cheap content fingerprint of a luma plane (samples every 61st byte).
    pub fn fingerprint(y: &[u8]) -> u64 {
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        for b in y.iter().step_by(61) {
            h ^= u64::from(*b);
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
        h
    }

    pub fn push(&mut self, fingerprint: u64) {
        self.frames += 1;
        match self.prev {
            [Some(p1), _] if p1 == fingerprint => self.same += 1,
            [_, Some(p2)] if p2 == fingerprint => self.back += 1,
            _ => {}
        }
        self.prev = [Some(fingerprint), self.prev[0]];
    }

    /// Returns `(frames, same, back)` since the last call and resets the counters.
    pub fn take(&mut self) -> (u64, u64, u64) {
        let out = (self.frames, self.same, self.back);
        self.frames = 0;
        self.same = 0;
        self.back = 0;
        out
    }
}

#[cfg(test)]
mod repeat_detector_tests {
    use super::FrameRepeatDetector;

    #[test]
    fn counts_static_and_stale_frames() {
        let mut d = FrameRepeatDetector::default();
        for h in [1, 2, 3, 3, 4, 3, 4, 5] {
            d.push(h);
        }
        // 3,3 -> same; 4,3 (3 two back) -> back; 3,4 (4 two back) -> back.
        assert_eq!(d.take(), (8, 1, 2));
        assert_eq!(d.take(), (0, 0, 0));
    }

    #[test]
    fn fingerprint_changes_with_content() {
        let a = vec![0u8; 4096];
        let mut b = a.clone();
        b[61 * 3] = 9;
        assert_ne!(FrameRepeatDetector::fingerprint(&a), FrameRepeatDetector::fingerprint(&b));
    }
}
