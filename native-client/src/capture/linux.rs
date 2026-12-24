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
//! 3. Each buffer is paced to the requested fps ([`FramePacer`]), debounced across live
//!    window resizes ([`OutputSizeDebouncer`]), scaled + converted to I420, stamped from
//!    PipeWire's `spa_meta_header.pts` ([`PtsClock`], monotonic fallback) and sent on the
//!    frame channel. Every 5 s a `native capture stats` line (same base fields as Windows,
//!    plus PipeWire delivery cadence, `pts` age/jitter, sequence gaps and MemFd throughput)
//!    says what PipeWire delivered and what reached the encoder.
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
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Result};
use dbus::arg::{PropMap, RefArg, Variant};
use dbus::blocking::stdintf::org_freedesktop_dbus::Properties;
use dbus::blocking::{Connection, Proxy};
use dbus::message::MatchRule;
use pipewire as pw;
use pw::spa::param::format::{FormatProperties, MediaSubtype, MediaType};
use pw::spa::param::video::{VideoFormat, VideoInfoRaw};
use pw::spa::param::ParamType;
use pw::spa::pod::Pod;
use pw::spa::utils::{Direction, SpaTypes};
use pw::stream::{StreamFlags, StreamRef, StreamState};
use tokio::sync::mpsc;
use tracing::{debug, info, warn};

