//! Panic-free Linux screen capture: xdg-desktop-portal ScreenCast + PipeWire.
//!
//! Flow (all on the dedicated capture thread):
//! 1. Session D-Bus → `org.freedesktop.portal.ScreenCast`:
//!    `CreateSession` → `SelectSources` → `Start` (user picks a source in the
//!    OS dialog) → `OpenPipeWireRemote` (fd to the *portal's* PipeWire remote,
//!    which is the only remote where the granted node is visible; connecting
//!    to the default daemon socket yields "target not found").
//! 2. PipeWire: `Context::connect_fd(fd)` → input `Stream` connected to the
//!    portal node id, negotiating packed RGB formats with SHM buffers.
//! 3. Each buffer is paced to the requested fps ([`FramePacer`]), scaled + converted to
//!    I420 and sent on the frame channel. Every 5 s a `native capture stats` line (same
//!    fields as Windows) says what PipeWire delivered and what reached the encoder.
//!
//! Every failure (portal missing, user cancelled, PipeWire error) is returned
//! as `Err`, never a panic, so a broken/cancelled screen share can never take
//! down the process (and with it the voice session). Callbacks invoked from C
//! additionally run inside `catch_unwind`, because unwinding across the FFI
//! boundary would abort the process.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::os::fd::{FromRawFd, IntoRawFd, OwnedFd};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::rc::Rc;
use std::sync::{
    atomic::{AtomicBool, AtomicU32, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, bail, Result};
use dbus::arg::{PropMap, RefArg, Variant};
use dbus::blocking::stdintf::org_freedesktop_dbus::Properties;
use dbus::blocking::{Connection, Proxy};
use dbus::message::MatchRule;
use pipewire as pw;
use pw::spa::param::format::{FormatProperties, MediaSubtype, MediaType};
use pw::spa::buffer::DataType;
use pw::spa::param::video::{VideoFormat, VideoInfoRaw};
use pw::spa::param::ParamType;
use pw::spa::pod::Pod;
use pw::spa::utils::{Direction, SpaTypes};
use pw::stream::{StreamFlags, StreamRef, StreamState};
use tokio::sync::mpsc;
use tracing::{debug, info, warn};

use super::pacing::{CaptureCounters, FramePacer, CAPTURE_STATS_INTERVAL};
use super::{
    fit_target_dimensions, packed_rgb_to_i420_scaled, packed_rgb_to_i420_scaled_simd, CaptureConfig,
    CapturedI420Frame, PixelLayout,
};

const PORTAL_BUS_NAME: &str = "org.freedesktop.portal.Desktop";
const PORTAL_OBJECT_PATH: &str = "/org/freedesktop/portal/desktop";
const SCREENCAST_IFACE: &str = "org.freedesktop.portal.ScreenCast";
const REQUEST_IFACE: &str = "org.freedesktop.portal.Request";
const SESSION_IFACE: &str = "org.freedesktop.portal.Session";

/// Timeout for plain (non-interactive) D-Bus method calls.
const DBUS_CALL_TIMEOUT: Duration = Duration::from_secs(10);
/// Whole portal negotiation budget, including the user picking a source.
/// Together with [`STREAM_CONNECT_TIMEOUT`] it stays below the 65 s
/// UI/bridge timeout for `start_screen_share`, so the UI gets a real error.
const PORTAL_TOTAL_TIMEOUT: Duration = Duration::from_secs(58);
/// Time allowed for the PipeWire stream to connect after the portal grant.
const STREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Main-loop iteration granularity (also bounds stop latency).
const LOOP_TICK: Duration = Duration::from_millis(50);

/// Portal source type bitmask: MONITOR | WINDOW | VIRTUAL.
const SOURCE_TYPES_ALL: u32 = 1 | 2 | 4;
const CURSOR_MODE_HIDDEN: u32 = 1;
const CURSOR_MODE_EMBEDDED: u32 = 2;

static TOKEN_COUNTER: AtomicU32 = AtomicU32::new(0);

// ---------------------------------------------------------------------------
// Public entry points (used by capture.rs)
// ---------------------------------------------------------------------------

/// Returns `true` when a ScreenCast portal is reachable on the session bus.
pub(super) fn is_supported() -> bool {
    let Ok(conn) = Connection::new_session() else {
        return false;
    };
    let proxy = conn.with_proxy(PORTAL_BUS_NAME, PORTAL_OBJECT_PATH, Duration::from_secs(3));
    proxy.get::<u32>(SCREENCAST_IFACE, "version").is_ok()
}

/// Runs the full portal + PipeWire capture until `running` is cleared.
///
/// `ready_tx` receives `Ok(())` once frames can flow; any error before that is
/// returned (the caller forwards it over `ready_tx`).
pub(super) fn run_capture_thread(
    config: CaptureConfig,
    frame_tx: mpsc::Sender<CapturedI420Frame>,
    running: Arc<AtomicBool>,
    ready_tx: &std::sync::mpsc::Sender<Result<()>>,
) -> Result<()> {
    let deadline = Instant::now() + PORTAL_TOTAL_TIMEOUT;
    let portal = Portal::connect()?;
    log_session_environment(portal.get_u32_property("version"));
    let session = portal.create_session(deadline)?;
    // From here on the session must be closed whatever happens.
    let result = (|| {
        portal.select_sources(&session, config.show_cursor, deadline, &running)?;
        let node_id = portal.start(&session, deadline, &running)?;
        let fd = portal.open_pipewire_remote(&session)?;
        info!(node_id, "Screen-cast portal granted a PipeWire stream");
        run_pipewire(config, node_id, fd, frame_tx, &running, ready_tx)
    })();
    portal.close_session(&session);
    result
}

/// Which compositor answers the portal: KDE/GNOME desktop vs. gamescope (Steam Deck
/// Game Mode), Wayland vs. X11. The negotiated fps and buffer type depend on it.
fn log_session_environment(portal_version: Option<u32>) {
    let var = |name: &str| std::env::var(name).unwrap_or_default();
    info!(
        desktop = %var("XDG_CURRENT_DESKTOP"),
        session_type = %var("XDG_SESSION_TYPE"),
        gamescope = std::env::var_os("GAMESCOPE_WAYLAND_DISPLAY").is_some(),
        steam_deck_env = %var("SteamDeck"),
        portal_version = portal_version.unwrap_or(0),
        "Screen-cast session environment"
    );
}

// ---------------------------------------------------------------------------
// xdg-desktop-portal (D-Bus)
// ---------------------------------------------------------------------------

/// `(request object path, response code, results)` captured from `Request::Response`.
type PortalResponse = (String, u32, PropMap);

struct Portal {
    conn: Connection,
    responses: Arc<Mutex<Vec<PortalResponse>>>,
}

impl Portal {
    fn connect() -> Result<Self> {
        let conn = Connection::new_session()
            .map_err(|e| anyhow!("Cannot connect to the session D-Bus: {e}"))?;

        // Subscribe to *all* Request::Response signals up front and match them
        // by object path later. This avoids the classic race where the portal
        // answers before a path-specific match rule has been installed.
        let responses: Arc<Mutex<Vec<PortalResponse>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&responses);
        let rule = MatchRule::new_signal(REQUEST_IFACE, "Response");
        conn.add_match(rule, move |(code, results): (u32, PropMap), _conn, msg| {
            if let Some(path) = msg.path() {
                if let Ok(mut guard) = sink.lock() {
                    guard.push((path.to_string(), code, results));
                }
            }
            true
        })
        .map_err(|e| anyhow!("Cannot subscribe to portal responses: {e}"))?;

        let portal = Self { conn, responses };
        // Fail early with a clear message when no ScreenCast portal exists.
        portal
            .proxy(PORTAL_OBJECT_PATH)
            .get::<u32>(SCREENCAST_IFACE, "version")
            .map_err(|e| {
                anyhow!("xdg-desktop-portal ScreenCast interface is unavailable: {e}")
            })?;
        Ok(portal)
    }

    fn proxy<'a>(&'a self, path: &'a str) -> Proxy<'a, &'a Connection> {
        self.conn.with_proxy(PORTAL_BUS_NAME, path, DBUS_CALL_TIMEOUT)
    }

    fn get_u32_property(&self, name: &str) -> Option<u32> {
        self.proxy(PORTAL_OBJECT_PATH)
            .get::<u32>(SCREENCAST_IFACE, name)
            .map_err(|e| debug!(property = name, error = %e, "Portal property unavailable"))
            .ok()
    }

    fn new_token() -> String {
        let n = TOKEN_COUNTER.fetch_add(1, Ordering::Relaxed);
        format!("discord2_{}_{n}", std::process::id())
    }

    fn base_options(token: &str) -> PropMap {
        let mut opts: PropMap = HashMap::new();
        opts.insert("handle_token".into(), Variant(Box::new(token.to_string())));
        opts
    }

    /// Blocks until the `Response` for `request_path` arrives or `deadline` passes.
    fn wait_response(
        &self,
        request_path: &str,
        step: &str,
        deadline: Instant,
        running: &AtomicBool,
    ) -> Result<PropMap> {
        loop {
            if let Some((code, results)) = self.take_response(request_path) {
                return match code {
                    0 => Ok(results),
                    1 => Err(anyhow!("Screen share cancelled by the user ({step})")),
                    2 => Err(anyhow!(
                        "Screen share portal ended the interaction ({step}); \
                         no source was granted"
                    )),
                    other => Err(anyhow!("Screen share portal returned error code {other} ({step})")),
                };
            }
            if !running.load(Ordering::Relaxed) {
                self.close_request(request_path);
                bail!("Screen share start aborted ({step})");
            }
            let now = Instant::now();
            if now >= deadline {
                self.close_request(request_path);
                bail!("Timed out waiting for the screen share portal ({step}); no source was selected");
            }
            let wait = (deadline - now).min(Duration::from_millis(100));
            self.conn
                .process(wait)
                .map_err(|e| anyhow!("D-Bus error while waiting for the portal: {e}"))?;
        }
    }

    fn take_response(&self, request_path: &str) -> Option<(u32, PropMap)> {
        let mut guard = self.responses.lock().ok()?;
        let idx = guard.iter().position(|(p, _, _)| p == request_path)?;
        let (_, code, results) = guard.swap_remove(idx);
        Some((code, results))
    }

    fn close_request(&self, request_path: &str) {
        let _: Result<(), _> = self.proxy(request_path).method_call(REQUEST_IFACE, "Close", ());
    }

    fn create_session(&self, deadline: Instant) -> Result<dbus::Path<'static>> {
        let token = Self::new_token();
        let mut opts = Self::base_options(&token);
        opts.insert("session_handle_token".into(), Variant(Box::new(token.clone())));

        let (request,): (dbus::Path<'static>,) = self
            .proxy(PORTAL_OBJECT_PATH)
            .method_call(SCREENCAST_IFACE, "CreateSession", (opts,))
            .map_err(|e| anyhow!("Portal CreateSession failed: {e}"))?;

        let deadline = deadline.min(Instant::now() + DBUS_CALL_TIMEOUT);
        let always = AtomicBool::new(true);
        let results = self.wait_response(&request, "CreateSession", deadline, &always)?;
        let handle = results
            .get("session_handle")
            .and_then(|v| v.0.as_str().map(str::to_string))
            .ok_or_else(|| anyhow!("Portal CreateSession returned no session_handle"))?;
        dbus::Path::new(handle).map_err(|e| anyhow!("Portal returned an invalid session handle: {e}"))
    }

    fn select_sources(
        &self,
        session: &dbus::Path<'static>,
        show_cursor: bool,
        deadline: Instant,
        running: &AtomicBool,
    ) -> Result<()> {
        let token = Self::new_token();
        let mut opts = Self::base_options(&token);

        let types = self
            .get_u32_property("AvailableSourceTypes")
            .map(|t| t & SOURCE_TYPES_ALL)
            .filter(|t| *t != 0)
            .unwrap_or(1 | 2);
        opts.insert("types".into(), Variant(Box::new(types)));
        opts.insert("multiple".into(), Variant(Box::new(false)));
        if let Some(mode) = pick_cursor_mode(self.get_u32_property("AvailableCursorModes"), show_cursor) {
            opts.insert("cursor_mode".into(), Variant(Box::new(mode)));
        }

        let (request,): (dbus::Path<'static>,) = self
            .proxy(PORTAL_OBJECT_PATH)
            .method_call(SCREENCAST_IFACE, "SelectSources", (session.clone(), opts))
            .map_err(|e| anyhow!("Portal SelectSources failed: {e}"))?;
        self.wait_response(&request, "SelectSources", deadline, running)?;
        Ok(())
    }

    fn start(&self, session: &dbus::Path<'static>, deadline: Instant, running: &AtomicBool) -> Result<u32> {
        let token = Self::new_token();
        let opts = Self::base_options(&token);
        let (request,): (dbus::Path<'static>,) = self
            .proxy(PORTAL_OBJECT_PATH)
            .method_call(SCREENCAST_IFACE, "Start", (session.clone(), "", opts))
            .map_err(|e| anyhow!("Portal Start failed: {e}"))?;
        let results = self.wait_response(&request, "Start", deadline, running)?;
        results
            .get("streams")
            .and_then(first_stream_node_id)
            .ok_or_else(|| anyhow!("Screen share portal did not return any stream"))
    }

    fn open_pipewire_remote(&self, session: &dbus::Path<'static>) -> Result<OwnedFd> {
        let opts: PropMap = HashMap::new();
        let (fd,): (dbus::arg::OwnedFd,) = self
            .proxy(PORTAL_OBJECT_PATH)
            .method_call(SCREENCAST_IFACE, "OpenPipeWireRemote", (session.clone(), opts))
            .map_err(|e| anyhow!("Portal OpenPipeWireRemote failed: {e}"))?;
        let raw = fd.into_raw_fd();
        if raw < 0 {
            bail!("Portal OpenPipeWireRemote returned an invalid fd");
        }
        // SAFETY: `raw` was just released by dbus' owned fd wrapper, so we are
        // its sole owner and it is a valid open descriptor.
        Ok(unsafe { OwnedFd::from_raw_fd(raw) })
    }

    fn close_session(&self, session: &dbus::Path<'static>) {
        let res: Result<(), _> = self.proxy(session).method_call(SESSION_IFACE, "Close", ());
        if let Err(e) = res {
            debug!(error = %e, "Closing screen-cast portal session failed (already closed?)");
        }
    }
}

/// Chooses the portal cursor mode: embedded when requested and available,
/// hidden otherwise; `None` lets the portal use its default.
fn pick_cursor_mode(available: Option<u32>, show_cursor: bool) -> Option<u32> {
    let available = available?;
    let wanted = if show_cursor { CURSOR_MODE_EMBEDDED } else { CURSOR_MODE_HIDDEN };
    if available & wanted != 0 {
        Some(wanted)
    } else if available & CURSOR_MODE_HIDDEN != 0 {
        Some(CURSOR_MODE_HIDDEN)
    } else {
        None
    }
}

/// Extracts the PipeWire node id of the first stream from `a(ua{sv})`.
fn first_stream_node_id(streams: &Variant<Box<dyn RefArg>>) -> Option<u32> {
    let array = streams.as_iter()?.next()?;
    let first = array.as_iter()?.next()?;
    let node = first.as_iter()?.next()?.as_u64()?;
    u32::try_from(node).ok()
}

// ---------------------------------------------------------------------------
// PipeWire stream
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Connecting,
    Ready,
    Failed,
}

