//! Local WebSocket JSON-RPC 2.0 bridge between the WebView UI and the native media engine.
//!
//! The UI sends control commands and receives asynchronous [`MediaEvent`]
//! notifications (`{"jsonrpc":"2.0","method":"media_event","params":{"event":..,"data":..}}`)
//! without ever touching raw audio/video frames.
//!
//! Every client must first pass the launch-time challenge/response of [`crate::ipc_auth`].
//!
//! Methods: `get_status` (participant roster, `mic_available`/`output_available`, `engine_version` and IPC `protocol`), `join_room`, `leave_room`, `set_mic_muted`,
//! `set_deafened`, `set_participant_volume`, `set_participant_muted`,
//! `set_stream_volume`, `set_hidden_screen_shares`, `set_voice_volume`, `set_voice_leveling`,
//! `set_input_gain`, `get_input_level`,
//! `list_devices`, `set_audio_settings`, `list_capture_sources`,
//! `start_screen_share`, `stop_screen_share`.

use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;

use anyhow::{Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, mpsc};
use tokio_tungstenite::accept_hdr_async;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::{header, HeaderValue, StatusCode};
use tokio_tungstenite::tungstenite::Message;
use tracing::{error, info, warn};

use crate::audio::list_audio_devices;
use crate::capture::{list_capture_sources, CaptureConfig};
use crate::ipc_auth::{negotiate_subprotocol, AuthSession, AuthStep, IpcAuth};
use crate::livekit_client::{AudioSettingsUpdate, LiveKitClient, MediaEvent, ScreenShareAudioMode};

/// Default loopback address for the local UI-to-native-client WebSocket bridge.
pub const DEFAULT_IPC_ADDR: &str = "127.0.0.1:47821";
/// A client that has not finished the challenge/response by then is dropped (`ipc_auth.rs`).
const AUTH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

#[derive(Debug, Deserialize)]
struct JsonRpcRequest {
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Debug, Serialize)]
struct JsonRpcResponse {
    jsonrpc: &'static str,
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<JsonRpcError>,
}

#[derive(Debug, Serialize)]
struct JsonRpcError {
    code: i32,
    message: String,
}

#[derive(Debug, Deserialize)]
struct JoinRoomParams {
    url: String,
    token: String,
}

#[derive(Debug, Deserialize)]
struct SetMicMutedParams {
    muted: bool,
}

#[derive(Debug, Deserialize)]
struct SetDeafenedParams {
    deafened: bool,
}

#[derive(Debug, Deserialize)]
struct SetParticipantVolumeParams {
    identity: String,
    volume: f32,
}

#[derive(Debug, Deserialize)]
struct SetVolumeParams {
    volume: f32,
}

#[derive(Debug, Deserialize)]
struct SetVoiceLevelingParams {
    enabled: bool,
}

#[derive(Debug, Deserialize)]
struct SetParticipantMutedParams {
    identity: String,
    muted: bool,
}