use super::pacing::{
    CaptureCounters, DeliveryMetrics, FramePacer, OutputSizeDebouncer, PtsClock, ResizeOutcome,
    CAPTURE_STATS_INTERVAL,
};
use super::{
    fit_target_dimensions, packed_rgb_to_i420_scaled, packed_rgb_to_i420_scaled_simd, CaptureConfig,
    CaptureRestMode, CapturedI420Frame, PixelLayout,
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
/// `persist_mode` 2 = keep the permission until revoked (ScreenCast portal v4+): the next share
/// reuses the same screen without the dialog, with the `restore_token` that `Start` returns.
const PERSIST_MODE_PERSISTENT: u32 = 2;
const PERSIST_MIN_PORTAL_VERSION: u32 = 4;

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

        if let Some(token) = portal_restore_token(self.get_u32_property("version")) {
            opts.insert("persist_mode".into(), Variant(Box::new(PERSIST_MODE_PERSISTENT)));
            if !token.is_empty() {
                info!("Screen-cast portal: reusing the last source (restore token)");
                opts.insert("restore_token".into(), Variant(Box::new(token)));
            }
        }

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
        // Single-use: the portal hands a new token on every Start (only with persist_mode).
        if let Some(token) = results.get("restore_token").and_then(|v| v.0.as_str()) {
            restore_token_store::save(token);
        }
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

/// Token to send with `SelectSources` (`Some("")` = ask to persist but nothing saved yet), or
/// `None` when the portal is too old or `DISCORD2_PORTAL_PERSIST=0` turns it off.
fn portal_restore_token(portal_version: Option<u32>) -> Option<String> {
    if !restore_token_store::enabled() || portal_version.unwrap_or(0) < PERSIST_MIN_PORTAL_VERSION {
        return None;
    }
    Some(restore_token_store::load().unwrap_or_default())
}

/// Forgets the saved portal source: the next share shows the portal dialog again («Elegir otra»).
pub(super) fn forget_restore_token() {
    restore_token_store::forget();
}

/// The ScreenCast `restore_token`, kept in `$XDG_STATE_HOME/discord2/screencast-restore-token`
/// (mode 600). It only lets this app skip the dialog for the source the user already chose; the
/// grant can be revoked in the desktop's settings (KDE: Permisos de aplicaciones).
mod restore_token_store {
    use std::fs;
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    use std::path::PathBuf;
    use tracing::{debug, warn};

    const FILE_NAME: &str = "screencast-restore-token";
    const MAX_LEN: usize = 512;

    pub(super) fn enabled() -> bool {
        !matches!(
            std::env::var("DISCORD2_PORTAL_PERSIST").unwrap_or_default().to_ascii_lowercase().as_str(),
            "0" | "false" | "no"
        )
    }

    fn path() -> Option<PathBuf> {
        let base = std::env::var_os("XDG_STATE_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local").join("state")))?;
        Some(base.join("discord2").join(FILE_NAME))
    }

    /// A token is an opaque printable string; anything else in the file is ignored.
    pub(super) fn valid(token: &str) -> bool {
        !token.is_empty() && token.len() <= MAX_LEN && token.chars().all(|c| c.is_ascii_graphic())
    }

    pub(super) fn load() -> Option<String> {
        let token = fs::read_to_string(path()?).ok()?.trim().to_string();
        valid(&token).then_some(token)
    }

    pub(super) fn save(token: &str) {
        if !enabled() || !valid(token) {
            return;
        }
        let Some(path) = path() else { return };
        let write = || -> std::io::Result<()> {
            if let Some(dir) = path.parent() {
                fs::create_dir_all(dir)?;
            }
            let tmp = path.with_extension("tmp");
            let mut f = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
            f.write_all(token.as_bytes())?;
            f.set_permissions(fs::Permissions::from_mode(0o600))?;
            fs::rename(&tmp, &path)
        };
        match write() {
            Ok(()) => debug!("Screen-cast restore token saved"),
            Err(e) => warn!(error = %e, "Could not save the screen-cast restore token"),
        }
    }

    pub(super) fn forget() {
        if let Some(path) = path() {
            let _ = fs::remove_file(path);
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
    /// Live fps cap (N5): the pacer follows it on every buffer.
    fps_cap: super::CaptureFpsCap,
    /// Requested fps (for the stats line).
    target_fps: u32,
    /// Admits frames at the requested fps. A plain "minimum interval since the last kept
    /// frame" (up to 2.6.1) keeps only every other frame of any source between 1x and
    /// 2x the target: a game at 50 fps shared at 30 gave 25 fps, 60 fps on a 90 Hz Steam
    /// Deck OLED gave 45. The pacer keeps a schedule instead, so it reaches the target.
    pacer: FramePacer,
    /// Maps PipeWire `spa_meta_header.pts` onto the monotonic capture clock (E5).
    pts_clock: PtsClock,
    /// Debounces live window resizes so dragging a border does not reconfigure the encoder
    /// on every frame (E4).
    size_debouncer: OutputSizeDebouncer,
    /// Per-interval cadence, `pts` age/jitter, upstream drop and MemFd bandwidth metrics (E3).
    delivery: DeliveryMetrics,
    counters: CaptureCounters,
    /// Buffers PipeWire handed over that we could not read (DMA-BUF not mapped, corrupted
    /// or empty chunks, too short).
    unreadable: u64,
    /// Memory type of the last buffer (`SPA_DATA_MemFd`, `SPA_DATA_MemPtr`, `SPA_DATA_DmaBuf`).
    buffer_type: Option<u32>,
    /// Negotiated `framerate` and `maxFramerate` (num, denom); `0/1` = variable.
    framerate: (u32, u32),
    max_framerate: (u32, u32),
    dims: Option<(u32, u32, u32, u32)>,
    /// Set by the main loop while no simulcast layer is active (T2): buffers that still
    /// arrive are returned unconverted.
    resting: Rc<Cell<bool>>,
    /// Set by the main loop when a rest ends: the next buffer restarts the stats window
    /// and the pacer instead of averaging the rest into them.
    resumed: Rc<Cell<bool>>,
    /// Buffers returned unconverted while resting (stats line `rested=`).
    rested: u64,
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
    let resting = Rc::new(Cell::new(false));
    let resumed = Rc::new(Cell::new(false));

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
        fps_cap: config.fps_cap.clone(),
        target_fps: fps,
        pacer: FramePacer::new(fps),
        pts_clock: PtsClock::default(),
        size_debouncer: OutputSizeDebouncer::default(),
        delivery: DeliveryMetrics::new(fps),
        counters: CaptureCounters::default(),
        unreadable: 0,
        buffer_type: None,
        framerate: (0, 1),
        max_framerate: (0, 1),
        dims: None,
        resting: Rc::clone(&resting),
        resumed: Rc::clone(&resumed),
        rested: 0,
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
            .param_changed(|stream, data, id, param| {
                let _ = catch_unwind(AssertUnwindSafe(|| on_param_changed(stream, data, id, param)));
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

    // Rest while nobody watches (T2): with no simulcast layer active nothing is encoded,
    // so converting frames is wasted work. `Pause` also deactivates the stream, so the
    // compositor stops capturing and copying the screen to shared memory.
    let rest_mode = CaptureRestMode::from_env();
    let mut rest_started: Option<Instant> = None;
    let mut stream_paused = false;
    // N5: a lasting fps cap is also asked of the compositor (`maxFramerate`), so it stops
    // rendering and copying the frames the pacer would drop.
    let mut renegotiation = (std::env::var(FPS_RENEGOTIATE_ENV).as_deref() != Ok("0"))
        .then(|| FpsRenegotiation::new(fps));

    while running.load(Ordering::Relaxed) {
        pw_loop.iterate(LOOP_TICK);
        if let Some(reneg) = renegotiation.as_mut() {
            if let Some(new_fps) = reneg.poll(config.fps_cap.effective(fps), Instant::now()) {
                let pods = build_enum_format_pod(new_fps, true)
                    .and_then(|capped| Ok((capped, build_enum_format_pod(new_fps, false)?)));
                let result = pods.and_then(|(capped, open)| {
                    let mut params = [pod(&capped)?, pod(&open)?];
                    stream
                        .update_params(&mut params)
                        .map_err(|e| anyhow!("pw_stream_update_params: {e}"))
                });
                match result {
                    Ok(()) => info!(fps = new_fps, requested_fps = fps, "PipeWire maxFramerate renegotiated to the fps cap"),
                    Err(e) => {
                        warn!(error = %e, "Could not renegotiate PipeWire maxFramerate; only the pacer limits fps");
                        renegotiation = None;
                    }
                }
            }
        }
        let want_rest = rest_mode != CaptureRestMode::Off && config.rest.is_resting();
        match (want_rest, rest_started) {
            (true, None) => {
                rest_started = Some(Instant::now());
                resting.set(true);
                if rest_mode == CaptureRestMode::Pause {
                    match stream.set_active(false) {
                        Ok(()) => stream_paused = true,
                        Err(e) => warn!(error = %e, "capture rest: could not pause the PipeWire stream; only skipping conversion"),
                    }
                }
                info!(mode = ?rest_mode, stream_paused, "capture rest: on (no simulcast layer active)");
            }
            (false, Some(since)) => {
                rest_started = None;
                if stream_paused {
                    if let Err(e) = stream.set_active(true) {
                        warn!(error = %e, "capture rest: could not resume the PipeWire stream");
                    }
                    stream_paused = false;
                }
                resting.set(false);
                resumed.set(true);
                info!(
                    rested_s = format!("{:.1}", since.elapsed().as_secs_f64()),
                    "capture rest: off (a viewer needs frames again)"
                );
            }
            _ => {}
        }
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

/// Set to `0` to keep the negotiated `maxFramerate` when the fps cap changes (the pacer
/// still applies the cap), in case a compositor misbehaves on renegotiation.
const FPS_RENEGOTIATE_ENV: &str = "DISCORD2_CAPTURE_FPS_RENEGOTIATE";
/// A lower fps cap must hold this long before the stream is renegotiated.
const FPS_RENEGOTIATE_AFTER: Duration = Duration::from_secs(3);

/// When to renegotiate `maxFramerate` after the fps cap moves (N5). A higher cap (a
/// viewer wants the 60 fps layer again) applies at once; a lower one waits until it has
/// held for [`FPS_RENEGOTIATE_AFTER`], so a flapping cap never renegotiates in a loop.
#[derive(Debug)]
struct FpsRenegotiation {
    applied: u32,
    pending: Option<(u32, Instant)>,
}

impl FpsRenegotiation {
    fn new(fps: u32) -> Self {
        Self { applied: fps, pending: None }
    }

    /// The fps to renegotiate to now, if any.
    fn poll(&mut self, wanted: u32, now: Instant) -> Option<u32> {
        if wanted == self.applied {
            self.pending = None;
            return None;
        }
        if wanted > self.applied {
            self.applied = wanted;
            self.pending = None;
            return Some(wanted);
        }
        match self.pending {
            Some((w, since)) if w == wanted => {
                if now.duration_since(since) < FPS_RENEGOTIATE_AFTER {
                    return None;
                }
                self.applied = wanted;
                self.pending = None;
                Some(wanted)
            }
            _ => {
                self.pending = Some((wanted, now));
                None
            }
        }
    }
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

/// `SPA_PARAM_Meta` requesting `SPA_META_Header` (`pts`, `seq`, `flags`) on every buffer.
/// Compositors that don't expose header metadata simply negotiate an empty meta set and
/// [`PtsClock`] falls back to `monotonic_timestamp_us`.
// TODO(verificar-compilación): confirm `pw::spa::sys::{SPA_TYPE_OBJECT_ParamMeta,
// SPA_PARAM_Meta, SPA_PARAM_META_type, SPA_PARAM_META_size, SPA_META_Header,
// spa_meta_header}`, `pw::spa::pod::{Object, Property, PropertyFlags, Value}` and
// `pw::spa::utils::Id` against pipewire 0.8.0 / libspa 0.8.0.
fn build_meta_header_pod() -> Result<Vec<u8>> {
    let obj = pw::spa::pod::Object {
        type_: pw::spa::sys::SPA_TYPE_OBJECT_ParamMeta,
        id: pw::spa::sys::SPA_PARAM_Meta,
        properties: vec![
            pw::spa::pod::Property {
                key: pw::spa::sys::SPA_PARAM_META_type,
                flags: pw::spa::pod::PropertyFlags::empty(),
                value: pw::spa::pod::Value::Id(pw::spa::utils::Id(
                    pw::spa::sys::SPA_META_Header,
                )),
            },
            pw::spa::pod::Property {
                key: pw::spa::sys::SPA_PARAM_META_size,
                flags: pw::spa::pod::PropertyFlags::empty(),
                value: pw::spa::pod::Value::Int(
                    std::mem::size_of::<pw::spa::sys::spa_meta_header>() as i32,
                ),
            },
        ],
    };
    let bytes = pw::spa::pod::serialize::PodSerializer::serialize(
        std::io::Cursor::new(Vec::new()),
        &pw::spa::pod::Value::Object(obj),
    )
    .map_err(|e| anyhow!("Failed to serialize PipeWire meta header pod: {e:?}"))?
    .0
    .into_inner();
    Ok(bytes)
}

fn buffer_type_label(raw: u32) -> &'static str {
    match raw {
        pw::spa::sys::SPA_DATA_MemFd => "MemFd",
        pw::spa::sys::SPA_DATA_MemPtr => "MemPtr",
        pw::spa::sys::SPA_DATA_DmaBuf => "DmaBuf",
        _ => "other",
    }
}

/// Maps a PipeWire `spa_data` plane to a byte slice tied to the plane's lifetime.
/// DMA-BUF buffers are not mapped (we don't advertise modifiers), so `plane.data` is null.
fn plane_bytes(plane: &pw::spa::sys::spa_data) -> Option<&[u8]> {
    if plane.data.is_null() {
        return None;
    }
    // SAFETY: with `StreamFlags::MAP_BUFFERS`, PipeWire maps `plane.maxsize` bytes
    // at `plane.data` for the lifetime of the dequeued buffer (`plane`).
    Some(unsafe { std::slice::from_raw_parts(plane.data.cast::<u8>(), plane.maxsize as usize) })
}

/// Finds `SPA_META_Header` inside a raw `spa_buffer`'s metadata array.
// TODO(verificar-compilación): confirm `spa_buffer::{n_metas, metas}`, `spa_meta::{type_,
// size, data}` and `spa_meta_header` layout in libspa-sys 0.8.0.
fn extract_header_meta(spa: &pw::spa::sys::spa_buffer) -> Option<pw::spa::sys::spa_meta_header> {
    if spa.n_metas == 0 || spa.metas.is_null() {
        return None;
    }
    // SAFETY: `spa.metas` points to `spa.n_metas` entries valid for the lifetime of `spa`.
    let metas = unsafe { std::slice::from_raw_parts(spa.metas, spa.n_metas as usize) };
    for meta in metas {
        if meta.type_ == pw::spa::sys::SPA_META_Header
            && !meta.data.is_null()
            && (meta.size as usize) >= std::mem::size_of::<pw::spa::sys::spa_meta_header>()
        {
            // SAFETY: `meta.data` holds at least `size_of::<spa_meta_header>()` bytes.
            return Some(unsafe {
                std::ptr::read_unaligned(meta.data.cast::<pw::spa::sys::spa_meta_header>())
            });
        }
    }
    None
}

/// RAII wrapper around a raw `pw_buffer` dequeued from a PipeWire stream so it is always
/// re-queued on drop (including early returns and unwinds) while exposing `spa_buffer.metas`,
/// which `pipewire` 0.8.0's `Buffer` wrapper does not surface.
// TODO(verificar-compilación): confirm `StreamRef::dequeue_raw_buffer`,
// `StreamRef::queue_raw_buffer` and `pw::sys::pw_buffer` against pipewire 0.8.0.
struct RawPwBuffer<'s> {
    stream: &'s StreamRef,
    raw: *mut pw::sys::pw_buffer,
}

impl<'s> RawPwBuffer<'s> {
    fn dequeue(stream: &'s StreamRef) -> Option<Self> {
        // SAFETY: called inside PipeWire's `process` callback on a live stream.
        let raw = unsafe { stream.dequeue_raw_buffer() };
        if raw.is_null() {
            None
        } else {
            Some(Self { stream, raw })
        }
    }

    fn spa_buffer(&self) -> Option<&pw::spa::sys::spa_buffer> {
        // SAFETY: `self.raw` is non-null and owned until `Drop` re-queues it.
        let spa = unsafe { (*self.raw).buffer };
        unsafe { spa.as_ref() }
    }

    fn header_meta(&self) -> Option<pw::spa::sys::spa_meta_header> {
        extract_header_meta(self.spa_buffer()?)
    }

    fn first_plane(&self) -> Option<&pw::spa::sys::spa_data> {
        let spa = self.spa_buffer()?;
        if spa.n_datas == 0 || spa.datas.is_null() {
            return None;
        }
        // SAFETY: `spa.datas` holds `spa.n_datas >= 1` entries owned by this buffer.
        unsafe { spa.datas.as_ref() }
    }
}

impl Drop for RawPwBuffer<'_> {
    fn drop(&mut self) {
        // SAFETY: `self.raw` was dequeued from `self.stream` and is re-queued once here.
        unsafe {
            let _ = self.stream.queue_raw_buffer(self.raw);
        }
    }
}

/// Current `CLOCK_MONOTONIC` timestamp in nanoseconds, matching PipeWire's graph clock
/// so we can measure `pts -> on_process` delivery age (E3 readback latency metric).
#[cfg(target_pointer_width = "64")]
fn clock_monotonic_ns() -> Option<i64> {
    use std::ffi::{c_int, c_long};

    #[repr(C)]
    struct Timespec {
        tv_sec: c_long,
        tv_nsec: c_long,
    }
    const CLOCK_MONOTONIC: c_int = 1;

    extern "C" {
        fn clock_gettime(clk_id: c_int, tp: *mut Timespec) -> c_int;
    }

    let mut ts = Timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: `ts` is a valid writable `timespec` on 64-bit Linux targets.
    if unsafe { clock_gettime(CLOCK_MONOTONIC, &mut ts) } != 0 {
        return None;
    }
    (ts.tv_sec as i64)
        .checked_mul(1_000_000_000)
        .and_then(|s| s.checked_add(ts.tv_nsec as i64))
}

#[cfg(not(target_pointer_width = "64"))]
fn clock_monotonic_ns() -> Option<i64> {
    None
}

fn on_param_changed(stream: &StreamRef, data: &mut StreamData, id: u32, param: Option<&Pod>) {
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
            // Request `SPA_META_Header` (`pts`, `seq`) for the buffers about to be negotiated.
            // TODO(verificar-compilación): confirm `StreamRef::update_params(&mut [&Pod])` in pipewire 0.8.0.
            match build_meta_header_pod() {
                Ok(meta_bytes) => {
                    if let Some(meta_pod) = Pod::from_bytes(&meta_bytes) {
                        let mut params = [meta_pod];
                        if let Err(e) = stream.update_params(&mut params) {
                            debug!(error = %e, "Failed to advertise SPA_META_Header on PipeWire stream");
                        }
                    }
                }
                Err(e) => debug!(error = %e, "Failed to build SPA_META_Header pod"),
            }
        }
        None => {
            warn!(format = ?info.format(), "Unsupported screen-cast pixel format; frames will be skipped");
            data.format = None;
        }
    }
}

fn on_process(stream: &StreamRef, data: &mut StreamData) {
    // Always dequeue so the compositor never starves; `RawPwBuffer` re-queues on drop.
    let Some(buffer) = RawPwBuffer::dequeue(stream) else { return };
    let now = Instant::now();
    let mono_now_ns = clock_monotonic_ns();
    let Some((layout, src_w, src_h)) = data.format else { return };
    if src_w == 0 || src_h == 0 {
        return;
    }

    if now.duration_since(data.stats_at) >= CAPTURE_STATS_INTERVAL {
        log_capture_stats(data, now);
    }

    let header = buffer.header_meta();
    let valid_header = header.filter(|h| {
        h.flags & (pw::spa::sys::SPA_META_HEADER_FLAG_CORRUPTED as u32) == 0
    });
    let header_corrupted = header.is_some() && valid_header.is_none();
    let header_discont = valid_header.is_some_and(|h| {
        h.flags & (pw::spa::sys::SPA_META_HEADER_FLAG_DISCONT as u32) != 0
    });
    let pts_ns = valid_header.map(|h| h.pts);
    let seq = valid_header.map(|h| h.seq);

    let frame_bytes = if header_corrupted {
        0
    } else {
        u64::from(src_w)
            .saturating_mul(u64::from(src_h))
            .saturating_mul(layout.bytes_per_pixel as u64)
    };
    data.delivery
        .record_delivery(now, frame_bytes, pts_ns, mono_now_ns, seq, header_discont);
    data.counters.delivered.fetch_add(1, Ordering::Relaxed);
    if data.resting.get() {
        data.rested += 1;
        return;
    }
    if data.resumed.replace(false) {
        // Start a fresh stats window and schedule after a rest (T2).
        let _ = data.counters.take_report(now.duration_since(data.stats_at));
        let _ = data.delivery.take_summary(now.duration_since(data.stats_at));
        let _ = data.repeats.take();
        data.rested = 0;
        data.unreadable = 0;
        data.stats_at = now;
        data.pacer = FramePacer::new(data.target_fps);
    }
    data.pacer.set_fps(data.fps_cap.effective(data.target_fps));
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

    let Some(plane) = buffer.first_plane() else { return };
    data.buffer_type = Some(plane.type_);
    if header_corrupted {
        data.unreadable += 1;
        return;
    }
    // SAFETY: `plane.chunk` belongs to this dequeued buffer.
    let Some(chunk) = (unsafe { plane.chunk.as_ref() }) else {
        data.unreadable += 1;
        return;
    };
    if (chunk.flags as u32) & (pw::spa::sys::SPA_CHUNK_FLAG_CORRUPTED as u32) != 0
        || chunk.size == 0
    {
        data.unreadable += 1;
        return;
    }
    let offset = chunk.offset as usize;
    let row_bytes = src_w as usize * layout.bytes_per_pixel;
    let stride = match usize::try_from(chunk.stride) {
        Ok(s) if s >= row_bytes => s,
        _ => row_bytes,
    };
    // DMA-BUF buffers are not mapped (we don't advertise modifiers), so `plane_bytes` is None.
    let Some(bytes) = plane_bytes(plane) else {
        data.unreadable += 1;
        return;
    };
    let Some(needed) = stride
        .checked_mul(src_h as usize - 1)
        .and_then(|v| v.checked_add(row_bytes))
    else {
        data.unreadable += 1;
        return;
    };
    let Some(pixels) = offset.checked_add(needed).and_then(|end| bytes.get(offset..end)) else {
        data.unreadable += 1;
        return;
    };

    let cap = data.resolution_cap.bounds(data.max_w, data.max_h);
    let desired = fit_target_dimensions(src_w, src_h, cap.0, cap.1);
    let ((dst_w, dst_h), resize_outcome) = data.size_debouncer.resolve(desired, cap, now);
    data.delivery.record_resize(resize_outcome);
    if resize_outcome == ResizeOutcome::Applied {
        info!(src_w, src_h, dst_w, dst_h, "Screen-cast output size changed");
    }
    data.dims = Some((src_w, src_h, dst_w, dst_h));

    let convert_start = Instant::now();
    // libyuv needs whole rows (`stride * height`); fall back to the scalar path otherwise.
    let full_rows = stride
        .checked_mul(src_h as usize)
        .and_then(|len| offset.checked_add(len))
        .and_then(|end| bytes.get(offset..end));
    let simd = full_rows
        .and_then(|px| packed_rgb_to_i420_scaled_simd(px, src_w, src_h, stride, layout, dst_w, dst_h));
    let scalar = simd.is_none();
    let (y, u, v) = simd.unwrap_or_else(|| {
        packed_rgb_to_i420_scaled(pixels, src_w, src_h, stride, layout, dst_w, dst_h)
    });
    let converted = Instant::now();
    data.repeats.push(crate::capture::FrameRepeatDetector::fingerprint(&y));

    let (timestamp_us, ts_source) = data.pts_clock.resolve(pts_ns, header_discont, now);
    let convert = converted.saturating_duration_since(convert_start);
    let process_total = converted.saturating_duration_since(now);
    data.delivery
        .record_processed_frame(convert, process_total, ts_source);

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
            data.counters.record_sent(convert, process_total, scalar);
        }
        Err(mpsc::error::TrySendError::Full(_)) => {
            data.counters.channel_full.fetch_add(1, Ordering::Relaxed);
        }
        Err(mpsc::error::TrySendError::Closed(_)) => data.consumer_gone.set(true),
    }
}