/// Per-stream state owned by the PipeWire listener (main-loop thread only).
struct StreamData {
    format: Option<(PixelLayout, u32, u32)>,
    frame_tx: mpsc::Sender<CapturedI420Frame>,
    max_w: u32,
    max_h: u32,
    resolution_cap: super::ResolutionCap,
    /// Requested fps (for the stats line).
    target_fps: u32,
    /// Admits frames at the requested fps. A plain "minimum interval since the last kept
    /// frame" (up to 2.6.1) keeps only every other frame of any source between 1x and
    /// 2x the target: a game at 50 fps shared at 30 gave 25 fps, 60 fps on a 90 Hz Steam
    /// Deck OLED gave 45. The pacer keeps a schedule instead, so it reaches the target.
    pacer: FramePacer,
    counters: CaptureCounters,
    /// Buffers PipeWire handed over that we could not read (DMA-BUF not mapped, corrupted
    /// or empty chunks, too short).
    unreadable: u64,
    /// Memory type of the last buffer (`MemFd` = shared memory, `DmaBuf` = GPU memory).
    buffer_type: Option<DataType>,
    /// Negotiated `framerate` and `maxFramerate` (num, denom); `0/1` = variable.
    framerate: (u32, u32),
    max_framerate: (u32, u32),
    dims: Option<(u32, u32, u32, u32)>,
    stats_at: Instant,
    consumer_gone: Rc<Cell<bool>>,
    repeats: crate::capture::FrameRepeatDetector,
}

