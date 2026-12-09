//! Local WebSocket JSON-RPC 2.0 bridge between the WebView UI and the native media engine.
//!
//! The UI sends control commands and receives asynchronous [`MediaEvent`]
//! notifications (`{"jsonrpc":"2.0","method":"media_event","params":{"event":..,"data":..}}`)
//! without ever touching raw audio/video frames.
//!
//! Methods: `get_status` (includes the participant roster), `join_room`, `leave_room`, `set_mic_muted`,
//! `set_deafened`, `set_participant_volume`, `set_participant_muted`,
//! `set_stream_volume`, `set_voice_volume`, `set_voice_leveling`,
//! `set_input_gain`, `get_input_level`,
//! `list_devices`, `set_audio_settings`, `list_capture_sources`,
//! `start_screen_share`, `stop_screen_share`.

use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::{Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;
use tokio_tungstenite::accept_async;
use tokio_tungstenite::tungstenite::Message;
use tracing::{error, info, warn};

use crate::audio::list_audio_devices;
use crate::capture::{list_capture_sources, CaptureConfig};
use crate::livekit_client::{AudioSettingsUpdate, LiveKitClient, MediaEvent};

/// Default loopback address for the local UI-to-native-client WebSocket bridge.
pub const DEFAULT_IPC_ADDR: &str = "127.0.0.1:47821";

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

#[derive(Debug, Default, Deserialize)]
struct SetAudioSettingsParams {
    #[serde(default)]
    input_device_id: Option<String>,
    #[serde(default)]
    output_device_id: Option<String>,
    #[serde(default)]
    rnnoise_enabled: Option<bool>,
    #[serde(default)]
    stereo_music_mode: Option<bool>,
}

impl From<SetAudioSettingsParams> for AudioSettingsUpdate {
    fn from(p: SetAudioSettingsParams) -> Self {
        Self {
            input_device_id: p.input_device_id,
            output_device_id: p.output_device_id,
            rnnoise_enabled: p.rnnoise_enabled,
            stereo_music_mode: p.stereo_music_mode,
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
    /// `"motion"` (games/video) or `"detail"` (text/UI, default).
    #[serde(default)]
    content_hint: Option<String>,
    #[serde(default)]
    preview_frames: Option<bool>,
}

impl StartScreenShareParams {
    /// Builds a sanitized [`CaptureConfig`] (defaults from `CaptureConfig::default()`)
    /// and whether system audio was requested.
    fn into_config(self) -> (CaptureConfig, bool) {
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
        };
        (cfg, self.include_system_audio.unwrap_or(false))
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
pub async fn serve_ipc(addr: SocketAddr, client: Arc<LiveKitClient>) -> Result<()> {
    let listener = TcpListener::bind(addr)
        .await
        .with_context(|| format!("Failed to bind IPC WebSocket listener on {addr}"))?;

    info!(%addr, "Native media IPC server listening");

    loop {
        match listener.accept().await {
            Ok((stream, peer)) => {
                let client_clone = Arc::clone(&client);
                tokio::spawn(async move {
                    if let Err(err) = handle_connection(stream, peer, client_clone).await {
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

async fn handle_connection(
    stream: TcpStream,
    peer: SocketAddr,
    client: Arc<LiveKitClient>,
) -> Result<()> {
    let ws_stream = accept_async(stream)
        .await
        .context("WebSocket handshake failed")?;
    info!(%peer, "UI connected to native media IPC");

    let (mut ws_tx, mut ws_rx) = ws_stream.split();
    let mut events_rx = client.subscribe();

    loop {
        tokio::select! {
            msg = ws_rx.next() => {
                match msg {
                    Some(Ok(Message::Text(text))) => {
                        let response = dispatch_rpc(&text, &client).await;
                        if let Some(resp_json) = response {
                            ws_tx.send(Message::Text(resp_json.into())).await?;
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
            ev = events_rx.recv() => {
                match ev {
                    Ok(media_event) => {
                        let notification = serialize_event(&media_event);
                        ws_tx.send(Message::Text(notification.into())).await?;
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        warn!(skipped, "IPC event subscriber lagged; dropped events");
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }

    Ok(())
}

async fn dispatch_rpc(raw: &str, client: &LiveKitClient) -> Option<String> {
    let req: JsonRpcRequest = match serde_json::from_str(raw) {
        Ok(r) => r,
        Err(err) => {
            return Some(encode_error(
                Value::Null,
                -32700,
                format!("Invalid JSON-RPC payload: {err}"),
            ));
        }
    };

    let id = req.id.unwrap_or(Value::Null);

    let method = req.method.as_str();
    let params = req.params;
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
                let (cfg, include_system_audio) = p.into_config();
                client
                    .start_screen_share(cfg, include_system_audio)
                    .await
                    .map(|_| ok())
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

    async fn call(client: &LiveKitClient, raw: Value) -> Value {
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
        assert!(audio);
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
            }
        );
    }

    #[test]
    fn start_screen_share_defaults_and_clamping() {
        let (cfg, audio) =
            parse_params::<StartScreenShareParams>("start_screen_share", Value::Null)
                .unwrap()
                .into_config();
        assert!(!audio);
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
    fn deserializes_partial_audio_settings() {
        let p: SetAudioSettingsParams =
            serde_json::from_value(json!({ "rnnoise_enabled": true })).unwrap();
        let u: AudioSettingsUpdate = p.into();
        assert_eq!(u.rnnoise_enabled, Some(true));
        assert_eq!(u.input_device_id, None);
        assert_eq!(u.stereo_music_mode, None);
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
                "connected": false,
                "room": null,
                "mic_muted": true,
                "deafened": true,
                "screen_sharing": false,
                "local_identity": null,
                "participants": []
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
}