/// The `native capture stats` line (same base fields as Windows' `capture.rs`, plus what
/// PipeWire negotiated, the buffer memory type, and E3/E4/E5 diagnostics):
/// - `source_fps` / `sent_fps`: frames PipeWire delivered vs. handed to the encoder;
/// - `convert_ms_p95`: 95th percentile of MemFd RGB->I420 + scale time;
/// - `deliver_ms=p50/p95/max` & `slow_gaps`: compositor delivery cadence (distinguishes
///   a steady 45 fps game from 60 fps with readback stalls);
/// - `seq_gaps`: frames dropped upstream in PipeWire (`spa_meta_header.seq`);
/// - `bw_mbs` / `busy_pct`: raw RGB shared-memory throughput (MB/s) and capture-thread CPU %;
/// - `pts=used/total`, `pts_age_ms=avg/p95/max`, `pts_jitter_ms=avg/max`: PipeWire `pts`
///   adoption and compositor->client delivery latency/jitter;
/// - `resizes=applied/deferred`: E4 resize debouncer activity.
fn log_capture_stats(data: &mut StreamData, now: Instant) {
    let elapsed = now.duration_since(data.stats_at);
    let report = data.counters.take_report(elapsed);
    let d = data.delivery.take_summary(elapsed);
    let (frames, same, back) = data.repeats.take();
    let (src_w, src_h, dst_w, dst_h) = data.dims.unwrap_or_default();
    let buffer = data.buffer_type.map_or("none", buffer_type_label);
    let pts_age = if d.pts_age_samples > 0 {
        format!(
            "{:.1}/{:.1}/{:.1}",
            d.pts_age_ms_avg, d.pts_age_ms_p95, d.pts_age_ms_max
        )
    } else {
        "na".to_string()
    };
    let pts_jitter = if d.pts_jitter_samples > 0 {
        format!("{:.1}/{:.1}", d.pts_jitter_ms_avg, d.pts_jitter_ms_max)
    } else {
        "na".to_string()
    };
    let pts_total = d.pts_used + d.pts_fallback;
    let line = format!(
        "source_fps={:.1} sent_fps={:.1} target_fps={} paced_out={} channel_full={} \
         unreadable={} convert_ms_avg={:.1} convert_ms_max={:.1} scalar_conversions={} \
         src={}x{} dst={}x{} static={}/{} back={} buffer={} framerate={}/{} max_framerate={}/{} \
         convert_ms_p95={:.1} deliver_ms={:.1}/{:.1}/{:.1} slow_gaps={} seq_gaps={} \
         bw_mbs={:.1} busy_pct={:.1} pts={}/{} pts_age_ms={} pts_jitter_ms={} resizes={}/{} \
         rest={} rested={}",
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
        d.convert_ms_p95,
        d.deliver_ms_p50,
        d.deliver_ms_p95,
        d.deliver_ms_max,
        d.slow_gaps,
        d.seq_gaps,
        d.bw_mbs,
        d.capture_busy_pct,
        d.pts_used,
        pts_total,
        pts_age,
        pts_jitter,
        d.resizes_applied,
        d.resizes_deferred,
        if data.resting.get() { "on" } else { "off" },
        data.rested,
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
    data.rested = 0;
    data.stats_at = now;
}

#[cfg(test)]
mod tests {
    #[test]
    fn restore_token_validation_and_old_portals() {
        use super::restore_token_store::valid;
        assert!(valid("8f3a-token_ABC"));
        assert!(!valid(""));
        assert!(!valid("with space"));
        assert!(!valid(&"x".repeat(600)));
        assert_eq!(super::portal_restore_token(Some(3)), None);
        assert_eq!(super::portal_restore_token(None), None);
    }

    use super::*;

    #[test]
    fn maxframerate_renegotiates_at_once_up_and_after_a_hold_down() {
        let t0 = Instant::now();
        let mut r = FpsRenegotiation::new(60);
        assert_eq!(r.poll(60, t0), None);
        // Down to 30: only once it has held for FPS_RENEGOTIATE_AFTER.
        assert_eq!(r.poll(30, t0), None);
        assert_eq!(r.poll(30, t0 + Duration::from_secs(2)), None);
        assert_eq!(r.poll(30, t0 + Duration::from_secs(3)), Some(30));
        assert_eq!(r.poll(30, t0 + Duration::from_secs(4)), None);
        // A dip that does not hold never renegotiates.
        assert_eq!(r.poll(24, t0 + Duration::from_secs(5)), None);
        assert_eq!(r.poll(30, t0 + Duration::from_secs(6)), None);
        assert_eq!(r.poll(24, t0 + Duration::from_secs(7)), None);
        assert_eq!(r.poll(24, t0 + Duration::from_secs(9)), None);
        // Up again: at once.
        assert_eq!(r.poll(60, t0 + Duration::from_secs(9)), Some(60));
    }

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

    #[test]
    fn meta_header_pod_serializes_with_header_type_and_size() {
        use pw::spa::pod::{deserialize::PodDeserializer, Value};
        let bytes = build_meta_header_pod().expect("meta header pod");
        assert!(Pod::from_bytes(&bytes).is_some());
        let (_, value) = PodDeserializer::deserialize_any_from(&bytes).expect("deserialize");
        let Value::Object(obj) = value else { panic!("not an object") };
        assert_eq!(obj.type_, pw::spa::sys::SPA_TYPE_OBJECT_ParamMeta);
        assert_eq!(obj.id, pw::spa::sys::SPA_PARAM_Meta);
        let meta_type = obj
            .properties
            .iter()
            .find(|p| p.key == pw::spa::sys::SPA_PARAM_META_type)
            .map(|p| &p.value);
        assert!(matches!(
            meta_type,
            Some(Value::Id(pw::spa::utils::Id(id))) if *id == pw::spa::sys::SPA_META_Header
        ));
        let meta_size = obj
            .properties
            .iter()
            .find(|p| p.key == pw::spa::sys::SPA_PARAM_META_size)
            .map(|p| &p.value);
        assert!(matches!(
            meta_size,
            Some(Value::Int(sz))
                if *sz == std::mem::size_of::<pw::spa::sys::spa_meta_header>() as i32
        ));
    }

    #[test]
    fn extract_header_meta_reads_valid_header_and_skips_short_or_other_metas() {
        let empty: pw::spa::sys::spa_buffer = unsafe { std::mem::zeroed() };
        assert!(extract_header_meta(&empty).is_none());

        let mut header: pw::spa::sys::spa_meta_header = unsafe { std::mem::zeroed() };
        header.flags = pw::spa::sys::SPA_META_HEADER_FLAG_DISCONT as u32;
        header.pts = 123_456_789_000;
        header.seq = 42;

        let mut crop: pw::spa::sys::spa_meta = unsafe { std::mem::zeroed() };
        crop.type_ = pw::spa::sys::SPA_META_VideoCrop;
        crop.size = 16;

        let mut short_hdr: pw::spa::sys::spa_meta = unsafe { std::mem::zeroed() };
        short_hdr.type_ = pw::spa::sys::SPA_META_Header;
        short_hdr.size = 4; // smaller than spa_meta_header -> must be skipped
        short_hdr.data = (&mut header as *mut pw::spa::sys::spa_meta_header).cast();

        let mut valid_hdr: pw::spa::sys::spa_meta = unsafe { std::mem::zeroed() };
        valid_hdr.type_ = pw::spa::sys::SPA_META_Header;
        valid_hdr.size = std::mem::size_of::<pw::spa::sys::spa_meta_header>() as u32;
        valid_hdr.data = (&mut header as *mut pw::spa::sys::spa_meta_header).cast();

        let mut metas = [crop, short_hdr, valid_hdr];
        let mut spa: pw::spa::sys::spa_buffer = unsafe { std::mem::zeroed() };
        spa.n_metas = metas.len() as u32;
        spa.metas = metas.as_mut_ptr();

        let parsed = extract_header_meta(&spa).expect("header meta");
        assert_eq!(parsed.pts, 123_456_789_000);
        assert_eq!(parsed.seq, 42);
        assert_eq!(parsed.flags, pw::spa::sys::SPA_META_HEADER_FLAG_DISCONT as u32);
    }

    #[test]
    fn buffer_type_label_maps_known_spa_data_types() {
        assert_eq!(buffer_type_label(pw::spa::sys::SPA_DATA_MemFd), "MemFd");
        assert_eq!(buffer_type_label(pw::spa::sys::SPA_DATA_MemPtr), "MemPtr");
        assert_eq!(buffer_type_label(pw::spa::sys::SPA_DATA_DmaBuf), "DmaBuf");
        assert_eq!(buffer_type_label(999), "other");
    }

    #[cfg(target_pointer_width = "64")]
    #[test]
    fn clock_monotonic_ns_is_positive_and_non_decreasing() {
        let a = clock_monotonic_ns().expect("CLOCK_MONOTONIC");
        let b = clock_monotonic_ns().expect("CLOCK_MONOTONIC");
        assert!(a > 0, "monotonic ns {a}");
        assert!(b >= a, "{b} < {a}");
    }
}