fn layout_for(format: VideoFormat) -> Option<PixelLayout> {
    Some(match format {
        VideoFormat::BGRx | VideoFormat::BGRA => PixelLayout::BGRX,
        VideoFormat::RGBx | VideoFormat::RGBA => PixelLayout::RGBX,
        VideoFormat::xRGB | VideoFormat::ARGB => PixelLayout::XRGB,
        VideoFormat::xBGR | VideoFormat::ABGR => PixelLayout::XBGR,
        VideoFormat::RGB => PixelLayout::RGB,
        VideoFormat::BGR => PixelLayout::BGR,
        _ => return None,
    })
}

/// Bind libwebrtc's PipeWire dlopen stubs to the real `libpipewire-0.3.so.0`.
///
/// LiveKit's statically linked `libwebrtc.a` contains `pipewire_stubs.o`
/// (generated by Chromium's `generate_stubs.py`), which defines **weak**
/// `pw_init`, `pw_context_new`, `pw_context_connect_fd`, `pw_stream_*`,
/// `pw_loop_new`, `pw_core_disconnect`, `pw_properties_new_string`, … A
/// definition inside a linked object always beats the one exported by
/// `libpipewire-0.3.so`, so pipewire-rs' calls to those functions bind to
/// libwebrtc's stubs. Each stub just jumps through a static function pointer
/// (`pw_init_ptr`, …) that is only filled in by
/// `modules_portal::InitializePipewire(dlopen handle)`; libwebrtc calls it
/// solely from its own screen capturer, which we don't use. Without this the
/// very first `pw::init()` jumps to address 0 (SIGSEGV).
///
/// Passing the handle of the already `DT_NEEDED`-loaded libpipewire makes the
/// stubs forward to the same library instance that the non-stubbed `pw_*`
/// symbols (e.g. `pw_main_loop_new`) resolve to, so all global state is shared.
fn ensure_pipewire_stubs() -> Result<()> {
    use std::ffi::{c_char, c_int, c_void, CStr};
    use std::sync::OnceLock;

    extern "C" {
        fn dlopen(filename: *const c_char, flags: c_int) -> *mut c_void;
        fn dlerror() -> *mut c_char;
        #[link_name = "_ZN14modules_portal18InitializePipewireEPv"]
        fn webrtc_initialize_pipewire_stubs(module: *mut c_void);
        #[link_name = "_ZN14modules_portal21IsPipewireInitializedEv"]
        fn webrtc_is_pipewire_stubs_initialized() -> bool;
    }
    const RTLD_NOW: c_int = 0x2;
    const RTLD_GLOBAL: c_int = 0x100;

    static RESULT: OnceLock<std::result::Result<(), String>> = OnceLock::new();
    RESULT
        .get_or_init(|| unsafe {
            if webrtc_is_pipewire_stubs_initialized() {
                return Ok(());
            }
            let handle = dlopen(c"libpipewire-0.3.so.0".as_ptr(), RTLD_NOW | RTLD_GLOBAL);
            if handle.is_null() {
                let err = dlerror();
                let msg = if err.is_null() {
                    "unknown error".to_owned()
                } else {
                    CStr::from_ptr(err).to_string_lossy().into_owned()
                };
                return Err(format!("cannot load libpipewire-0.3.so.0: {msg}"));
            }
            // Intentionally never dlclose()d: the stubs keep pointers into it.
            webrtc_initialize_pipewire_stubs(handle);
            if webrtc_is_pipewire_stubs_initialized() {
                debug!("libwebrtc PipeWire stubs bound to libpipewire-0.3.so.0");
                Ok(())
            } else {
                Err("libpipewire-0.3.so.0 is missing symbols required by the PipeWire stubs \
                     (PipeWire too old?)"
                    .to_owned())
            }
        })
        .clone()
        .map_err(|e| anyhow!("PipeWire unavailable: {e}"))
}

