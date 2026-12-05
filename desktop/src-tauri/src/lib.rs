//! Discord 2 desktop shell (Tauri v2).
//!
//! Responsibilities:
//!  * Spawn the `discord2-native-client` media engine as a sidecar on startup, restart it if it
//!    crashes and kill it when the app exits.
//!  * System tray with Show / Hide / Change server / Quit (closing the window hides it to tray).
//!  * `native_ipc_request` command + `native_media_event` event: an IPC fallback for WebViews
//!    (WebKitGTK) that refuse `ws://127.0.0.1:47821` from an HTTPS page. The contract matches
//!    `frontend/src/utils/nativeBridge.ts`:
//!      - `invoke('native_ipc_request', { request })` where `request` is a JSON-RPC 2.0 object;
//!        resolves with the raw JSON-RPC response (`{ jsonrpc, id, result | error }`).
//!      - `native_media_event` events carry `{ event, data }` (the `params` of the engine's
//!        `media_event` notifications); `{ event: "bridge_disconnected" }` when the link drops.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

/// Address of the native engine's JSON-RPC WebSocket (`native-client/src/ipc.rs`).
const NATIVE_IPC_HOST: &str = "127.0.0.1:47821";
const NATIVE_IPC_URL: &str = "ws://127.0.0.1:47821";
const SIDECAR_NAME: &str = "discord2-native-client";
const MEDIA_EVENT: &str = "native_media_event";
const MAIN_WINDOW: &str = "main";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
/// `start_screen_share` waits for the user to pick a source in the OS portal
/// dialog (the native client itself gives up after 60 s).
const SCREEN_SHARE_REQUEST_TIMEOUT: Duration = Duration::from_secs(65);
const MAX_RECONNECT_BACKOFF: Duration = Duration::from_secs(5);
const MAX_SIDECAR_RESTARTS: u32 = 5;
const SIDECAR_STABLE_AFTER: Duration = Duration::from_secs(30);

// ---------------------------------------------------------------------------------------------
// Sidecar lifecycle
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
struct SidecarState {
    child: Mutex<Option<CommandChild>>,
    quitting: AtomicBool,
}

fn native_ipc_listening() -> bool {
    use std::net::{SocketAddr, TcpStream};
    let addr: SocketAddr = NATIVE_IPC_HOST.parse().expect("valid IPC address");
    TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok()
}

fn start_sidecar(app: &AppHandle) {
    // An engine started by hand (or a previous instance) already owns the port: reuse it.
    if native_ipc_listening() {
        eprintln!("[desktop] {NATIVE_IPC_HOST} already in use; reusing the running native client");
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut restarts = 0u32;
        loop {
            let state = app.state::<SidecarState>();
            if state.quitting.load(Ordering::SeqCst) {
                return;
            }
            let spawned = app
                .shell()
                .sidecar(SIDECAR_NAME)
                .map(|cmd| {
                    if cfg!(target_os = "linux") && std::env::var_os("APPIMAGE").is_some() {
                        // AppRun's LD_LIBRARY_PATH forces host PipeWire plugins to load bundled
                        // Ubuntu libdbus/libsystemd, which can SIGSEGV on Fedora/Arch hosts.
                        cmd.env("LD_LIBRARY_PATH", "")
                    } else {
                        cmd
                    }
                })
                .and_then(|cmd| cmd.spawn());
            let (mut rx, child) = match spawned {
                Ok(pair) => pair,
                Err(err) => {
                    eprintln!("[desktop] failed to spawn {SIDECAR_NAME}: {err}");
                    return;
                }
            };
            eprintln!("[desktop] {SIDECAR_NAME} started (pid {})", child.pid());
            *state.child.lock().unwrap() = Some(child);
            let started = Instant::now();

            while let Some(event) = rx.recv().await {
                match event {
                    CommandEvent::Stdout(line) | CommandEvent::Stderr(line) => {
                        eprintln!("[{SIDECAR_NAME}] {}", String::from_utf8_lossy(&line).trim_end());
                    }
                    CommandEvent::Error(err) => eprintln!("[{SIDECAR_NAME}] error: {err}"),
                    CommandEvent::Terminated(payload) => {
                        eprintln!(
                            "[desktop] {SIDECAR_NAME} exited (code {:?}, signal {:?})",
                            payload.code, payload.signal
                        );
                        break;
                    }
                    _ => {}
                }
            }
            state.child.lock().unwrap().take();

            if state.quitting.load(Ordering::SeqCst) {
                return;
            }
            if started.elapsed() >= SIDECAR_STABLE_AFTER {
                restarts = 0;
            }
            restarts += 1;
            if restarts > MAX_SIDECAR_RESTARTS {
                eprintln!("[desktop] {SIDECAR_NAME} keeps crashing; giving up after {MAX_SIDECAR_RESTARTS} restarts");
                let _ = app.emit(
                    MEDIA_EVENT,
                    json!({ "event": "error", "data": { "message": "El cliente nativo de medios se ha detenido" } }),
                );
                return;
            }
            tokio::time::sleep(Duration::from_secs(u64::from(restarts))).await;
        }
    });
}