#[derive(Debug, Deserialize)]
struct SetHiddenScreenSharesParams {
    identities: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct SetScreenPreviewVisibleParams {
    visible: bool,
}

#[derive(Debug, Default, Deserialize)]
struct SetAudioSettingsParams {
    #[serde(default)]
    input_device_id: Option<String>,
    #[serde(default)]
    output_device_id: Option<String>,
    #[serde(default)]
    rnnoise_enabled: Option<bool>,
    #[serde(default)]
    ai_noise_model: Option<crate::audio::AiNoiseModel>,
    /// «Intensidad» of the AI suppression: attenuation limit in dB (0-100).
    #[serde(default)]
    ai_attenuation_db: Option<u8>,
    #[serde(default)]
    stereo_music_mode: Option<bool>,
    #[serde(default)]
    voice_filters: Option<crate::audio::VoiceFilterSettings>,
}

impl From<SetAudioSettingsParams> for AudioSettingsUpdate {
    fn from(p: SetAudioSettingsParams) -> Self {
        Self {
            input_device_id: p.input_device_id,
            output_device_id: p.output_device_id,
            rnnoise_enabled: p.rnnoise_enabled,
            ai_noise_model: p.ai_noise_model,
            ai_attenuation_db: p.ai_attenuation_db,
            stereo_music_mode: p.stereo_music_mode,
            voice_filters: p.voice_filters,
        }
    }
}

const MAX_FPS: u32 = 144;
const MIN_DIMENSION: u32 = 16;
const MAX_DIMENSION: u32 = 7680;
const MIN_BITRATE_BPS: u64 = 100_000;
const MAX_BITRATE_BPS: u64 = 50_000_000;

#[derive(Debug, Default, Deserialize)]
struct StartScreenShareParams {
    #[serde(default)]
    fps: Option<u32>,
    #[serde(default)]
    width: Option<u32>,
    #[serde(default)]
    height: Option<u32>,
    #[serde(default)]
    bitrate_bps: Option<u64>,
    #[serde(default)]
    source_id: Option<String>,
    #[serde(default)]
    show_cursor: Option<bool>,
    #[serde(default)]
    include_system_audio: Option<bool>,
    #[serde(default)]
    include_application_audio: bool,
    /// `"motion"` (games/video) or `"detail"` (text/UI, default).
    #[serde(default)]
    content_hint: Option<String>,
    #[serde(default)]
    preview_frames: Option<bool>,
    /// Linux: show the portal dialog again instead of reusing the remembered screen.
    #[serde(default)]
    choose_source: bool,
}

impl StartScreenShareParams {
    /// Builds a sanitized [`CaptureConfig`] (defaults from `CaptureConfig::default()`)
    /// and the requested capture audio scope.
    fn into_config(self) -> (CaptureConfig, ScreenShareAudioMode) {
        let d = CaptureConfig::default();
        let cfg = CaptureConfig {
            fps: self.fps.unwrap_or(d.fps).clamp(1, MAX_FPS),
            width: self
                .width
                .unwrap_or(d.width)
                .clamp(MIN_DIMENSION, MAX_DIMENSION),
            height: self
                .height
                .unwrap_or(d.height)
                .clamp(MIN_DIMENSION, MAX_DIMENSION),
            bitrate_bps: self
                .bitrate_bps
                .unwrap_or(d.bitrate_bps)
                .clamp(MIN_BITRATE_BPS, MAX_BITRATE_BPS),
            source_id: self.source_id.filter(|s| !s.is_empty()),
            show_cursor: self.show_cursor.unwrap_or(d.show_cursor),
            motion: self
                .content_hint
                .as_deref()
                .map(|h| h.eq_ignore_ascii_case("motion"))
                .unwrap_or(d.motion),
            preview_frames: self.preview_frames.unwrap_or(d.preview_frames),
            resolution_cap: Default::default(),
            fps_cap: Default::default(),
            rest: Default::default(),
        };
        let audio_mode = if self.include_application_audio {
            ScreenShareAudioMode::Application
        } else if self.include_system_audio.unwrap_or(false) {
            ScreenShareAudioMode::System
        } else {
            ScreenShareAudioMode::None
        };
        (cfg, audio_mode)
    }
}

/// `params` may be omitted/`null` for methods whose params are all optional.
fn parse_params<T: for<'de> Deserialize<'de> + Default>(method: &str, params: Value) -> Result<T> {
    if params.is_null() {
        return Ok(T::default());
    }
    serde_json::from_value(params).map_err(|e| anyhow::anyhow!("Invalid {method} params: {e}"))
}

fn parse_required<T: for<'de> Deserialize<'de>>(method: &str, params: Value) -> Result<T> {
    serde_json::from_value(params).map_err(|e| anyhow::anyhow!("Invalid {method} params: {e}"))
}

fn ok() -> Value {
    json!({ "ok": true })
}

/// Starts the local WebSocket IPC server and serves UI control connections.
pub async fn serve_ipc(addr: SocketAddr, client: Arc<LiveKitClient>, auth: IpcAuth) -> Result<()> {
    let listener = TcpListener::bind(addr)
        .await
        .with_context(|| format!("Failed to bind IPC WebSocket listener on {addr}"))?;

    info!(%addr, insecure = auth.is_insecure(), "Native media IPC server listening");
    if auth.is_insecure() {
        warn!("IPC authentication DISABLED (DISCORD2_IPC_INSECURE=1): any local program can control the engine");
    }
    serve_listener(listener, client, Arc::new(auth)).await
}

async fn serve_listener(listener: TcpListener, client: Arc<LiveKitClient>, auth: Arc<IpcAuth>) -> Result<()> {
    loop {
        match listener.accept().await {
            Ok((stream, peer)) => {
                let client_clone = Arc::clone(&client);
                let auth = Arc::clone(&auth);
                tokio::spawn(async move {
                    if let Err(err) = handle_connection(stream, peer, client_clone, auth).await {
                        warn!(%peer, error = %err, "IPC client session ended with error");
                    }
                });
            }
            Err(err) => {
                error!(error = %err, "Failed to accept IPC TCP connection");
            }
        }
    }
}

/// Handshake callback: refuses clients that do not offer the authenticated subprotocol.
fn handshake_response(req: &Request, mut resp: Response, auth: &IpcAuth) -> Result<Response, ErrorResponse> {
    let offered = req
        .headers()
        .get(header::SEC_WEBSOCKET_PROTOCOL)
        .and_then(|v| v.to_str().ok());
    match negotiate_subprotocol(offered, auth) {
        Ok(Some(proto)) => {
            resp.headers_mut()
                .insert(header::SEC_WEBSOCKET_PROTOCOL, HeaderValue::from_static(proto));
            Ok(resp)
        }
        Ok(None) => Ok(resp),
        Err(message) => {
            let mut err = ErrorResponse::new(Some(message.to_string()));
            *err.status_mut() = StatusCode::FORBIDDEN;
            Err(err)
        }
    }
}

type WsSink = futures_util::stream::SplitSink<tokio_tungstenite::WebSocketStream<TcpStream>, Message>;
type WsSource = futures_util::stream::SplitStream<tokio_tungstenite::WebSocketStream<TcpStream>>;

/// Runs the challenge/response of `ipc_auth.rs`. `Ok(false)` = the client was turned away.
async fn authenticate(ws_tx: &mut WsSink, ws_rx: &mut WsSource, auth: &IpcAuth, peer: SocketAddr) -> Result<bool> {
    let key = match auth {
        IpcAuth::Insecure => return Ok(true),
        IpcAuth::Secret(key) => key.clone(),
    };
    let mut session = AuthSession::new(key);
    let outcome = tokio::time::timeout(AUTH_TIMEOUT, async {
        loop {
            match ws_rx.next().await {
                Some(Ok(Message::Text(text))) => match session.handle(&text) {
                    AuthStep::Continue(reply) => ws_tx.send(Message::Text(reply.into())).await?,
                    AuthStep::Done(reply) => {
                        ws_tx.send(Message::Text(reply.into())).await?;
                        return Ok::<bool, anyhow::Error>(true);
                    }
                    AuthStep::Reject(reply) => {
                        let _ = ws_tx.send(Message::Text(reply.into())).await;
                        return Ok(false);
                    }
                },
                Some(Ok(Message::Ping(payload))) => ws_tx.send(Message::Pong(payload)).await?,
                Some(Ok(Message::Close(_))) | None => return Ok(false),
                Some(Ok(_)) => return Ok(false),
                Some(Err(err)) => return Err(err.into()),
            }
        }
    })
    .await;
    let authenticated = match outcome {
        Ok(res) => res?,
        Err(_) => false,
    };
    if !authenticated {
        warn!(%peer, "IPC client failed authentication; closing");
        let _ = ws_tx.send(Message::Close(None)).await;
    }
    Ok(authenticated)
}

async fn handle_connection(
    stream: TcpStream,
    peer: SocketAddr,
    client: Arc<LiveKitClient>,
    auth: Arc<IpcAuth>,
) -> Result<()> {
    let ws_stream = accept_hdr_async(stream, |req: &Request, resp: Response| {
        handshake_response(req, resp, &auth)
    })
    .await
    .context("WebSocket handshake failed")?;

    let (mut ws_tx, mut ws_rx) = ws_stream.split();
    // Nothing (events included) reaches a client before it proves it knows the secret.
    if !authenticate(&mut ws_tx, &mut ws_rx, &auth, peer).await? {
        return Ok(());
    }
    info!(%peer, "UI connected to native media IPC");
    let mut events_rx = client.subscribe();
    let (replies_tx, mut replies_rx) = mpsc::unbounded_channel::<String>();
    let lanes = LaneRouter::new(replies_tx);

    loop {
        tokio::select! {
            msg = ws_rx.next() => {
                match msg {
                    Some(Ok(Message::Text(text))) => {
                        let (lane, fut) = prepare_rpc(&text, &client);
                        if lane == Lane::Inline {
                            if let Some(resp_json) = fut.await {
                                ws_tx.send(Message::Text(resp_json.into())).await?;
                            }
                        } else {
                            lanes.submit(lane, fut);
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        ws_tx.send(Message::Pong(payload)).await?;
                    }
                    Some(Ok(Message::Close(_))) | None => {
                        info!(%peer, "UI disconnected from native media IPC");
                        break;
                    }
                    Some(Ok(_)) => {}
                    Some(Err(err)) => {
                        warn!(%peer, error = %err, "WebSocket read error");
                        break;
                    }
                }
            }
            Some(reply) = replies_rx.recv() => {
                ws_tx.send(Message::Text(reply.into())).await?;
            }
            ev = events_rx.recv() => {
                match ev {
                    Ok(media_event) => {
                        let notification = serialize_event(&media_event);
                        ws_tx.send(Message::Text(notification.into())).await?;
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        // Lost events may include connection/share/roster changes: resend the
                        // whole state instead of leaving the UI out of date (N2).
                        warn!(skipped, "IPC event subscriber lagged; dropped events, resending full status");
                        ws_tx.send(Message::Text(resync_notification(&client).into())).await?;
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }

    Ok(())
}

/// Where a request runs (audit N1). JSON-RPC replies carry their `id`, so they may
/// come back in a different order than the requests (the UI matches them by `id`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Lane {
    /// Fast, non-blocking methods: answered in the read loop, in arrival order.
    Inline,
    /// Room lifecycle (join, leave, audio restart, stop share): one at a time and in
    /// order, but off the read loop, so mute, deafen and the mic meter keep working.
    Room,
    /// Short commands that only wait for the room lock (mute, hidden shares): in order
    /// among themselves, never blocking the read loop while a join holds that lock.
    Control,
    /// Independent and possibly very slow (the portal source picker can take 58 s,
    /// device enumeration): each on its own task.
    Detached,
}

fn lane_of(method: &str) -> Lane {
    match method {
        "join_room" | "leave_room" | "set_audio_settings" | "stop_screen_share" => Lane::Room,
        "set_mic_muted" | "set_hidden_screen_shares" => Lane::Control,
        "start_screen_share" | "list_devices" | "list_capture_sources" => Lane::Detached,
        _ => Lane::Inline,
    }
}

type RpcFuture = Pin<Box<dyn Future<Output = Option<String>> + Send>>;

/// Parses a request and returns its lane and the future that answers it. What must
/// follow the arrival order across lanes is done here, synchronously: a
/// `stop_screen_share` cancels a `start_screen_share` that arrived before it and is
/// still waiting on the portal, and never one that arrives after it.
fn prepare_rpc(raw: &str, client: &Arc<LiveKitClient>) -> (Lane, RpcFuture) {
    let req: JsonRpcRequest = match serde_json::from_str(raw) {
        Ok(r) => r,
        Err(err) => {
            let reply = encode_error(Value::Null, -32700, format!("Invalid JSON-RPC payload: {err}"));
            return (Lane::Inline, Box::pin(std::future::ready(Some(reply))));
        }
    };
    let id = req.id.unwrap_or(Value::Null);
    let lane = lane_of(&req.method);
    let share_epoch = match req.method.as_str() {
        "stop_screen_share" => {
            client.cancel_pending_screen_share_start();
            0
        }
        "start_screen_share" => client.screen_share_start_epoch(),
        _ => 0,
    };
    let client = Arc::clone(client);
    let fut = async move { execute_rpc(id, req.method, req.params, &client, share_epoch).await };
    (lane, Box::pin(fut))
}

#[cfg(test)]
async fn dispatch_rpc(raw: &str, client: &Arc<LiveKitClient>) -> Option<String> {
    prepare_rpc(raw, client).1.await
}

/// Per-connection executors of the [`Lane::Room`], [`Lane::Control`] and
/// [`Lane::Detached`] requests. Their replies go to `replies`, which the connection
/// loop writes to the socket together with the events.
struct LaneRouter {
    room: mpsc::UnboundedSender<RpcFuture>,
    control: mpsc::UnboundedSender<RpcFuture>,
    replies: mpsc::UnboundedSender<String>,
}

impl LaneRouter {
    fn new(replies: mpsc::UnboundedSender<String>) -> Self {
        Self {
            room: spawn_ordered_lane("room", replies.clone()),
            control: spawn_ordered_lane("control", replies.clone()),
            replies,
        }
    }

    fn submit(&self, lane: Lane, fut: RpcFuture) {
        let queue = match lane {
            Lane::Room => &self.room,
            Lane::Control => &self.control,
            Lane::Inline | Lane::Detached => {
                let replies = self.replies.clone();
                tokio::spawn(async move {
                    if let Some(reply) = fut.await {
                        let _ = replies.send(reply);
                    }
                });
                return;
            }
        };
        if queue.send(fut).is_err() {
            error!(?lane, "IPC lane worker is gone; request dropped");
        }
    }
}

/// A worker that runs one request at a time, in order. Each request runs in its own
/// task so a panic loses that reply only, never the lane. When the connection closes,
/// the requests already queued still run (a queued `leave_room` must still leave).
fn spawn_ordered_lane(name: &'static str, replies: mpsc::UnboundedSender<String>) -> mpsc::UnboundedSender<RpcFuture> {
    let (tx, mut rx) = mpsc::unbounded_channel::<RpcFuture>();
    tokio::spawn(async move {
        while let Some(fut) = rx.recv().await {
            match tokio::spawn(fut).await {
                Ok(Some(reply)) => {
                    let _ = replies.send(reply);
                }
                Ok(None) => {}
                Err(err) => error!(lane = name, error = %err, "IPC request task failed"),
            }
        }
    });
    tx
}

async fn execute_rpc(
    id: Value,
    method: String,
    params: Value,
    client: &LiveKitClient,
    share_epoch: u64,
) -> Option<String> {
    let method = method.as_str();
    let outcome: Result<Value> = match method {
        "get_status" => serde_json::to_value(client.status()).map_err(Into::into),
        "join_room" => match parse_required::<JoinRoomParams>(method, params) {
            Ok(p) => client.join_room(&p.url, &p.token).await.map(|_| ok()),
            Err(e) => Err(e),
        },
        "leave_room" => client.leave_room().await.map(|_| ok()),
        "set_mic_muted" => match parse_required::<SetMicMutedParams>(method, params) {
            Ok(p) => client.set_mic_muted(p.muted).await.map(|_| ok()),
            Err(e) => Err(e),
        },
        "set_deafened" => parse_required::<SetDeafenedParams>(method, params).map(|p| {
            client.set_deafened(p.deafened);
            ok()
        }),
        "set_participant_volume" => parse_required::<SetParticipantVolumeParams>(method, params)
            .and_then(|p| {
                if !p.volume.is_finite() || p.volume < 0.0 {
                    anyhow::bail!("volume must be a finite number >= 0");
                }
                client.set_participant_volume(&p.identity, p.volume);
                Ok(ok())
            }),
        "set_stream_volume" => parse_required::<SetParticipantVolumeParams>(method, params)
            .and_then(|p| {
                if !p.volume.is_finite() || p.volume < 0.0 {
                    anyhow::bail!("volume must be a finite number >= 0");
                }
                client.set_stream_volume(&p.identity, p.volume);
                Ok(ok())
            }),
        "set_voice_volume" => parse_required::<SetVolumeParams>(method, params).and_then(|p| {
            if !p.volume.is_finite() || p.volume < 0.0 {
                anyhow::bail!("volume must be a finite number >= 0");
            }
            client.set_voice_volume(p.volume);
            Ok(ok())
        }),
        "set_input_gain" => parse_required::<SetVolumeParams>(method, params).and_then(|p| {
            if !p.volume.is_finite() || p.volume < 0.0 {
                anyhow::bail!("volume must be a finite number >= 0");
            }
            client.set_input_gain(p.volume);
            Ok(ok())
        }),
        "get_input_level" => Ok(json!({ "level": client.take_input_level() })),
        "set_screen_preview_visible" => parse_required::<SetScreenPreviewVisibleParams>(method, params).map(|p| {
            client.set_screen_preview_visible(p.visible);
            ok()
        }),
        "set_voice_leveling" => parse_required::<SetVoiceLevelingParams>(method, params).map(|p| {
            client.set_voice_leveling(p.enabled);
            ok()
        }),
        "set_participant_muted" => {
            parse_required::<SetParticipantMutedParams>(method, params).map(|p| {
                client.set_participant_muted(&p.identity, p.muted);
                ok()
            })
        }
        "set_hidden_screen_shares" => {
            match parse_required::<SetHiddenScreenSharesParams>(method, params) {
                Ok(p) => {
                    client.set_hidden_screen_shares(p.identities).await;
                    Ok(ok())
                }
                Err(e) => Err(e),
            }
        }
        "list_devices" => {
            run_blocking(|| {
                let devices = list_audio_devices()?;
                Ok(serde_json::to_value(devices)?)
            })
            .await
        }
        "list_capture_sources" => {
            run_blocking(|| {
                let sources = list_capture_sources()?;
                Ok(json!({ "sources": sources }))
            })
            .await
        }
        "set_audio_settings" => match parse_params::<SetAudioSettingsParams>(method, params) {
            Ok(p) => client
                .set_audio_settings(p.into())
                .await
                .and_then(|s| Ok(json!({ "ok": true, "settings": serde_json::to_value(s)? }))),
            Err(e) => Err(e),
        },
        "start_screen_share" => match parse_params::<StartScreenShareParams>(method, params) {
            Ok(p) => {
                if p.choose_source {
                    crate::capture::forget_screen_share_source();
                }
                let (cfg, audio_mode) = p.into_config();
                client
                    .start_screen_share(cfg, audio_mode, share_epoch)
                    .await
                    .map(|audio_active| json!({ "ok": true, "audio_active": audio_active }))
            }
            Err(e) => Err(e),
        },
        "stop_screen_share" => client.stop_screen_share().await.map(|_| ok()),
        other => {
            return Some(encode_error(id, -32601, format!("Unknown method: {other}")));
        }
    };

    match outcome {
        Ok(result) => {
            let resp = JsonRpcResponse {
                jsonrpc: "2.0",
                id,
                result: Some(result),
                error: None,
            };
            serde_json::to_string(&resp).ok()
        }
        Err(err) => Some(encode_error(id, -32000, format!("{err:#}"))),
    }
}

/// Runs blocking OS enumeration (cpal / scap) off the async workers.
async fn run_blocking<F>(f: F) -> Result<Value>
where
    F: FnOnce() -> Result<Value> + Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| anyhow::anyhow!("Blocking task panicked: {e}"))?
}

fn encode_error(id: Value, code: i32, message: String) -> String {
    let resp = JsonRpcResponse {
        jsonrpc: "2.0",
        id,
        result: None,
        error: Some(JsonRpcError { code, message }),
    };
    serde_json::to_string(&resp).unwrap_or_else(|_| {
        r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"Serialization error"}}"#
            .to_string()
    })
}

/// `status_resync` notification carrying the current [`LiveKitClient::status`].
fn resync_notification(client: &LiveKitClient) -> String {
    serialize_event(&MediaEvent::StatusResync(client.status()))
}

fn serialize_event(event: &MediaEvent) -> String {
    json!({
        "jsonrpc": "2.0",
        "method": "media_event",
        "params": event,
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mixer::AudioMixer;

    fn client() -> Arc<LiveKitClient> {
        LiveKitClient::new(AudioMixer::new(48_000, 2)).0
    }

    async fn call(client: &Arc<LiveKitClient>, raw: Value) -> Value {
        let resp = dispatch_rpc(&raw.to_string(), client)
            .await
            .expect("response");
        serde_json::from_str(&resp).unwrap()
    }

    #[test]
    fn deserializes_set_deafened() {
        let p: SetDeafenedParams = serde_json::from_value(json!({ "deafened": true })).unwrap();
        assert!(p.deafened);
        assert!(serde_json::from_value::<SetDeafenedParams>(json!({})).is_err());
    }

    #[test]
    fn deserializes_set_participant_volume_and_muted() {
        let p: SetParticipantVolumeParams =
            serde_json::from_value(json!({ "identity": "user-7", "volume": 1.5 })).unwrap();
        assert_eq!(p.identity, "user-7");
        assert!((p.volume - 1.5).abs() < f32::EPSILON);

        let m: SetParticipantMutedParams =
            serde_json::from_value(json!({ "identity": "user-7", "muted": true })).unwrap();
        assert_eq!(m.identity, "user-7");
        assert!(m.muted);
    }

    #[test]
    fn start_screen_share_full_params() {
        let p: StartScreenShareParams = serde_json::from_value(json!({
            "fps": 30,
            "width": 1280,
            "height": 720,
            "bitrate_bps": 2_500_000u64,
            "source_id": "display:1",
            "show_cursor": false,
            "include_system_audio": true,
            "content_hint": "motion",
            "preview_frames": false
        }))
        .unwrap();
        let (cfg, audio) = p.into_config();
        assert_eq!(audio, ScreenShareAudioMode::System);
        assert_eq!(
            cfg,
            CaptureConfig {
                fps: 30,
                width: 1280,
                height: 720,
                bitrate_bps: 2_500_000,
                source_id: Some("display:1".into()),
                show_cursor: false,
                motion: true,
                preview_frames: false,
                resolution_cap: Default::default(),
                fps_cap: Default::default(),
                rest: Default::default(),
            }
        );
    }

    #[test]
    fn start_screen_share_defaults_and_clamping() {
        let (cfg, audio) =
            parse_params::<StartScreenShareParams>("start_screen_share", Value::Null)
                .unwrap()
                .into_config();
        assert_eq!(audio, ScreenShareAudioMode::None);
        assert_eq!(cfg, CaptureConfig::default());

        let p: StartScreenShareParams = serde_json::from_value(json!({
            "fps": 0, "width": 1, "height": 100_000, "bitrate_bps": 1, "source_id": ""
        }))
        .unwrap();
        let (cfg, _) = p.into_config();
        assert_eq!(cfg.fps, 1);
        assert_eq!(cfg.width, MIN_DIMENSION);
        assert_eq!(cfg.height, MAX_DIMENSION);
        assert_eq!(cfg.bitrate_bps, MIN_BITRATE_BPS);
        assert_eq!(cfg.source_id, None);
    }

    #[test]
    fn application_audio_takes_priority_over_legacy_system_audio() {
        let p: StartScreenShareParams = serde_json::from_value(json!({
            "source_id": "window:4242",
            "include_application_audio": true,
            "include_system_audio": true
        })).unwrap();
        assert_eq!(p.into_config().1, ScreenShareAudioMode::Application);
    }

    #[test]
    fn deserializes_ai_noise_model() {
        let p: SetAudioSettingsParams =
            serde_json::from_value(json!({ "rnnoise_enabled": true, "ai_noise_model": "deepfilter" })).unwrap();
        let u: AudioSettingsUpdate = p.into();
        assert_eq!(u.ai_noise_model, Some(crate::audio::AiNoiseModel::Deepfilter));
        let p: SetAudioSettingsParams = serde_json::from_value(json!({ "ai_attenuation_db": 22 })).unwrap();
        let u: AudioSettingsUpdate = p.into();
        assert_eq!(u.ai_attenuation_db, Some(22));
    }

    #[test]
    fn deserializes_partial_audio_settings() {
        let p: SetAudioSettingsParams =
            serde_json::from_value(json!({ "rnnoise_enabled": true })).unwrap();
        let u: AudioSettingsUpdate = p.into();
        assert_eq!(u.rnnoise_enabled, Some(true));
        assert_eq!(u.ai_noise_model, None);
        assert_eq!(u.input_device_id, None);
        assert_eq!(u.stereo_music_mode, None);
        assert_eq!(u.voice_filters, None);
        let p: SetAudioSettingsParams = serde_json::from_value(
            json!({ "voice_filters": { "gate": false, "clarity": true } }),
        )
        .unwrap();
        let f = AudioSettingsUpdate::from(p).voice_filters.unwrap();
        assert!(!f.gate && f.clarity && f.high_pass && f.noise_suppression);
    }

    #[test]
    fn serializes_active_speakers_event() {
        let ev = MediaEvent::ActiveSpeakersChanged {
            speaker_ids: vec!["user-1".into(), "user-2".into()],
        };
        let v: Value = serde_json::from_str(&serialize_event(&ev)).unwrap();
        assert_eq!(
            v,
            json!({
                "jsonrpc": "2.0",
                "method": "media_event",
                "params": {
                    "event": "active_speakers_changed",
                    "data": { "speaker_ids": ["user-1", "user-2"] }
                }
            })
        );
    }

    #[test]
    fn serializes_deafened_and_error_events() {
        let v = serde_json::to_value(MediaEvent::DeafenedChanged { deafened: true }).unwrap();
        assert_eq!(
            v,
            json!({ "event": "deafened_changed", "data": { "deafened": true } })
        );
        let v = serde_json::to_value(MediaEvent::Error {
            message: "x".into(),
        })
        .unwrap();
        assert_eq!(v, json!({ "event": "error", "data": { "message": "x" } }));
    }

    #[test]
    fn serializes_encoder_fallback_event() {
        let v = serde_json::to_value(MediaEvent::ScreenShareEncoderFallback {
            encoder: "SimulcastEncoderAdapter (NVENC, NVENC, OpenH264)".into(),
            software_layers: 1,
            layers: 3,
            limited: true,
        })
        .unwrap();
        assert_eq!(
            v,
            json!({ "event": "screen_share_encoder_fallback", "data": {
                "encoder": "SimulcastEncoderAdapter (NVENC, NVENC, OpenH264)",
                "software_layers": 1, "layers": 3, "limited": true
            } })
        );
    }

    #[test]
    fn lagged_client_gets_the_full_status_as_a_resync_event() {
        let client = client();
        client.set_deafened(true);
        let v: Value = serde_json::from_str(&resync_notification(&client)).unwrap();
        assert_eq!(v["method"], "media_event");
        assert_eq!(v["params"]["event"], "status_resync");
        assert_eq!(
            v["params"]["data"],
            serde_json::to_value(client.status()).unwrap(),
            "data is exactly what get_status returns"
        );
        assert_eq!(v["params"]["data"]["deafened"], true);
        assert_eq!(v["params"]["data"]["connected"], false);
    }

    #[tokio::test]
    async fn get_status_reflects_deafen_and_mute() {
        let c = client();
        let mut events = c.subscribe();

        let r = call(&c, json!({ "jsonrpc": "2.0", "id": 1, "method": "set_deafened", "params": { "deafened": true } })).await;
        assert_eq!(r["result"], json!({ "ok": true }));
        assert_eq!(
            events.recv().await.unwrap(),
            MediaEvent::DeafenedChanged { deafened: true }
        );

        let r = call(&c, json!({ "jsonrpc": "2.0", "id": 2, "method": "set_mic_muted", "params": { "muted": true } })).await;
        assert_eq!(r["result"], json!({ "ok": true }));

        let r = call(
            &c,
            json!({ "jsonrpc": "2.0", "id": 3, "method": "get_status" }),
        )
        .await;
        assert_eq!(r["id"], json!(3));
        assert_eq!(
            r["result"],
            json!({
                "engine_version": crate::livekit_client::ENGINE_VERSION,
                "protocol": crate::livekit_client::IPC_PROTOCOL_VERSION,
                "connected": false,
                "room": null,
                "mic_muted": true,
                "deafened": true,
                "screen_sharing": false,
                "local_identity": null,
                "participants": [],
                "mic_available": true,
                "output_available": true
            })
        );
    }

    #[tokio::test]
    async fn participant_controls_and_validation() {
        let c = client();
        let r = call(&c, json!({ "id": 1, "method": "set_participant_volume", "params": { "identity": "user-2", "volume": 0.5 } })).await;
        assert_eq!(r["result"], json!({ "ok": true }));

        let r = call(&c, json!({ "id": 2, "method": "set_participant_volume", "params": { "identity": "user-2", "volume": -1.0 } })).await;
        assert_eq!(r["error"]["code"], json!(-32000));

        let r = call(&c, json!({ "id": 3, "method": "set_participant_muted", "params": { "identity": "user-2" } })).await;
        assert_eq!(r["error"]["code"], json!(-32000));
        assert!(r["error"]["message"]
            .as_str()
            .unwrap()
            .contains("set_participant_muted"));

        let r = call(&c, json!({ "id": 4, "method": "set_participant_muted", "params": { "identity": "user-2", "muted": true } })).await;
        assert_eq!(r["result"], json!({ "ok": true }));

        // Boost above 100 % and call-wide controls.
        let r = call(&c, json!({ "id": 5, "method": "set_participant_volume", "params": { "identity": "user-2", "volume": 3.0 } })).await;
        assert_eq!(r["result"], json!({ "ok": true }));
        let r = call(&c, json!({ "id": 6, "method": "set_voice_volume", "params": { "volume": 1.8 } })).await;
        assert_eq!(r["result"], json!({ "ok": true }));
        let r = call(&c, json!({ "id": 7, "method": "set_voice_volume", "params": { "volume": -0.5 } })).await;
        assert_eq!(r["error"]["code"], json!(-32000));
        let r = call(&c, json!({ "id": 8, "method": "set_voice_leveling", "params": { "enabled": true } })).await;
        assert_eq!(r["result"], json!({ "ok": true }));
        let r = call(&c, json!({ "id": 9, "method": "set_voice_leveling", "params": {} })).await;
        assert_eq!(r["error"]["code"], json!(-32000));
        let r = call(&c, json!({ "id": 10, "method": "set_stream_volume", "params": { "identity": "user-2", "volume": 0.4 } })).await;
        assert_eq!(r["result"], json!({ "ok": true }));
        let r = call(&c, json!({ "id": 11, "method": "set_stream_volume", "params": { "identity": "user-2", "volume": -2.0 } })).await;
        assert_eq!(r["error"]["code"], json!(-32000));
        let r = call(&c, json!({ "id": 12, "method": "set_input_gain", "params": { "volume": 1.5 } })).await;
        assert_eq!(r["result"], json!({ "ok": true }));
        let r = call(&c, json!({ "id": 13, "method": "set_input_gain", "params": { "volume": -1.0 } })).await;
        assert_eq!(r["error"]["code"], json!(-32000));
        let r = call(&c, json!({ "id": 14, "method": "get_input_level" })).await;
        assert_eq!(r["result"], json!({ "level": 0.0 }));
        // T7: hidden screen shares (no room: only stored).
        let r = call(&c, json!({ "id": 15, "method": "set_hidden_screen_shares", "params": { "identities": ["user-2"] } })).await;
        assert_eq!(r["result"], json!({ "ok": true }));
        let r = call(&c, json!({ "id": 16, "method": "set_hidden_screen_shares", "params": {} })).await;
        assert_eq!(r["error"]["code"], json!(-32000));
        let r = call(&c, json!({ "id": 17, "method": "set_screen_preview_visible", "params": { "visible": false } })).await;
        assert_eq!(r["result"], json!({ "ok": true }));
        let r = call(&c, json!({ "id": 18, "method": "set_screen_preview_visible", "params": { "visible": true } })).await;
        assert_eq!(r["result"], json!({ "ok": true }));
        let r = call(&c, json!({ "id": 19, "method": "set_screen_preview_visible", "params": {} })).await;
        assert_eq!(r["error"]["code"], json!(-32000));
    }

    #[tokio::test]
    async fn audio_settings_offline_are_stored() {
        let c = client();
        let r = call(&c, json!({ "id": 1, "method": "set_audio_settings", "params": { "rnnoise_enabled": true, "input_device_id": "Mic X" } })).await;
        assert_eq!(r["result"]["settings"]["rnnoise_enabled"], json!(true));
        assert_eq!(r["result"]["settings"]["input_device_id"], json!("Mic X"));
        assert!(c.audio_settings().rnnoise_enabled);
    }

    #[tokio::test]
    async fn errors_for_unknown_method_bad_json_and_offline_share() {
        let c = client();
        let r = call(&c, json!({ "id": 9, "method": "nope" })).await;
        assert_eq!(r["error"]["code"], json!(-32601));
        assert_eq!(r["id"], json!(9));

        let resp = dispatch_rpc("{not json", &c).await.unwrap();
        let r: Value = serde_json::from_str(&resp).unwrap();
        assert_eq!(r["error"]["code"], json!(-32700));

        let r = call(&c, json!({ "id": 10, "method": "start_screen_share", "params": { "include_system_audio": true } })).await;
        assert_eq!(r["error"]["code"], json!(-32000));
        assert!(r["error"]["message"]
            .as_str()
            .unwrap()
            .contains("Not connected"));
    }

    #[test]
    fn slow_methods_leave_the_read_loop() {
        for m in ["join_room", "leave_room", "set_audio_settings", "stop_screen_share"] {
            assert_eq!(lane_of(m), Lane::Room, "{m}");
        }
        for m in ["set_mic_muted", "set_hidden_screen_shares"] {
            assert_eq!(lane_of(m), Lane::Control, "{m}");
        }
        for m in ["start_screen_share", "list_devices", "list_capture_sources"] {
            assert_eq!(lane_of(m), Lane::Detached, "{m}");
        }
        for m in ["get_status", "set_deafened", "get_input_level", "set_participant_volume", "nope"] {
            assert_eq!(lane_of(m), Lane::Inline, "{m}");
        }
    }

    fn gated(reply: &str) -> (tokio::sync::oneshot::Sender<()>, RpcFuture) {
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let reply = reply.to_string();
        (tx, Box::pin(async move {
            let _ = rx.await;
            Some(reply)
        }))
    }

    #[tokio::test]
    async fn ordered_lanes_keep_order_and_never_block_each_other() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let lanes = LaneRouter::new(tx);
        let (open_join, join) = gated("join");
        lanes.submit(Lane::Room, join);
        lanes.submit(Lane::Room, Box::pin(std::future::ready(Some("leave".to_string()))));
        lanes.submit(Lane::Control, Box::pin(std::future::ready(Some("mute".to_string()))));
        lanes.submit(Lane::Detached, Box::pin(std::future::ready(Some("list".to_string()))));
        macro_rules! next {
            () => {
                tokio::time::timeout(std::time::Duration::from_secs(1), rx.recv()).await.ok().flatten()
            };
        }
        let mut early = vec![next!().unwrap(), next!().unwrap()];
        early.sort();
        assert_eq!(early, ["list", "mute"], "other lanes answer while the room lane waits");
        open_join.send(()).unwrap();
        assert_eq!(next!().as_deref(), Some("join"));
        assert_eq!(next!().as_deref(), Some("leave"), "the room lane keeps its order");
    }

    #[tokio::test]
    async fn stop_request_cancels_only_starts_that_arrived_before_it() {
        let c = client();
        let start_before = c.screen_share_start_epoch();
        let _ = prepare_rpc(&json!({ "id": 1, "method": "stop_screen_share" }).to_string(), &c);
        assert_ne!(c.screen_share_start_epoch(), start_before);
        let start_after = c.screen_share_start_epoch();
        let _ = prepare_rpc(&json!({ "id": 2, "method": "get_status" }).to_string(), &c);
        assert_eq!(c.screen_share_start_epoch(), start_after);
    }

    // --- Authentication over a real socket (ipc_auth.rs) -----------------------------------

    use crate::ipc_auth::{engine_proof, shell_proof, SUBPROTOCOL};
    use ring::hmac;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    const TEST_SECRET: &str = "test-secret-test-secret-test-secret!";

    async fn spawn_server(auth: IpcAuth) -> (SocketAddr, Arc<LiveKitClient>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let c = client();
        let served = Arc::clone(&c);
        tokio::spawn(async move {
            let _ = serve_listener(listener, served, Arc::new(auth)).await;
        });
        (addr, c)
    }

    type ClientWs = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>;

    async fn open(addr: SocketAddr, subprotocol: bool) -> Result<ClientWs, tokio_tungstenite::tungstenite::Error> {
        let mut req = format!("ws://{addr}").into_client_request().unwrap();
        if subprotocol {
            req.headers_mut()
                .insert(header::SEC_WEBSOCKET_PROTOCOL, HeaderValue::from_static(SUBPROTOCOL));
        }
        tokio_tungstenite::connect_async(req).await.map(|(ws, _)| ws)
    }

    async fn rpc(ws: &mut ClientWs, v: Value) -> Option<Value> {
        ws.send(Message::Text(v.to_string().into())).await.ok()?;
        next_json(ws).await
    }

    /// Next text frame as JSON; `None` when the connection closes (or nothing comes in 1 s).
    async fn next_json(ws: &mut ClientWs) -> Option<Value> {
        loop {
            let msg = tokio::time::timeout(std::time::Duration::from_secs(1), ws.next()).await.ok()??;
            match msg {
                Ok(Message::Text(t)) => return serde_json::from_str(&t).ok(),
                Ok(Message::Close(_)) | Err(_) => return None,
                Ok(_) => {}
            }
        }
    }

    fn test_key() -> hmac::Key {
        hmac::Key::new(hmac::HMAC_SHA256, TEST_SECRET.as_bytes())
    }

    async fn login(ws: &mut ClientWs, key: &hmac::Key) -> Option<Value> {
        let cn = "5a".repeat(32);
        let hello = rpc(ws, json!({ "jsonrpc": "2.0", "id": 1, "method": "auth_hello", "params": { "client_nonce": cn } })).await?;
        let sn = hello["result"]["server_nonce"].as_str()?.to_string();
        assert_eq!(hello["result"]["proof"], json!(engine_proof(key, &cn, &sn)), "engine proves it knows the secret");
        rpc(ws, json!({ "jsonrpc": "2.0", "id": 2, "method": "auth_finish", "params": { "proof": shell_proof(key, &sn, &cn) } })).await
    }

    #[tokio::test]
    async fn client_without_subprotocol_is_refused_at_handshake() {
        let (addr, _c) = spawn_server(IpcAuth::from_secret(TEST_SECRET).unwrap()).await;
        assert!(open(addr, false).await.is_err());
    }

    #[tokio::test]
    async fn client_without_secret_gets_no_events_and_cannot_run_commands() {
        let (addr, c) = spawn_server(IpcAuth::from_secret(TEST_SECRET).unwrap()).await;
        let mut ws = open(addr, true).await.expect("handshake with subprotocol");
        // Events emitted while it is connected must not reach it.
        c.set_deafened(true);
        let r = rpc(&mut ws, json!({ "jsonrpc": "2.0", "id": 7, "method": "set_deafened", "params": { "deafened": false } })).await;
        let r = r.expect("an auth error before closing");
        assert_eq!(r["error"]["code"], json!(crate::ipc_auth::AUTH_ERROR_CODE));
        assert!(r.get("method").is_none(), "no media_event leaked");
        assert_eq!(next_json(&mut ws).await, None, "connection closed");
        assert!(c.status().deafened, "the command was not executed");
    }

    #[tokio::test]
    async fn client_with_wrong_secret_is_closed() {
        let (addr, c) = spawn_server(IpcAuth::from_secret(TEST_SECRET).unwrap()).await;
        let mut ws = open(addr, true).await.unwrap();
        let cn = "77".repeat(32);
        let hello = rpc(&mut ws, json!({ "id": 1, "method": "auth_hello", "params": { "client_nonce": cn } })).await.unwrap();
        let sn = hello["result"]["server_nonce"].as_str().unwrap().to_string();
        let other = hmac::Key::new(hmac::HMAC_SHA256, b"not-the-secret-not-the-secret-xx");
        let r = rpc(&mut ws, json!({ "id": 2, "method": "auth_finish", "params": { "proof": shell_proof(&other, &sn, &cn) } })).await.unwrap();
        assert_eq!(r["error"]["code"], json!(crate::ipc_auth::AUTH_ERROR_CODE));
        c.set_deafened(true);
        assert_eq!(next_json(&mut ws).await, None);
    }

    #[tokio::test]
    async fn authenticated_client_gets_events_and_commands() {
        let (addr, c) = spawn_server(IpcAuth::from_secret(TEST_SECRET).unwrap()).await;
        let mut ws = open(addr, true).await.unwrap();
        let done = login(&mut ws, &test_key()).await.expect("auth_finish reply");
        assert_eq!(done["result"], json!({ "ok": true }));
        let r = rpc(&mut ws, json!({ "jsonrpc": "2.0", "id": 3, "method": "set_deafened", "params": { "deafened": true } })).await.unwrap();
        // The event and the response may come in either order.
        let other = next_json(&mut ws).await.unwrap();
        let (resp, ev) = if r.get("id").is_some() { (r, other) } else { (other, r) };
        assert_eq!(resp["result"], json!({ "ok": true }));
        assert_eq!(ev["params"]["event"], json!("deafened_changed"));
        assert!(c.status().deafened);
    }

    /// N1 end to end: a `join_room` stuck on a server that never answers (like the
    /// portal picker) does not stop deafen, the mic meter or the events.
    #[tokio::test]
    async fn a_stuck_join_does_not_freeze_the_connection() {
        let silent = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let silent_addr = silent.local_addr().unwrap();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((sock, _)) = silent.accept().await {
                held.push(sock);
            }
        });
        let (addr, c) = spawn_server(IpcAuth::Insecure).await;
        let mut ws = open(addr, false).await.unwrap();
        let join = json!({ "id": 1, "method": "join_room", "params": { "url": format!("ws://{silent_addr}"), "token": "t" } });
        ws.send(Message::Text(join.to_string().into())).await.unwrap();
        let mut saw = (false, false, false);
        ws.send(Message::Text(json!({ "id": 2, "method": "set_deafened", "params": { "deafened": true } }).to_string().into())).await.unwrap();
        ws.send(Message::Text(json!({ "id": 3, "method": "get_input_level" }).to_string().into())).await.unwrap();
        while let Some(v) = next_json(&mut ws).await {
            match (v["id"].as_i64(), v["params"]["event"].as_str()) {
                (Some(1), _) => panic!("the join should still be pending: {v}"),
                (Some(2), _) => saw.0 = true,
                (Some(3), _) => saw.1 = true,
                (None, Some("deafened_changed")) => saw.2 = true,
                _ => {}
            }
            if saw == (true, true, true) {
                break;
            }
        }
        assert_eq!(saw, (true, true, true), "deafen reply, meter reply and the event all arrived");
        assert!(c.status().deafened);
    }

    #[tokio::test]
    async fn insecure_mode_accepts_legacy_clients() {
        let (addr, _c) = spawn_server(IpcAuth::Insecure).await;
        let mut ws = open(addr, false).await.expect("legacy handshake");
        let r = rpc(&mut ws, json!({ "jsonrpc": "2.0", "id": 1, "method": "get_status" })).await.unwrap();
        assert_eq!(r["result"]["connected"], json!(false));
    }
}