fn run_pipewire(
    config: CaptureConfig,
    node_id: u32,
    fd: OwnedFd,
    frame_tx: mpsc::Sender<CapturedI420Frame>,
    running: &AtomicBool,
    ready_tx: &std::sync::mpsc::Sender<Result<()>>,
) -> Result<()> {
    ensure_pipewire_stubs()?;
    pw::init();

    let mainloop =
        pw::main_loop::MainLoop::new(None).map_err(|e| anyhow!("PipeWire main loop creation failed: {e}"))?;
    let context =
        pw::context::Context::new(&mainloop).map_err(|e| anyhow!("PipeWire context creation failed: {e}"))?;
    let core = context
        .connect_fd(fd, None)
        .map_err(|e| anyhow!("Cannot connect to the portal PipeWire remote: {e}"))?;

    let phase = Rc::new(Cell::new(Phase::Connecting));
    let error_msg: Rc<RefCell<Option<String>>> = Rc::new(RefCell::new(None));
    let consumer_gone = Rc::new(Cell::new(false));

    let _core_listener = {
        let phase = Rc::clone(&phase);
        let error_msg = Rc::clone(&error_msg);
        core.add_listener_local()
            .error(move |id, _seq, res, message| {
                warn!(id, res, error = message, "PipeWire core error");
                // Only fatal for the core object itself (id 0) or before we are ready.
                if id == 0 || phase.get() == Phase::Connecting {
                    if let Ok(mut slot) = error_msg.try_borrow_mut() {
                        slot.get_or_insert_with(|| format!("PipeWire error: {message} ({res})"));
                    }
                    phase.set(Phase::Failed);
                }
            })
            .register()
    };

    let stream = pw::stream::Stream::new(
        &core,
        "discord2-screen-capture",
        pw::properties::properties! {
            *pw::keys::MEDIA_TYPE => "Video",
            *pw::keys::MEDIA_CATEGORY => "Capture",
            *pw::keys::MEDIA_ROLE => "Screen",
        },
    )
    .map_err(|e| anyhow!("PipeWire stream creation failed: {e}"))?;

    let fps = config.fps.max(1);
    let data = StreamData {
        format: None,
        frame_tx,
        max_w: if config.width == 0 { u32::MAX } else { config.width },
        max_h: if config.height == 0 { u32::MAX } else { config.height },
        resolution_cap: config.resolution_cap.clone(),
        target_fps: fps,
        pacer: FramePacer::new(fps),
        counters: CaptureCounters::default(),
        unreadable: 0,
        buffer_type: None,
        framerate: (0, 1),
        max_framerate: (0, 1),
        dims: None,
        stats_at: Instant::now(),
        repeats: Default::default(),
        consumer_gone: Rc::clone(&consumer_gone),
    };

    let _listener = {
        let phase_state = Rc::clone(&phase);
        let error_state = Rc::clone(&error_msg);
        stream
            .add_local_listener_with_user_data(data)
            .state_changed(move |_stream, _data, old, new| {
                debug!(?old, ?new, "PipeWire stream state changed");
                match new {
                    StreamState::Error(msg) => {
                        if let Ok(mut slot) = error_state.try_borrow_mut() {
                            slot.get_or_insert_with(|| format!("PipeWire stream error: {msg}"));
                        }
                        phase_state.set(Phase::Failed);
                    }
                    StreamState::Paused | StreamState::Streaming => {
                        if phase_state.get() == Phase::Connecting {
                            phase_state.set(Phase::Ready);
                        }
                    }
                    StreamState::Unconnected => {
                        if phase_state.get() == Phase::Ready {
                            phase_state.set(Phase::Failed);
                        }
                    }
                    StreamState::Connecting => {}
                }
            })
            .param_changed(|_stream, data, id, param| {
                let _ = catch_unwind(AssertUnwindSafe(|| on_param_changed(data, id, param)));
            })
            .process(|stream, data| {
                if catch_unwind(AssertUnwindSafe(|| on_process(stream, data))).is_err() {
                    warn!("Recovered from a panic while processing a captured frame");
                }
            })
            .register()
            .map_err(|e| anyhow!("PipeWire stream listener registration failed: {e}"))?
    };

    // Preferred: also cap `maxFramerate` at the requested fps, so the compositor (KWin,
    // Mutter) renders and copies only the frames we keep; at 30 fps that halves its GPU
    // readbacks, which on a Steam Deck share the APU with the game. Fallback without it, in
    // case a producer rejects the range.
    let capped_pod = build_enum_format_pod(fps, true)?;
    let open_pod = build_enum_format_pod(fps, false)?;
    fn pod(bytes: &[u8]) -> Result<&Pod> {
        Pod::from_bytes(bytes).ok_or_else(|| anyhow!("Failed to build PipeWire format parameters"))
    }
    let mut params = [pod(&capped_pod)?, pod(&open_pod)?];

    stream
        .connect(
            Direction::Input,
            Some(node_id),
            StreamFlags::AUTOCONNECT | StreamFlags::MAP_BUFFERS,
            &mut params,
        )
        .map_err(|e| anyhow!("PipeWire stream connect to node {node_id} failed: {e}"))?;

    // Wait until the stream is actually linked to the portal node (or fails).
    let pw_loop = mainloop.loop_();
    let connect_deadline = Instant::now() + STREAM_CONNECT_TIMEOUT;
    while phase.get() == Phase::Connecting {
        if !running.load(Ordering::Relaxed) {
            let _ = stream.disconnect();
            bail!("Screen capture start aborted");
        }
        if Instant::now() >= connect_deadline {
            let _ = stream.disconnect();
            bail!("Timed out connecting to the screen-cast PipeWire stream (node {node_id})");
        }
        pw_loop.iterate(LOOP_TICK);
    }
    if phase.get() == Phase::Failed {
        let _ = stream.disconnect();
        let msg = error_msg.try_borrow().ok().and_then(|m| m.clone());
        bail!(msg.unwrap_or_else(|| "PipeWire screen-cast stream failed".to_string()));
    }

    info!(
        node_id,
        fps,
        max_width = config.width,
        max_height = config.height,
        "Native screen capture started (portal/PipeWire)"
    );
    let _ = ready_tx.send(Ok(()));

    while running.load(Ordering::Relaxed) {
        pw_loop.iterate(LOOP_TICK);
        if consumer_gone.get() {
            info!("Video frame consumer dropped; stopping capture");
            break;
        }
        if phase.get() == Phase::Failed {
            let msg = error_msg.try_borrow().ok().and_then(|m| m.clone());
            warn!(error = ?msg, "Screen-cast stream ended (source closed or portal revoked)");
            break;
        }
    }

    let _ = stream.disconnect();
    info!("Native screen capture stopped");
    Ok(())
}