fn stop_sidecar(app: &AppHandle) {
    let state = app.state::<SidecarState>();
    state.quitting.store(true, Ordering::SeqCst);
    let child = state.child.lock().unwrap().take();
    if let Some(child) = child {
        if let Err(err) = child.kill() {
            eprintln!("[desktop] failed to kill {SIDECAR_NAME}: {err}");
        }
    }
}

// ---------------------------------------------------------------------------------------------
// JSON-RPC forwarder (Tauri IPC <-> ws://127.0.0.1:47821)
// ---------------------------------------------------------------------------------------------

type Reply = oneshot::Sender<Result<Value, String>>;

struct BridgeCmd {
    request: Value,
    reply: Reply,
}

struct NativeBridge {
    tx: mpsc::Sender<BridgeCmd>,
}

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect_native() -> Result<WsStream, String> {
    match tokio::time::timeout(CONNECT_TIMEOUT, tokio_tungstenite::connect_async(NATIVE_IPC_URL)).await {
        Ok(Ok((ws, _))) => Ok(ws),
        Ok(Err(err)) => Err(format!("No se pudo conectar con el cliente nativo: {err}")),
        Err(_) => Err("Tiempo de espera agotado conectando con el cliente nativo".into()),
    }
}

enum SessionEnd {
    /// The app is shutting down (command channel closed).
    Shutdown,
    /// The WebSocket to the engine dropped.
    Lost,
}

/// Owns the WebSocket to the engine. Connects lazily on the first request (so nothing is
/// opened while the UI uses `ws://` directly) and then keeps the link up to stream events.
async fn bridge_loop(app: AppHandle, mut rx: mpsc::Receiver<BridgeCmd>) {
    // Wait until the UI actually uses the Tauri transport.
    let mut next: Option<BridgeCmd> = match rx.recv().await {
        Some(cmd) => Some(cmd),
        None => return,
    };
    let mut backoff = Duration::from_millis(250);

    loop {
        match connect_native().await {
            Ok(ws) => {
                backoff = Duration::from_millis(250);
                match run_session(&app, ws, &mut rx, next.take()).await {
                    SessionEnd::Shutdown => return,
                    SessionEnd::Lost => {
                        let _ = app.emit(MEDIA_EVENT, json!({ "event": "bridge_disconnected" }));
                    }
                }
            }
            Err(err) => {
                // Fail fast so the UI falls back to browser WebRTC instead of hanging.
                if let Some(cmd) = next.take() {
                    let _ = cmd.reply.send(Err(err));
                }
                tokio::select! {
                    _ = tokio::time::sleep(backoff) => {}
                    cmd = rx.recv() => match cmd {
                        Some(cmd) => next = Some(cmd),
                        None => return,
                    },
                }
                backoff = (backoff * 2).min(MAX_RECONNECT_BACKOFF);
            }
        }
    }
}

async fn run_session(
    app: &AppHandle,
    ws: WsStream,
    rx: &mut mpsc::Receiver<BridgeCmd>,
    initial: Option<BridgeCmd>,
) -> SessionEnd {
    let (mut sink, mut stream) = ws.split();
    // Internal id -> (original UI id, reply). Ids are rewritten so concurrent callers never clash.
    let mut pending: HashMap<u64, (Value, Reply)> = HashMap::new();
    let mut next_id: u64 = 1;

    let mut queued = initial;
    let end = loop {
        let cmd = match queued.take() {
            Some(cmd) => Some(cmd),
            None => {
                tokio::select! {
                    cmd = rx.recv() => match cmd {
                        Some(cmd) => Some(cmd),
                        None => break SessionEnd::Shutdown,
                    },
                    msg = stream.next() => {
                        match msg {
                            Some(Ok(Message::Text(text))) => handle_incoming(app, &text, &mut pending),
                            Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break SessionEnd::Lost,
                            Some(Ok(_)) => {}
                        }
                        None
                    }
                }
            }
        };

        let Some(BridgeCmd { mut request, reply }) = cmd else { continue };
        let original_id = request.get("id").cloned().unwrap_or(Value::Null);
        let is_notification = original_id.is_null();
        if !is_notification {
            let id = next_id;
            next_id += 1;
            request["id"] = json!(id);
            pending.insert(id, (original_id, reply));
            if let Err(err) = sink.send(Message::Text(request.to_string())).await {
                if let Some((_, reply)) = pending.remove(&id) {
                    let _ = reply.send(Err(format!("Error enviando al cliente nativo: {err}")));
                }
                break SessionEnd::Lost;
            }
        } else {
            let sent = sink.send(Message::Text(request.to_string())).await;
            let failed = sent.is_err();
            let _ = reply.send(sent.map(|_| Value::Null).map_err(|e| e.to_string()));
            if failed {
                break SessionEnd::Lost;
            }
        }
    };

    for (_, (_, reply)) in pending.drain() {
        let _ = reply.send(Err("Se perdió la conexión con el cliente nativo".into()));
    }
    end
}