/// `EnumFormat` for packed RGB at the requested fps. With `cap_max_framerate` it also asks
/// for `maxFramerate <= fps` (KWin and Mutter throttle their screencast to it).
fn build_enum_format_pod(fps: u32, cap_max_framerate: bool) -> Result<Vec<u8>> {
    let fps = fps.max(1);
    let mut obj = pw::spa::pod::object!(
        SpaTypes::ObjectParamFormat,
        ParamType::EnumFormat,
        pw::spa::pod::property!(FormatProperties::MediaType, Id, MediaType::Video),
        pw::spa::pod::property!(FormatProperties::MediaSubtype, Id, MediaSubtype::Raw),
        pw::spa::pod::property!(
            FormatProperties::VideoFormat,
            Choice,
            Enum,
            Id,
            VideoFormat::BGRx,
            VideoFormat::BGRx,
            VideoFormat::BGRA,
            VideoFormat::RGBx,
            VideoFormat::RGBA,
            VideoFormat::xRGB,
            VideoFormat::ARGB,
            VideoFormat::xBGR,
            VideoFormat::ABGR,
            VideoFormat::RGB,
            VideoFormat::BGR,
        ),
        pw::spa::pod::property!(
            FormatProperties::VideoSize,
            Choice,
            Range,
            Rectangle,
            pw::spa::utils::Rectangle { width: 1920, height: 1080 },
            pw::spa::utils::Rectangle { width: 1, height: 1 },
            pw::spa::utils::Rectangle { width: 8192, height: 8192 }
        ),
        pw::spa::pod::property!(
            FormatProperties::VideoFramerate,
            Choice,
            Range,
            Fraction,
            pw::spa::utils::Fraction { num: fps, denom: 1 },
            pw::spa::utils::Fraction { num: 0, denom: 1 },
            pw::spa::utils::Fraction { num: 1000, denom: 1 }
        ),
    );
    if cap_max_framerate {
        obj.properties.push(pw::spa::pod::property!(
            FormatProperties::VideoMaxFramerate,
            Choice,
            Range,
            Fraction,
            pw::spa::utils::Fraction { num: fps, denom: 1 },
            pw::spa::utils::Fraction { num: 1, denom: 1 },
            pw::spa::utils::Fraction { num: fps, denom: 1 }
        ));
    }
    let bytes = pw::spa::pod::serialize::PodSerializer::serialize(
        std::io::Cursor::new(Vec::new()),
        &pw::spa::pod::Value::Object(obj),
    )
    .map_err(|e| anyhow!("Failed to serialize PipeWire format pod: {e:?}"))?
    .0
    .into_inner();
    Ok(bytes)
}

fn on_param_changed(data: &mut StreamData, id: u32, param: Option<&Pod>) {
    let Some(param) = param else { return };
    if id != ParamType::Format.as_raw() {
        return;
    }
    let Ok((media_type, media_subtype)) = pw::spa::param::format_utils::parse_format(param) else {
        return;
    };
    if media_type != MediaType::Video || media_subtype != MediaSubtype::Raw {
        return;
    }
    let mut info = VideoInfoRaw::default();
    if let Err(e) = info.parse(param) {
        warn!(error = ?e, "Failed to parse negotiated PipeWire video format");
        data.format = None;
        return;
    }
    let size = info.size();
    let fr = info.framerate();
    let max_fr = info.max_framerate();
    data.framerate = (fr.num, fr.denom);
    data.max_framerate = (max_fr.num, max_fr.denom);
    match layout_for(info.format()) {
        Some(layout) => {
            info!(
                format = ?info.format(),
                width = size.width,
                height = size.height,
                framerate = %format!("{}/{}", fr.num, fr.denom),
                max_framerate = %format!("{}/{}", max_fr.num, max_fr.denom),
                requested_fps = data.target_fps,
                "Screen-cast video format negotiated"
            );
            data.format = Some((layout, size.width, size.height));
        }
        None => {
            warn!(format = ?info.format(), "Unsupported screen-cast pixel format; frames will be skipped");
            data.format = None;
        }
    }
}