fn handle_incoming(app: &AppHandle, text: &str, pending: &mut HashMap<u64, (Value, Reply)>) {
    let Ok(mut msg) = serde_json::from_str::<Value>(text) else { return };

    if let Some(id) = msg.get("id").and_then(Value::as_u64) {
        if let Some((original_id, reply)) = pending.remove(&id) {
            msg["id"] = original_id;
            let _ = reply.send(Ok(msg));
        }
        return;
    }

    // JSON-RPC notification `{ method: "media_event", params: { event, data } }`.
    if msg.get("method").and_then(Value::as_str) == Some("media_event") {
        if let Some(params) = msg.get("params") {
            let _ = app.emit(MEDIA_EVENT, params.clone());
        }
    } else if msg.get("event").and_then(Value::as_str).is_some() {
        let _ = app.emit(MEDIA_EVENT, msg);
    }
}

fn request_timeout_for(method: Option<&str>) -> Duration {
    match method {
        Some("start_screen_share") => SCREEN_SHARE_REQUEST_TIMEOUT,
        _ => REQUEST_TIMEOUT,
    }
}

/// Tauri IPC fallback for the JSON-RPC bridge. Resolves with the raw JSON-RPC response.
#[tauri::command]
async fn native_ipc_request(request: Value, bridge: State<'_, NativeBridge>) -> Result<Value, String> {
    if !request.is_object() || request.get("method").and_then(Value::as_str).is_none() {
        return Err("Solicitud JSON-RPC inválida".into());
    }
    let timeout = request_timeout_for(request.get("method").and_then(Value::as_str));
    let (reply, rx) = oneshot::channel();
    bridge
        .tx
        .send(BridgeCmd { request, reply })
        .await
        .map_err(|_| "Puente nativo cerrado".to_string())?;
    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("Puente nativo cerrado".into()),
        Err(_) => Err("Tiempo de espera agotado en el cliente nativo".into()),
    }
}

// ---------------------------------------------------------------------------------------------
// Window / tray helpers
// ---------------------------------------------------------------------------------------------

fn show_main(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(MAIN_WINDOW) {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn toggle_main(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(MAIN_WINDOW) {
        if win.is_visible().unwrap_or(false) {
            let _ = win.hide();
        } else {
            show_main(app);
        }
    }
}

/// Navigates back to the bundled setup page so the user can pick another server.
fn open_server_setup(app: &AppHandle) {
    let url = if cfg!(windows) {
        "http://tauri.localhost/index.html?setup=1"
    } else {
        "tauri://localhost/index.html?setup=1"
    };
    if let (Some(win), Ok(url)) = (app.get_webview_window(MAIN_WINDOW), url.parse()) {
        let _ = win.navigate(url);
    }
    show_main(app);
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Mostrar", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "hide", "Ocultar", true, None::<&str>)?;
    let reload = MenuItem::with_id(app, "reload", "Recargar página", true, None::<&str>)?;
    let server = MenuItem::with_id(app, "server", "Cambiar servidor…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Salir", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&show, &hide, &reload, &server, &sep, &quit])?;

    let mut tray = TrayIconBuilder::with_id("main-tray")
        .tooltip("Discord 2")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show_main(app),
            "hide" => {
                if let Some(win) = app.get_webview_window(MAIN_WINDOW) {
                    let _ = win.hide();
                }
            }
            "reload" => {
                if let Some(win) = app.get_webview_window(MAIN_WINDOW) {
                    let _ = win.eval("window.location.reload()");
                }
            }
            "server" => open_server_setup(app),
            "quit" => {
                stop_sidecar(app);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

/// WebKitGTK's DMA-BUF renderer shows blank/flickering windows on many Wayland + GPU combos.
/// The AppImage `AppRun` wrapper already sets this; repeat it here for other launch paths.
#[cfg(target_os = "linux")]
fn apply_linux_webkit_workarounds() {
    let wayland = std::env::var_os("WAYLAND_DISPLAY").is_some()
        || std::env::var("XDG_SESSION_TYPE").map(|v| v == "wayland").unwrap_or(false);
    if wayland && std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "linux")]
    apply_linux_webkit_workarounds();

    let (bridge_tx, bridge_rx) = mpsc::channel::<BridgeCmd>(64);

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .manage(SidecarState::default())
        .manage(NativeBridge { tx: bridge_tx })
        .invoke_handler(tauri::generate_handler![native_ipc_request])
        .setup(move |app| {
            let handle = app.handle().clone();
            #[cfg(target_os = "linux")]
            if let Some(win) = handle.get_webview_window(MAIN_WINDOW) {
                let _ = win.with_webview(|webview| {
                    use webkit2gtk::{SettingsExt, WebViewExt};
                    if let Some(settings) = WebViewExt::settings(&webview.inner()) {
                        settings.set_enable_webrtc(true);
                        settings.set_enable_media_stream(true);
                        settings.set_enable_mediasource(true);
                    }
                });
            }
            start_sidecar(&handle);
            tauri::async_runtime::spawn(bridge_loop(handle.clone(), bridge_rx));
            build_tray(&handle)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the main window minimizes to tray; "Salir" in the tray really quits.
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == MAIN_WINDOW {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building the Discord 2 desktop app");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            stop_sidecar(app);
        }
    });
}