fn on_process(stream: &StreamRef, data: &mut StreamData) {
    // Always dequeue so the compositor never starves; `Buffer` re-queues on drop.
    let Some(mut buffer) = stream.dequeue_buffer() else { return };
    let Some((layout, src_w, src_h)) = data.format else { return };
    if src_w == 0 || src_h == 0 {
        return;
    }

    let now = Instant::now();
    if now.duration_since(data.stats_at) >= CAPTURE_STATS_INTERVAL {
        log_capture_stats(data, now);
    }
    data.counters.delivered.fetch_add(1, Ordering::Relaxed);
    if !data.pacer.admit(now) {
        data.counters.paced_out.fetch_add(1, Ordering::Relaxed);
        return;
    }
    if data.frame_tx.is_closed() {
        data.consumer_gone.set(true);
        return;
    }
    if data.frame_tx.capacity() == 0 {
        let full = data.counters.channel_full.fetch_add(1, Ordering::Relaxed) + 1;
        if full % 120 == 1 {
            warn!(dropped = full, "Video capture channel full; dropping frames to avoid latency buildup");
        }
        return;
    }

    let datas = buffer.datas_mut();
    let Some(plane) = datas.first_mut() else { return };
    data.buffer_type = Some(plane.type_());
    if plane.as_raw().chunk.is_null() {
        data.unreadable += 1;
        return;
    }
    let chunk = plane.chunk();
    if chunk.flags().contains(pw::spa::buffer::ChunkFlags::CORRUPTED) || chunk.size() == 0 {
        data.unreadable += 1;
        return;
    }
    let offset = chunk.offset() as usize;
    let row_bytes = src_w as usize * layout.bytes_per_pixel;
    let stride = match usize::try_from(chunk.stride()) {
        Ok(s) if s >= row_bytes => s,
        _ => row_bytes,
    };
    // DMA-BUF buffers are not mapped (we don't advertise modifiers), so `data()` is None.
    let Some(bytes) = plane.data() else {
        data.unreadable += 1;
        return;
    };
    let needed = stride * (src_h as usize - 1) + row_bytes;
    let Some(pixels) = offset.checked_add(needed).and_then(|end| bytes.get(offset..end)) else {
        data.unreadable += 1;
        return;
    };

    let (cap_w, cap_h) = data.resolution_cap.bounds(data.max_w, data.max_h);
    let (dst_w, dst_h) = fit_target_dimensions(src_w, src_h, cap_w, cap_h);
    data.dims = Some((src_w, src_h, dst_w, dst_h));
    // libyuv needs whole rows (`stride * height`); fall back to the scalar path otherwise.
    let full_rows = offset
        .checked_add(stride * src_h as usize)
        .and_then(|end| bytes.get(offset..end));
    let simd = full_rows
        .and_then(|px| packed_rgb_to_i420_scaled_simd(px, src_w, src_h, stride, layout, dst_w, dst_h));
    let scalar = simd.is_none();
    let (y, u, v) = simd.unwrap_or_else(|| {
        packed_rgb_to_i420_scaled(pixels, src_w, src_h, stride, layout, dst_w, dst_h)
    });
    let converted = Instant::now();
    data.repeats.push(crate::capture::FrameRepeatDetector::fingerprint(&y));

    let timestamp_us = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_micros() as u64)
        .unwrap_or(0);
    let frame = CapturedI420Frame {
        width: dst_w,
        height: dst_h,
        y,
        u,
        v,
        timestamp_us,
    };
    match data.frame_tx.try_send(frame) {
        Ok(()) => {
            let convert = converted - now;
            data.counters.record_sent(convert, convert, scalar);
        }
        Err(mpsc::error::TrySendError::Full(_)) => {
            data.counters.channel_full.fetch_add(1, Ordering::Relaxed);
        }
        Err(mpsc::error::TrySendError::Closed(_)) => data.consumer_gone.set(true),
    }
}

/// The `native capture stats` line (same fields as Windows' `capture.rs`, plus what PipeWire
/// negotiated and the buffer memory type). `source_fps` = frames PipeWire delivered,
/// `sent_fps` = frames handed to the encoder.
fn log_capture_stats(data: &mut StreamData, now: Instant) {
    let report = data.counters.take_report(now.duration_since(data.stats_at));
    let (frames, same, back) = data.repeats.take();
    let (src_w, src_h, dst_w, dst_h) = data.dims.unwrap_or_default();
    let buffer = match data.buffer_type {
        Some(DataType::MemFd) => "MemFd",
        Some(DataType::MemPtr) => "MemPtr",
        Some(DataType::DmaBuf) => "DmaBuf",
        Some(_) => "other",
        None => "none",
    };
    let line = format!(
        "source_fps={:.1} sent_fps={:.1} target_fps={} paced_out={} channel_full={} \
         unreadable={} convert_ms_avg={:.1} convert_ms_max={:.1} scalar_conversions={} \
         src={}x{} dst={}x{} static={}/{} back={} buffer={} framerate={}/{} max_framerate={}/{}",
        report.source_fps,
        report.sent_fps,
        data.target_fps,
        report.paced_out,
        report.channel_full,
        data.unreadable,
        report.convert_ms_avg,
        report.convert_ms_max,
        report.scalar_conversions,
        src_w,
        src_h,
        dst_w,
        dst_h,
        same,
        frames,
        back,
        buffer,
        data.framerate.0,
        data.framerate.1,
        data.max_framerate.0,
        data.max_framerate.1,
    );
    if report.converter_overloaded {
        warn!(
            stats = %line,
            "native capture stats: the encoder cannot keep up; dropping frames (no backlog). \
             Lower the resolution/fps of the share"
        );
    } else {
        info!(stats = %line, "native capture stats");
    }
    data.unreadable = 0;
    data.stats_at = now;
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Regression: `pw_init`/`pw_loop_new`/`pw_context_new` bind to libwebrtc's
    /// weak dlopen stubs; without `ensure_pipewire_stubs` this jumps to NULL.
    /// Needs no running PipeWire daemon (no connection is made).
    #[test]
    fn pipewire_init_through_webrtc_stubs_does_not_crash() {
        ensure_pipewire_stubs().expect("bind PipeWire stubs");
        pw::init();
        let mainloop = pw::main_loop::MainLoop::new(None).expect("main loop");
        // Context creation may legitimately fail in minimal containers; it must not crash.
        let _ = pw::context::Context::new(&mainloop);
    }

    #[test]
    fn cursor_mode_prefers_requested_then_hidden() {
        assert_eq!(pick_cursor_mode(Some(1 | 2 | 4), true), Some(CURSOR_MODE_EMBEDDED));
        assert_eq!(pick_cursor_mode(Some(1 | 2 | 4), false), Some(CURSOR_MODE_HIDDEN));
        assert_eq!(pick_cursor_mode(Some(1), true), Some(CURSOR_MODE_HIDDEN));
        assert_eq!(pick_cursor_mode(Some(4), true), None);
        assert_eq!(pick_cursor_mode(None, true), None);
    }

    #[test]
    fn layout_mapping_covers_negotiated_formats() {
        for f in [
            VideoFormat::BGRx,
            VideoFormat::BGRA,
            VideoFormat::RGBx,
            VideoFormat::RGBA,
            VideoFormat::xRGB,
            VideoFormat::ARGB,
            VideoFormat::xBGR,
            VideoFormat::ABGR,
            VideoFormat::RGB,
            VideoFormat::BGR,
        ] {
            assert!(layout_for(f).is_some(), "{f:?}");
        }
        assert!(layout_for(VideoFormat::NV12).is_none());
    }

    #[test]
    fn enum_format_pod_serializes() {
        for cap in [true, false] {
            let bytes = build_enum_format_pod(60, cap).expect("pod");
            assert!(Pod::from_bytes(&bytes).is_some());
        }
    }

    fn max_framerate_of(bytes: &[u8]) -> Option<pw::spa::pod::Value> {
        use pw::spa::pod::{deserialize::PodDeserializer, Value};
        let (_, value) = PodDeserializer::deserialize_any_from(bytes).expect("deserialize");
        let Value::Object(obj) = value else { panic!("not an object") };
        obj.properties
            .into_iter()
            .find(|p| p.key == FormatProperties::VideoMaxFramerate.as_raw())
            .map(|p| p.value)
    }

    #[test]
    fn preferred_format_caps_max_framerate_at_the_requested_fps() {
        use pw::spa::pod::{ChoiceValue, Value};
        use pw::spa::utils::ChoiceEnum;
        let capped = build_enum_format_pod(30, true).unwrap();
        let Some(Value::Choice(ChoiceValue::Fraction(choice))) = max_framerate_of(&capped) else {
            panic!("maxFramerate missing from the preferred format");
        };
        let ChoiceEnum::Range { default, min, max } = choice.1 else { panic!("not a range") };
        assert_eq!((default.num, default.denom), (30, 1));
        assert_eq!((min.num, min.denom), (1, 1));
        assert_eq!((max.num, max.denom), (30, 1));
        // The fallback leaves it to the compositor.
        assert!(max_framerate_of(&build_enum_format_pod(30, false).unwrap()).is_none());
    }
}
