//! LiveKit Rust SDK integration for room connectivity and native media tracks.
//!
//! * Publishes the microphone `LocalAudioTrack` fed by [`AudioPipeline`]
//!   (which also renders the shared [`AudioMixer`] on the output device).
//! * Subscribes to every remote audio track through `NativeAudioStream` and
//!   pumps its PCM into the [`AudioMixer`] (per-participant volume / mute,
//!   global deafen).
//! * Publishes the screen-share `LocalVideoTrack` fed by
//!   [`ScreenCaptureSession`] (I420 frames, explicit `VideoEncoding`) and,
//!   optionally, a `TrackSource::ScreenshareAudio` track fed by
//!   [`SystemAudioCapture`] (which excludes/subtracts Discord 2 voices).
//! * Forwards active-speaker updates and the participant roster (identity,
//!   name, mic / screen-share state), ignoring `*-viewer` sessions, so the UI
//!   can render participant cards even when its WebView has no WebRTC.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, Weak};

use anyhow::{anyhow, bail, Context, Result};
use futures_util::StreamExt;
use livekit::options::{
    AudioEncoding, DegradationPreference, TrackPublishOptions, VideoCodec, VideoEncoderBackend,
    VideoEncoding, VideoPreset,
};
use livekit::prelude::*;
use livekit::webrtc::audio_frame::AudioFrame;
use livekit::webrtc::audio_source::native::NativeAudioSource;
use livekit::webrtc::audio_stream::native::NativeAudioStream;
use livekit::webrtc::prelude::{AudioSourceOptions, I420Buffer, VideoFrame, VideoRotation};
use livekit::webrtc::video_source::native::NativeVideoSource;
use livekit::webrtc::video_source::{RtcVideoSource, VideoResolution};
use serde::Serialize;
use tokio::sync::{broadcast, mpsc, watch, Mutex};
use tokio::task::JoinHandle;
use tracing::{debug, error, info, warn};

use crate::audio::{AudioConfig, AudioPipeline, RuntimeAudioSettings};
use crate::capture::{CaptureConfig, CaptureRest, CapturedI420Frame, ScreenCaptureSession};
use crate::mixer::AudioMixer;
use crate::system_audio::{
    SystemAudioCapture, SYSTEM_AUDIO_CHANNELS, SYSTEM_AUDIO_FRAME_SAMPLES, SYSTEM_AUDIO_SAMPLE_RATE,
};

/// Format requested from `NativeAudioStream` for remote tracks (matches the mixer).
pub const REMOTE_AUDIO_SAMPLE_RATE: u32 = 48_000;
pub const REMOTE_AUDIO_CHANNELS: u16 = 2;

/// Channels requested from NetEq for a remote track (T13, audit 2): microphones are
/// mono, so decoding them in stereo only doubled the mixing work; the mixer up-mixes.
/// Stereo for stream audio and for music-mode microphones (web: `TF_STEREO`; both web
/// and native music mode disable DTX: `TF_NO_DTX`).
fn remote_audio_channels(source: TrackSource, features: &[AudioTrackFeature]) -> u16 {
    let stereo = features
        .iter()
        .any(|f| matches!(f, AudioTrackFeature::TfStereo | AudioTrackFeature::TfNoDtx));
    if source == TrackSource::Microphone && !stereo {
        1
    } else {
        REMOTE_AUDIO_CHANNELS
    }
}
/// Opus bitrate for the system-audio track (music quality, stereo).
const SCREEN_AUDIO_BITRATE_BPS: u64 = 128_000;
/// Opus bitrate for stereo music mode on the microphone track (matches web
/// `AudioPresets.musicHighQualityStereo`, A5).
const MIC_MUSIC_MODE_BITRATE_BPS: u64 = 128_000;
/// Common LiveKit stream id for screen-share video + system audio so remote browsers
/// keep both tracks in the same MediaStream / lip-sync group (S1).
const SCREEN_STREAM_ID: &str = "screen";
/// Common LiveKit stream id for microphone/camera tracks (matches the JS SDK, S1).
const CAMERA_STREAM_ID: &str = "camera";

/// High-level events emitted by the native media engine toward the UI over IPC.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "event", content = "data", rename_all = "snake_case")]
pub enum MediaEvent {
    ConnectionStateChanged { state: String, room: Option<String> },
    MicMutedChanged { muted: bool },
    DeafenedChanged { deafened: bool },
    ScreenShareStateChanged { active: bool },
    ApplicationAudioUnavailable,
    /// Periodic downscaled local preview frame while native screen share is active.
    ScreenPreviewFrame { width: u32, height: u32, data_url: String },
    ActiveSpeakersChanged { speaker_ids: Vec<String> },
    /// Full roster (local participant first), sent on join and whenever a
    /// participant joins/leaves, (un)mutes or (un)publishes a track.
    ParticipantsChanged { participants: Vec<ParticipantInfo> },
    /// The engine opened, lost, re-opened or switched an audio device (`kind`:
    /// input/output; `state`: opened/unavailable/lost/reopened/switched, see
    /// [`crate::audio::AudioDeviceEvent`]; `device_id`: UI id in use, `None` = default).
    AudioDeviceChanged { kind: String, state: String, device_id: Option<String> },
    /// The hardware screen-share encoder fell back to software on `software_layers` of
    /// `layers` simulcast layers (`encoder` = libwebrtc's implementation name); `limited`
    /// = the share was lowered to the software budget (720p30, no mid layer).
    ScreenShareEncoderFallback { encoder: String, software_layers: u32, layers: u32, limited: bool },
    Error { message: String },
    /// Full state (same as `get_status`), sent only to an IPC client that fell behind
    /// and lost events, so it can replace whatever state it missed (audit N2).
    StatusResync(ClientStatus),
    /// Diagnostic figures for the server's logs ([`crate::diag_events`]): the UI forwards them as is.
    Diagnostics { area: String, ev: String, level: String, fields: serde_json::Value },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ScreenShareAudioMode {
    None,
    System,
    Application,
}

/// One (non-viewer) room participant as seen by the native engine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ParticipantInfo {
    pub identity: String,
    pub name: String,
    /// `true` for this native client's own participant.
    pub is_local: bool,
    /// No unmuted microphone publication (or, for us, the native mic is muted).
    pub mic_muted: bool,
    pub screen_sharing: bool,
}

/// Version of the IPC contract (methods, params, events). Bump it on any change the
/// UI must know about; the UI compares it with the one it was built for (audit N16).
pub const IPC_PROTOCOL_VERSION: u32 = 2;
/// Version of this engine build.
pub const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Snapshot returned by the `get_status` RPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ClientStatus {
    /// [`ENGINE_VERSION`].
    pub engine_version: &'static str,
    /// [`IPC_PROTOCOL_VERSION`].
    pub protocol: u32,
    pub connected: bool,
    pub room: Option<String>,
    pub mic_muted: bool,
    pub deafened: bool,
    pub screen_sharing: bool,
    /// Identity of the native participant while connected.
    pub local_identity: Option<String>,
    /// Current roster (same content as the last `participants_changed`).
    pub participants: Vec<ParticipantInfo>,
    /// `false` while no microphone opens (listen-only; the engine keeps retrying).
    pub mic_available: bool,
    /// `false` while no speaker opens (the engine keeps retrying).
    pub output_available: bool,
}

impl Default for ClientStatus {
    fn default() -> Self {
        Self {
            engine_version: ENGINE_VERSION,
            protocol: IPC_PROTOCOL_VERSION,
            connected: false,
            room: None,
            mic_muted: false,
            deafened: false,
            screen_sharing: false,
            local_identity: None,
            participants: Vec::new(),
            mic_available: true,
            output_available: true,
        }
    }
}

/// Partial update of [`RuntimeAudioSettings`] (only `Some` fields change).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AudioSettingsUpdate {
    pub input_device_id: Option<String>,
    pub output_device_id: Option<String>,
    pub rnnoise_enabled: Option<bool>,
    pub ai_noise_model: Option<crate::audio::AiNoiseModel>,
    pub ai_attenuation_db: Option<u8>,
    pub stereo_music_mode: Option<bool>,
    pub voice_filters: Option<crate::audio::VoiceFilterSettings>,
}

impl AudioSettingsUpdate {
    /// Applies the update; empty device ids mean "system default".
    pub fn apply_to(&self, settings: &mut RuntimeAudioSettings) {
        if let Some(id) = &self.input_device_id {
            settings.input_device_id = (!id.is_empty()).then(|| id.clone());
        }
        if let Some(id) = &self.output_device_id {
            settings.output_device_id = (!id.is_empty()).then(|| id.clone());
        }
        if let Some(v) = self.rnnoise_enabled {
            settings.rnnoise_enabled = v;
        }
        if let Some(v) = self.ai_noise_model {
            settings.ai_noise_model = v;
        }
        if let Some(v) = self.ai_attenuation_db {
            settings.ai_attenuation_db = Some(v);
        }
        if let Some(v) = self.stereo_music_mode {
            settings.stereo_music_mode = v;
        }
        if let Some(v) = self.voice_filters {
            settings.voice_filters = v;
        }
    }
}

/// `true` for the WebView's video-only *viewer* session (`user-<id>-viewer`
/// or `metadata.isViewer === true`), which must never count as a speaker.
pub fn is_viewer_participant(identity: &str, metadata: &str) -> bool {
    if identity.ends_with("-viewer") {
        return true;
    }
    serde_json::from_str::<serde_json::Value>(metadata)
        .ok()
        .and_then(|m| m.get("isViewer").and_then(serde_json::Value::as_bool))
        .unwrap_or(false)
}

/// Display name, falling back to the identity when the token carries none.
fn display_name(name: &str, identity: &str) -> String {
    if name.trim().is_empty() {
        identity.to_string()
    } else {
        name.to_string()
    }
}

/// Orders remote participants by display name (case-insensitive), then identity.
fn sort_remote_participants(list: &mut [ParticipantInfo]) {
    list.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.identity.cmp(&b.identity))
    });
}

/// Builds the roster: local participant first, then every non-viewer remote.
fn participants_snapshot(room: &Room, local_mic_muted: bool) -> Vec<ParticipantInfo> {
    let local = room.local_participant();
    let local_identity = local.identity().to_string();
    let local_screen = local
        .track_publications()
        .values()
        .any(|p| p.source() == TrackSource::Screenshare);
    let mut remotes: Vec<ParticipantInfo> = room
        .remote_participants()
        .into_values()
        .filter_map(|p| {
            let identity = p.identity().to_string();
            if is_viewer_participant(&identity, &p.metadata()) {
                return None;
            }
            let pubs = p.track_publications();
            let has = |source: TrackSource| {
                pubs.values()
                    .any(|t| t.source() == source && !t.is_muted())
            };
            Some(ParticipantInfo {
                name: display_name(&p.name(), &identity),
                mic_muted: !has(TrackSource::Microphone),
                screen_sharing: has(TrackSource::Screenshare),
                is_local: false,
                identity,
            })
        })
        .collect();
    sort_remote_participants(&mut remotes);

    let mut list = Vec::with_capacity(remotes.len() + 1);
    list.push(ParticipantInfo {
        name: display_name(&local.name(), &local_identity),
        identity: local_identity,
        is_local: true,
        mic_muted: local_mic_muted,
        screen_sharing: local_screen,
    });
    list.extend(remotes);
    list
}

/// Recomputes the roster and emits `participants_changed` if it changed.
fn refresh_participants(
    room: &Room,
    status: &StdMutex<ClientStatus>,
    events_tx: &broadcast::Sender<MediaEvent>,
) {
    let mic_muted = lock_std(status).mic_muted;
    let participants = participants_snapshot(room, mic_muted);
    {
        let mut st = lock_std(status);
        st.local_identity = participants.first().map(|p| p.identity.clone());
        if st.participants == participants {
            return;
        }
        st.participants = participants.clone();
    }
    let _ = events_tx.send(MediaEvent::ParticipantsChanged { participants });
}

/// Clears the roster (on leave/disconnect) and tells the UI.
fn clear_participants(status: &StdMutex<ClientStatus>, events_tx: &broadcast::Sender<MediaEvent>) {
    {
        let mut st = lock_std(status);
        st.local_identity = None;
        if st.participants.is_empty() {
            return;
        }
        st.participants.clear();
    }
    let _ = events_tx.send(MediaEvent::ParticipantsChanged {
        participants: Vec::new(),
    });
}

/// Mirrors the native mute state on the LiveKit publication so other clients
/// (cards, mute icons) see it; the pipeline itself also sends silence.
fn set_mic_publication_muted(room: &Room, track_sid: &TrackSid, muted: bool) {
    if let Some(publication) = room.local_participant().track_publications().get(track_sid) {
        if publication.is_muted() != muted {
            if muted {
                publication.mute();
            } else {
                publication.unmute();
            }
        }
    }
}

/// Mixer key for a remote audio track. Microphones use the bare identity so
/// `set_participant_volume/muted(identity)` applies; other sources (e.g. a
/// remote screen-share audio) get their own buffer so streams never interleave.
fn mixer_key(identity: &str, source: TrackSource, sid: &TrackSid) -> String {
    match source {
        TrackSource::Microphone | TrackSource::Unknown => identity.to_string(),
        _ => format!("{identity}#{sid}"),
    }
}

/// Microphone capture → WebRTC publication chain.
struct MicChain {
    pipeline: AudioPipeline,
    pump_task: JoinHandle<()>,
    source: NativeAudioSource,
    config: AudioConfig,
    track_sid: TrackSid,
}

struct ActiveRoom {
    room: Arc<Room>,
    /// Cleared by the room-events task when the server drops the session.
    alive: Arc<AtomicBool>,
    mic: Option<MicChain>,
    room_events_task: JoinHandle<()>,
    screen_share: Option<ActiveScreenShare>,
}

struct ActiveScreenShare {
    /// Identifies this share so a late "capture ended" signal from an older
    /// share never stops a newer one.
    generation: u64,
    capture_session: ScreenCaptureSession,
    video_pump_task: JoinHandle<()>,
    /// Logs sender-side encoder/bitrate stats (see `screen_stats`).
    stats_task: JoinHandle<()>,
    /// Watches the dynacast layers and rests the capture while none is active (T2).
    dynacast_task: JoinHandle<()>,
    track_sid: TrackSid,
    audio: Option<ScreenShareAudio>,
}

struct ScreenShareAudio {
    capture: SystemAudioCapture,
    pump_task: JoinHandle<()>,
    track_sid: TrackSid,
}

/// Thread-safe controller for the LiveKit room and native media pipelines.
pub struct LiveKitClient {
    state: Mutex<Option<ActiveRoom>>,
    mixer: Arc<AudioMixer>,
    settings: StdMutex<RuntimeAudioSettings>,
    status: Arc<StdMutex<ClientStatus>>,
    /// Set while the (possibly slow, portal-driven) capture start runs unlocked.
    screen_share_starting: AtomicBool,
    /// Source of [`ActiveScreenShare::generation`].
    share_generation: AtomicU64,
    /// Bumped by every `stop_screen_share` request as it arrives (N1): a start that
    /// was waiting on the portal and sees a different value gives up.
    share_start_epoch: AtomicU64,
    events_tx: broadcast::Sender<MediaEvent>,
    /// Identities whose screen share the UI has hidden (audit 2, T7): their
    /// `screen_share_audio` is not subscribed, like Discord, which only plays a
    /// stream's audio while you watch it. Kept across rooms; the UI resends it.
    hidden_screen_audio: HiddenScreenAudio,
    /// Visibility of the UI that consumes fallback thumbnails, independent of the sender.
    screen_preview_visible: watch::Sender<bool>,
    /// Lets background tasks (room events, video pump) run end-of-session
    /// cleanup on the client without keeping it alive.
    weak_self: Weak<Self>,
}

impl LiveKitClient {
    /// Creates a new [`LiveKitClient`] that plays remote audio through `mixer`,
    /// along with a broadcast receiver for UI events.
    pub fn new(mixer: Arc<AudioMixer>) -> (Arc<Self>, broadcast::Receiver<MediaEvent>) {
        let (events_tx, events_rx) = broadcast::channel(128);
        crate::diag_events::set_sender(events_tx.clone());
        let client = Arc::new_cyclic(|weak_self| Self {
            state: Mutex::new(None),
            mixer,
            settings: StdMutex::new(RuntimeAudioSettings::default()),
            status: Arc::new(StdMutex::new(ClientStatus::default())),
            screen_share_starting: AtomicBool::new(false),
            share_generation: AtomicU64::new(0),
            share_start_epoch: AtomicU64::new(0),
            events_tx,
            hidden_screen_audio: HiddenScreenAudio::default(),
            screen_preview_visible: watch::channel(true).0,
            weak_self: weak_self.clone(),
        });
        let device_events = client.events_tx.clone();
        let device_status = Arc::clone(&client.status);
        crate::audio::set_device_event_sink(move |e| {
            apply_device_availability(&mut lock_std(&device_status), &e);
            let _ = device_events.send(MediaEvent::AudioDeviceChanged {
                kind: e.kind.to_string(),
                state: e.state.to_string(),
                device_id: e.device_id,
            });
        });
        (client, events_rx)
    }

    /// Subscribes to [`MediaEvent`] notifications.
    pub fn subscribe(&self) -> broadcast::Receiver<MediaEvent> {
        self.events_tx.subscribe()
    }

    /// Pause/resume local thumbnails without changing capture or publishing state.
    pub fn set_screen_preview_visible(&self, visible: bool) {
        self.screen_preview_visible.send_if_modified(|current| {
            if *current == visible {
                return false;
            }
            *current = visible;
            true
        });
    }

    /// Current connection / media state (never blocks on LiveKit I/O).
    pub fn status(&self) -> ClientStatus {
        lock_std(&self.status).clone()
    }

    /// Current audio settings.
    pub fn audio_settings(&self) -> RuntimeAudioSettings {
        lock_std(&self.settings).clone()
    }

    /// Connects to a LiveKit room using the JWT issued by `/api/media/livekit-token`
    /// and immediately starts publishing the native microphone track.
    pub async fn join_room(&self, url: &str, token: &str) -> Result<()> {
        let mut guard = self.state.lock().await;
        if let Some(active) = guard.as_ref() {
            if active.alive.load(Ordering::Relaxed) {
                bail!("Already connected to a LiveKit room; call leave_room first");
            }
            // The server dropped us earlier: clean up the stale session first.
            if let Some(stale) = guard.take() {
                self.teardown(stale).await;
            }
        }

        self.emit(MediaEvent::ConnectionStateChanged {
            state: "connecting".to_string(),
            room: None,
        });

        match self.connect_and_publish(url, token).await {
            Ok(active) => {
                let room_name = active.room.name().to_string();
                let room = Arc::clone(&active.room);
                *guard = Some(active);
                {
                    let mut st = lock_std(&self.status);
                    st.connected = true;
                    st.room = Some(room_name.clone());
                    st.screen_sharing = false;
                    st.participants.clear();
                }
                self.emit(MediaEvent::ConnectionStateChanged {
                    state: "connected".to_string(),
                    room: Some(room_name),
                });
                // Initial roster (participants already in the room).
                refresh_participants(&room, &self.status, &self.events_tx);
                Ok(())
            }
            Err(err) => {
                // Never leave the UI stuck in "connecting".
                self.emit(MediaEvent::Error {
                    message: format!("{err:#}"),
                });
                self.emit(MediaEvent::ConnectionStateChanged {
                    state: "disconnected".to_string(),
                    room: None,
                });
                Err(err)
            }
        }
    }

    async fn connect_and_publish(&self, url: &str, token: &str) -> Result<ActiveRoom> {
        let (room, room_events) = Room::connect(url, token, native_room_options())
            .await
            .context("Failed to connect to LiveKit room")?;
        let room = Arc::new(room);
        let room_name = room.name().to_string();
        info!(room = %room_name, "Connected to LiveKit room");

        let alive = Arc::new(AtomicBool::new(true));
        let room_events = run_room_events(
            room_events,
            Arc::clone(&room),
            room_name,
            Arc::clone(&self.mixer),
            self.events_tx.clone(),
            Arc::clone(&self.status),
            Arc::clone(&alive),
            self.weak_self.clone(),
            self.hidden_screen_audio.clone(),
        );
        // Transport/mic figures for the server's logs live as long as the session's events.
        let session_stats = crate::session_stats::run_session_stats(Arc::clone(&room));
        let room_events_task = tokio::spawn(async move {
            tokio::select! {
                _ = room_events => {}
                _ = session_stats => {}
            }
        });

        let settings = self.audio_settings();
        // No microphone (or one that fails to open) must not cost the call: join
        // listen-only and let the pipeline retry (`mic_available` tells the UI).
        let mic = match start_mic_chain(&room, &settings, &self.mixer, None, false).await {
            Ok(mic) => mic,
            Err(err) => {
                room_events_task.abort();
                let _ = room.close().await;
                return Err(err);
            }
        };
        let muted = self.status().mic_muted;
        mic.pipeline.set_muted(muted);
        set_mic_publication_muted(&room, &mic.track_sid, muted);

        Ok(ActiveRoom {
            room,
            alive,
            mic: Some(mic),
            room_events_task,
            screen_share: None,
        })
    }

    /// Stops all active media pipelines and disconnects from the LiveKit room.
    pub async fn leave_room(&self) -> Result<()> {
        let mut guard = self.state.lock().await;
        let Some(active) = guard.take() else {
            return Ok(());
        };
        self.teardown(active).await;
        self.emit(MediaEvent::ConnectionStateChanged {
            state: "disconnected".to_string(),
            room: None,
        });
        info!("Left LiveKit room cleanly");
        Ok(())
    }

    /// End-of-session cleanup when the *server* ends the session (kicked, room
    /// closed, network loss after reconnect attempts): releases the microphone,
    /// screen capture and system audio exactly like [`Self::leave_room`].
    /// `alive` identifies the room that dropped, so a newer room is untouched.
    async fn release_dropped_room(&self, alive: &Arc<AtomicBool>) {
        let mut guard = self.state.lock().await;
        let is_same_room = guard
            .as_ref()
            .is_some_and(|active| Arc::ptr_eq(&active.alive, alive));
        if !is_same_room {
            return;
        }
        if let Some(active) = guard.take() {
            self.teardown(active).await;
            info!("Released native media after the server ended the session");
        }
    }

    /// Stops screen share `generation` when its capture ended on its own (the
    /// shared window was closed, the display was unplugged, the capture backend
    /// failed). No-op if that share was already stopped or replaced.
    async fn stop_ended_screen_share(&self, generation: u64) {
        let mut guard = self.state.lock().await;
        let Some(active) = guard.as_mut() else {
            return;
        };
        if !active
            .screen_share
            .as_ref()
            .is_some_and(|share| share.generation == generation)
        {
            return;
        }
        if let Some(share) = active.screen_share.take() {
            stop_screen_share_chain(&active.room, share).await;
            lock_std(&self.status).screen_sharing = false;
            self.emit(MediaEvent::Error {
                message: "Screen capture ended (the shared window or screen is no longer available)"
                    .to_string(),
            });
            self.emit(MediaEvent::ScreenShareStateChanged { active: false });
            refresh_participants(&active.room, &self.status, &self.events_tx);
            warn!("Screen capture ended on its own; stopped the screen share");
        }
    }

    async fn teardown(&self, mut active: ActiveRoom) {
        if let Some(share) = active.screen_share.take() {
            stop_screen_share_chain(&active.room, share).await;
            self.emit(MediaEvent::ScreenShareStateChanged { active: false });
        }
        if let Some(mic) = active.mic.take() {
            mic.pump_task.abort();
            let pipeline = mic.pipeline;
            stop_blocking("microphone pipeline", move || pipeline.stop()).await;
        }
        active.room_events_task.abort();

        if let Err(err) = active.room.close().await {
            warn!(error = %err, "Error closing LiveKit room");
        }

        {
            let mut st = lock_std(&self.status);
            st.connected = false;
            st.room = None;
            st.screen_sharing = false;
        }
        clear_participants(&self.status, &self.events_tx);
    }

    /// Atomically mutes or unmutes the local microphone. The preference is
    /// remembered and applied to future rooms as well.
    pub async fn set_mic_muted(&self, muted: bool) -> Result<()> {
        lock_std(&self.status).mic_muted = muted;
        let guard = self.state.lock().await;
        if let Some(active) = guard.as_ref() {
            if let Some(mic) = active.mic.as_ref() {
                mic.pipeline.set_muted(muted);
                set_mic_publication_muted(&active.room, &mic.track_sid, muted);
            }
        }
        self.emit(MediaEvent::MicMutedChanged { muted });
        if let Some(active) = guard.as_ref() {
            refresh_participants(&active.room, &self.status, &self.events_tx);
        }
        Ok(())
    }

    /// Silences (or restores) all remote audio playback.
    pub fn set_deafened(&self, deafened: bool) {
        self.mixer.set_deafened(deafened);
        lock_std(&self.status).deafened = deafened;
        self.emit(MediaEvent::DeafenedChanged { deafened });
    }

    /// Sets a remote participant's local playback volume (`1.0` = 100 %).
    pub fn set_participant_volume(&self, identity: &str, volume: f32) {
        self.mixer.set_participant_volume(identity, volume);
    }

    /// Locally mutes/unmutes a remote participant.
    pub fn set_participant_muted(&self, identity: &str, muted: bool) {
        self.mixer.set_participant_muted(identity, muted);
    }

    /// Local playback volume of a participant's stream (screen share) audio,
    /// separate from their voice (`1.0` = 100 %).
    pub fn set_stream_volume(&self, identity: &str, volume: f32) {
        self.mixer.set_stream_volume(identity, volume);
    }

    /// Sets the identities whose screen share is hidden in the UI (T7) and
    /// (un)subscribes their `screen_share_audio` in the current room to match.
    pub async fn set_hidden_screen_shares(&self, identities: Vec<String>) {
        let next: HashSet<String> = identities
            .into_iter()
            .map(|i| i.trim().to_string())
            .filter(|i| !i.is_empty())
            .collect();
        {
            let mut hidden = lock_std(&self.hidden_screen_audio.0);
            if *hidden == next {
                return;
            }
            info!(hidden = ?next, "Screen-share audio follows watched streams (T7)");
            *hidden = next;
        }
        let guard = self.state.lock().await;
        if let Some(active) = guard.as_ref() {
            for participant in active.room.remote_participants().into_values() {
                for publication in participant.track_publications().into_values() {
                    maybe_subscribe_audio(&participant, &publication, &self.hidden_screen_audio);
                }
            }
        }
    }

    /// General gain of all voices (`1.0` = 100 %, limited so boosts never clip).
    pub fn set_voice_volume(&self, volume: f32) {
        self.mixer.set_voice_volume(volume);
    }

    /// Microphone input gain (`1.0` = 100 %, soft-limited above unity).
    pub fn set_input_gain(&self, gain: f32) {
        self.mixer.input_controls().set_gain(gain);
    }

    /// Microphone peak level (0..1) since the previous call, for the UI meter.
    pub fn take_input_level(&self) -> f32 {
        self.mixer.input_controls().take_level()
    }

    /// Per-voice automatic leveling of remote microphones.
    pub fn set_voice_leveling(&self, enabled: bool) {
        self.mixer.set_voice_leveling(enabled);
    }

    /// Updates audio settings. Noise suppression toggles live; device or
    /// stereo-mode changes restart the audio pipeline (republishing the mic
    /// track only if its channel layout changed).
    pub async fn set_audio_settings(
        &self,
        update: AudioSettingsUpdate,
    ) -> Result<RuntimeAudioSettings> {
        let mut guard = self.state.lock().await;

        let previous = self.audio_settings();
        let mut next = previous.clone();
        update.apply_to(&mut next);
        *lock_std(&self.settings) = next.clone();
        // Voice filters live in the mixer's input controls: applied at once, also before
        // joining, and kept across pipeline restarts.
        self.mixer.input_controls().set_voice_filters(next.voice_filters);
        self.mixer.input_controls().set_ai_attenuation_db(next.ai_attenuation_db);

        let Some(active) = guard.as_mut() else {
            return Ok(next);
        };

        let needs_restart = next.input_device_id != previous.input_device_id
            || next.output_device_id != previous.output_device_id
            || next.stereo_music_mode != previous.stereo_music_mode
            || active.mic.is_none();

        if !needs_restart {
            if let Some(mic) = active.mic.as_ref() {
                mic.pipeline.set_ai_noise_model(next.ai_noise_model);
                mic.pipeline.set_rnnoise_enabled(next.rnnoise_enabled);
            }
            return Ok(next);
        }

        let muted = self.status().mic_muted;
        let old = active.mic.take();
        let reuse = old
            .as_ref()
            .map(|m| (m.source.clone(), m.config, m.track_sid.clone()));
        if let Some(old) = old {
            old.pump_task.abort();
            let pipeline = old.pipeline;
            stop_blocking("microphone pipeline", move || pipeline.stop()).await;
        }

        // A microphone the user just picked must open, or the previous one comes back.
        let require_input = next.input_device_id != previous.input_device_id;
        match start_mic_chain(&active.room, &next, &self.mixer, reuse.clone(), require_input).await {
            Ok(mic) => {
                mic.pipeline.set_muted(muted);
                set_mic_publication_muted(&active.room, &mic.track_sid, muted);
                active.mic = Some(mic);
                Ok(next)
            }
            Err(err) => {
                warn!(error = %err, "Audio restart failed; reverting to previous settings");
                *lock_std(&self.settings) = previous.clone();
                match start_mic_chain(&active.room, &previous, &self.mixer, reuse, false).await {
                    Ok(mic) => {
                        mic.pipeline.set_muted(muted);
                        set_mic_publication_muted(&active.room, &mic.track_sid, muted);
                        active.mic = Some(mic);
                    }
                    Err(revert_err) => {
                        error!(error = %revert_err, "Failed to restore previous audio pipeline");
                        self.emit(MediaEvent::Error {
                            message: format!("Audio pipeline stopped: {revert_err:#}"),
                        });
                    }
                }
                Err(err)
            }
        }
    }

    /// Current value of the screen-share start epoch (see `share_start_epoch`).
    pub fn screen_share_start_epoch(&self) -> u64 {
        self.share_start_epoch.load(Ordering::Acquire)
    }

    /// Cancels any screen-share start already under way: it stops at its next check
    /// instead of publishing. Called when a `stop_screen_share` request arrives.
    pub fn cancel_pending_screen_share_start(&self) {
        self.share_start_epoch.fetch_add(1, Ordering::AcqRel);
    }

    /// Starts native OS screen capture and publishes it as a LiveKit
    /// screenshare track (plus optional system audio). `start_epoch` is
    /// [`Self::screen_share_start_epoch`] when the request arrived.
    pub(crate) async fn start_screen_share(
        &self,
        config: CaptureConfig,
        audio_mode: ScreenShareAudioMode,
        start_epoch: u64,
    ) -> Result<bool> {
        let started_in = {
            let guard = self.state.lock().await;
            let Some(active) = guard.as_ref() else {
                bail!("Not connected to a LiveKit room");
            };
            if active.screen_share.is_some() {
                bail!("Screen share is already active");
            }
            if self.screen_share_starting.swap(true, Ordering::AcqRel) {
                bail!("Screen share is already starting");
            }
            Arc::clone(&active.alive)
        };

        // Cleared on every exit, including a panic or a cancelled request (N13).
        let _starting = StartingFlag(&self.screen_share_starting);
        self.start_screen_share_inner(config, audio_mode, &started_in, start_epoch).await
    }

    async fn start_screen_share_inner(
        &self,
        config: CaptureConfig,
        audio_mode: ScreenShareAudioMode,
        started_in: &Arc<AtomicBool>,
        start_epoch: u64,
    ) -> Result<bool> {
        let encoder = screen_share_encoder();
        let config = if matches!(encoder.0, VideoCodec::VP8) {
            let env_spec = std::env::var("DISCORD2_SOFTWARE_SHARE_MAX").ok();
            if let Some(raw) = env_spec.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if !raw.eq_ignore_ascii_case("off")
                    && !raw.eq_ignore_ascii_case("none")
                    && parse_software_share_spec(raw).is_none()
                {
                    warn!(
                        value = raw,
                        default = ?SOFTWARE_SHARE_DEFAULT_LIMIT,
                        "Invalid DISCORD2_SOFTWARE_SHARE_MAX; using default limit"
                    );
                }
            }
            if let Some(limit) = software_share_limit(env_spec.as_deref()) {
                let clamped = clamp_config_for_software(&config, limit);
                info!(
                    old_width = config.width,
                    old_height = config.height,
                    old_fps = config.fps,
                    old_bitrate_bps = config.bitrate_bps,
                    width = clamped.width,
                    height = clamped.height,
                    fps = clamped.fps,
                    bitrate_bps = clamped.bitrate_bps,
                    "Software VP8 screen share: limiting resolution/fps for CPU"
                );
                clamped
            } else {
                config
            }
        } else {
            config
        };

        // Capture start can block (OS permission prompt / portal picker), so it
        // runs off the async workers and without holding the state lock.
        let (frame_tx, frame_rx) = mpsc::channel::<CapturedI420Frame>(4);
        let capture_cfg = config.clone();
        let application_audio = audio_mode == ScreenShareAudioMode::Application;
        let capture_backend = encoder.1;
        #[cfg_attr(not(target_os = "windows"), allow(unused_mut))]
        let mut capture_session =
            tokio::task::spawn_blocking(move || ScreenCaptureSession::start(capture_cfg, frame_tx, application_audio, capture_backend))
                .await
                .map_err(|e| anyhow!("Screen capture start task panicked: {e}"))?
                .context("Failed to start native screen capture")?;

        let system_audio = if audio_mode != ScreenShareAudioMode::None {
            let (pcm_tx, pcm_rx) = mpsc::channel::<Vec<i16>>(32);
            let mixer = Arc::clone(&self.mixer);
            #[cfg(target_os = "windows")]
            let target = capture_session.window_audio_target.take();
            let started =
                tokio::task::spawn_blocking(move || {
                    if application_audio {
                        #[cfg(target_os = "windows")]
                        return SystemAudioCapture::start_application(
                            target.context("No application audio target")??, mixer, pcm_tx,
                        );
                        #[cfg(not(target_os = "windows"))]
                        bail!("Application audio is only supported on Windows");
                    }
                    SystemAudioCapture::start(mixer, pcm_tx)
                })
                    .await
                    .map_err(|e| anyhow!("System audio start task panicked: {e}"))
                    .and_then(|r| r);
            match started {
                Ok(capture) => {
                    info!(
                        backend = ?capture.backend(),
                        echo_subtraction = capture.backend().uses_echo_subtraction(),
                        "System audio capture started"
                    );
                    Some((capture, pcm_rx))
                }
                Err(err) => {
                    warn!(error = %err, "System audio unavailable; sharing video only");
                    if !application_audio {
                        self.emit(MediaEvent::Error {
                            message: format!("System audio unavailable, sharing video only: {err:#}"),
                        });
                    }
                    None
                }
            }
        } else {
            None
        };

        let mut guard = self.state.lock().await;
        // The portal may have taken up to a minute: the room may be gone or be another
        // one, and the user may have cancelled (N1).
        let abort = share_start_abort_reason(
            guard.as_ref().map(|active| &active.alive),
            started_in,
            start_epoch,
            self.screen_share_start_epoch(),
        );
        let active = match (abort, guard.as_mut()) {
            (None, Some(active)) => active,
            (reason, _) => {
                stop_blocking("screen capture", move || capture_session.stop()).await;
                if let Some((capture, _)) = system_audio {
                    stop_blocking("system audio capture", move || capture.stop()).await;
                }
                bail!(reason.unwrap_or(ShareStartAbort::LeftRoom).message());
            }
        };

        // --- Video track -----------------------------------------------------
        let video_source = NativeVideoSource::new(
            VideoResolution {
                width: config.width,
                height: config.height,
            },
            // Screencast mode favours sharpness; motion content (games) is encoded like video.
            !config.motion,
        );
        // Start pumping frames before publishing so the encoder has input the moment the
        // track goes live (and the capture channel never fills up while we wait for the SFU).
        let generation = self.share_generation.fetch_add(1, Ordering::Relaxed) + 1;
        let pump = run_video_pump(
            frame_rx,
            video_source.clone(),
            self.events_tx.clone(),
            config.preview_frames,
            self.screen_preview_visible.subscribe(),
            config.rest.clone(),
        );
        let weak_client = self.weak_self.clone();
        let video_pump_task = tokio::spawn(async move {
            pump.await;
            // Reached only when the capture closed its channel by itself: an
            // explicit stop aborts this task first.
            if let Some(client) = weak_client.upgrade() {
                tokio::spawn(async move { client.stop_ended_screen_share(generation).await });
            }
        });
        let local_video_track = LocalVideoTrack::create_video_track(
            "screen",
            RtcVideoSource::Native(video_source),
        );
        let publish_opts = screen_share_publish_options(
            config.width,
            config.height,
            config.bitrate_bps,
            config.fps,
            config.motion,
            encoder,
        );
        // Downscale of the lowest layer as published, for the software-fallback limit (P4).
        let low_layer_scale = if config.width > 0 && config.height > 0 {
            let encodings =
                livekit::options::compute_video_encodings(config.width, config.height, &publish_opts);
            (encodings.len() >= 2)
                .then(|| encodings.last().and_then(|e| e.scale_resolution_down_by))
                .flatten()
        } else {
            None
        };
        let lower_layer_heights: Vec<u32> = publish_opts
            .simulcast_layers
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .map(|p| p.height.min(p.width))
            .collect();
        let lower_layers_bps: u64 = publish_opts
            .simulcast_layers
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .map(|p| p.encoding.max_bitrate)
            .sum();

        let publication = match active
            .room
            .local_participant()
            .publish_track(LocalTrack::Video(local_video_track.clone()), publish_opts)
            .await
        {
            Ok(p) => p,
            Err(err) => {
                video_pump_task.abort();
                stop_blocking("screen capture", move || capture_session.stop()).await;
                #[cfg(target_os = "windows")]
                let _ = video_pump_task.await;
                if let Some((capture, _)) = system_audio {
                    stop_blocking("system audio capture", move || capture.stop()).await;
                }
                return Err(anyhow!(err).context("Failed to publish native screenshare track"));
            }
        };
        let track_sid = publication.sid();
        // Games/video: drop to lower steps when the upload cannot carry the configured
        // resolution (resolution_adapt.rs). Reserve the actual lower simulcast layers'
        // bitrate (R1) and keep the lowest layer >= 180p under fixed scaling (E7).
        // Text/UI keeps its resolution.
        let adapt = if config.motion {
            crate::resolution_adapt::ResolutionAdapter::new(
                config.height,
                config.fps,
                config.bitrate_bps,
            )
            .and_then(|a| {
                a.with_simulcast(lower_layers_bps, lower_layer_heights.first().copied())
            })
            .map(|a| {
                if let Some(&lowest) = a.steps().last() {
                    let adapted_lowers = crate::resolution_adapt::effective_layer_heights(
                        config.height,
                        lowest,
                        &lower_layer_heights,
                    );
                    debug!(
                        steps = ?a.steps(),
                        reserved_kbps = (a.reserved_bps() / 1000.0).round() as u32,
                        lowest_step_lower_layers = ?adapted_lowers,
                        "Motion screen-share resolution adapter configured"
                    );
                }
                (a, config.resolution_cap.clone())
            })
        } else {
            None
        };
        // The local BMP preview (UIs without WebRTC) needs every frame, so it never rests.
        let dynacast_task = tokio::spawn(run_dynacast_monitor(
            local_video_track.clone(),
            config.rest.clone(),
            !config.preview_frames,
            config.fps_cap.clone(),
        ));
        let on_fallback = encoder_fallback_handler(
            local_video_track.clone(),
            &config,
            low_layer_scale,
            self.events_tx.clone(),
        );
        let stats_task = tokio::spawn(crate::screen_stats::run_screen_share_stats(
            local_video_track,
            adapt,
            encoder_choice(encoder),
            on_fallback,
            Some((crate::screen_stats::CpuFpsGovernor::new(config.fps), config.fps_cap.clone())),
        ));

        // --- Optional system audio track (non-fatal) -------------------------
        let weak_client = self.weak_self.clone();
        let audio_ended = move || {
            if application_audio {
                if let Some(client) = weak_client.upgrade() {
                    tokio::spawn(async move { client.stop_ended_application_audio(generation).await });
                }
            }
        };
        let audio = match system_audio {
            Some((capture, pcm_rx)) => match publish_screen_audio(&active.room, pcm_rx, audio_ended).await {
                Ok((pump_task, audio_sid)) => Some(ScreenShareAudio {
                    capture,
                    pump_task,
                    track_sid: audio_sid,
                }),
                Err(err) => {
                    stop_blocking("system audio capture", move || capture.stop()).await;
                    warn!(error = %err, "Failed to publish system audio; sharing video only");
                    if !application_audio {
                        self.emit(MediaEvent::Error {
                            message: format!(
                                "Could not publish system audio, sharing video only: {err:#}"
                            ),
                        });
                    }
                    None
                }
            },
            None => None,
        };

        // Capture + encoding must never compete with the game (see `gpu.rs`), unless the
        // encoder runs on the CPU: then lowering the priority only starves it (P7).
        crate::gpu::set_sharing_priority(true, !is_hardware_backend(encoder.1));
        let audio_active = audio.is_some();
        active.screen_share = Some(ActiveScreenShare {
            generation,
            capture_session,
            video_pump_task,
            stats_task,
            dynacast_task,
            track_sid,
            audio,
        });
        lock_std(&self.status).screen_sharing = true;

        self.emit(MediaEvent::ScreenShareStateChanged { active: true });
        refresh_participants(&active.room, &self.status, &self.events_tx);
        info!(
            fps = config.fps,
            bitrate_bps = config.bitrate_bps,
            width = config.width,
            height = config.height,
            "Published native screen-share track"
        );
        Ok(audio_active)
    }

    async fn stop_ended_application_audio(&self, generation: u64) {
        let mut guard = self.state.lock().await;
        let Some(active) = guard.as_mut() else { return };
        let Some(share) = active.screen_share.as_mut().filter(|share| share.generation == generation) else {
            return;
        };
        if let Some(audio) = share.audio.take() {
            self.emit(MediaEvent::ApplicationAudioUnavailable);
            let capture = audio.capture;
            stop_blocking("application audio capture", move || capture.stop()).await;
            if let Err(err) = active.room.local_participant().unpublish_track(&audio.track_sid).await {
                warn!(error = %err, "Failed to unpublish the ended application audio track");
            }
        }
    }

    /// Stops native OS screen capture and unpublishes the screenshare tracks.
    pub async fn stop_screen_share(&self) -> Result<()> {
        let mut guard = self.state.lock().await;
        let Some(active) = guard.as_mut() else {
            return Ok(());
        };

        if let Some(share) = active.screen_share.take() {
            stop_screen_share_chain(&active.room, share).await;
            lock_std(&self.status).screen_sharing = false;
            self.emit(MediaEvent::ScreenShareStateChanged { active: false });
            refresh_participants(&active.room, &self.status, &self.events_tx);
            info!("Stopped native screen-share track");
        }

        Ok(())
    }

    fn emit(&self, event: MediaEvent) {
        let _ = self.events_tx.send(event);
    }
}

/// Keeps `mic_available` / `output_available` in step with the audio device events.
fn apply_device_availability(status: &mut ClientStatus, event: &crate::audio::AudioDeviceEvent) {
    let available = match event.state {
        "lost" | "unavailable" => false,
        "opened" | "reopened" | "switched" => true,
        _ => return,
    };
    match event.kind {
        "input" => status.mic_available = available,
        "output" => status.output_available = available,
        _ => {}
    }
}

fn lock_std<T>(m: &StdMutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poison| poison.into_inner())
}

/// Why a screen-share start that waited on the portal must not publish (N1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ShareStartAbort {
    LeftRoom,
    RoomChanged,
    Cancelled,
}

impl ShareStartAbort {
    fn message(self) -> &'static str {
        match self {
            Self::LeftRoom => "Left the LiveKit room while screen share was starting",
            Self::RoomChanged => "The LiveKit room changed while screen share was starting",
            Self::Cancelled => "Screen share was stopped while it was starting",
        }
    }
}

/// `current`: the `alive` flag of the room there is now, if any. `started_in`: the one
/// of the room where the start began. Same room = same `Arc`, not just "a room".
fn share_start_abort_reason(
    current: Option<&Arc<AtomicBool>>,
    started_in: &Arc<AtomicBool>,
    epoch_then: u64,
    epoch_now: u64,
) -> Option<ShareStartAbort> {
    match current {
        None => Some(ShareStartAbort::LeftRoom),
        Some(alive) if !Arc::ptr_eq(alive, started_in) || !alive.load(Ordering::Relaxed) => {
            Some(ShareStartAbort::RoomChanged)
        }
        Some(_) if epoch_now != epoch_then => Some(ShareStartAbort::Cancelled),
        Some(_) => None,
    }
}

/// Clears the "screen share is starting" flag when dropped, so a panic or a
/// cancelled start never leaves it stuck (audit N13).
struct StartingFlag<'a>(&'a AtomicBool);

impl Drop for StartingFlag<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// Runs a stop that joins OS threads (capture, cpal, WASAPI, portal D-Bus) on the
/// blocking pool, so it never stalls a tokio worker: on a 2-core machine that would
/// starve the remote and microphone audio pumps (audit N3).
async fn stop_blocking<F>(what: &'static str, stop: F)
where
    F: FnOnce() + Send + 'static,
{
    if let Err(err) = tokio::task::spawn_blocking(stop).await {
        warn!(what, error = %err, "Blocking stop task failed");
    }
}

/// Starts the audio pipeline and wires it to a published mic track. Without
/// `require_input` a microphone that does not open leaves the track published but
/// silent (listen-only) until the pipeline opens one. When
/// `reuse` holds a source whose format matches the new pipeline, the existing
/// publication is kept; otherwise the old track is unpublished and a new one
/// is published.
async fn start_mic_chain(
    room: &Room,
    settings: &RuntimeAudioSettings,
    mixer: &Arc<AudioMixer>,
    reuse: Option<(NativeAudioSource, AudioConfig, TrackSid)>,
    require_input: bool,
) -> Result<MicChain> {
    let (pcm_tx, pcm_rx) = mpsc::channel::<Vec<i16>>(32);
    let pipeline_settings = settings.clone();
    let pipeline_mixer = Arc::clone(mixer);
    let pipeline = tokio::task::spawn_blocking(move || {
        AudioPipeline::start(
            AudioConfig::default(),
            pipeline_settings,
            pcm_tx,
            pipeline_mixer,
            require_input,
        )
    })
    .await
    .map_err(|e| anyhow!("Audio pipeline start task panicked: {e}"))?
    .context("Failed to start native audio pipeline")?;
    let config = pipeline.config();

    let (source, track_sid) = match reuse {
        Some((source, old_cfg, sid)) if old_cfg == config => (source, sid),
        other => {
            if let Some((_, _, old_sid)) = other {
                if let Err(err) = room.local_participant().unpublish_track(&old_sid).await {
                    warn!(error = %err, "Failed to unpublish previous microphone track");
                }
            }
            let source = NativeAudioSource::new(
                AudioSourceOptions::default(),
                config.sample_rate,
                config.channels as u32,
                // A3: queue_size_ms = 0 selects the direct fast path in webrtc-sys
                // (`audio_track.cpp`), avoiding the 10 ms repeating timer that injected
                // silence between cpal bursts and accumulated clock-drift latency.
                0,
            );
            let track =
                LocalAudioTrack::create_audio_track("mic", RtcAudioSource::Native(source.clone()));
            let opts = mic_publish_options(settings.stereo_music_mode);
            let publication = match room
                .local_participant()
                .publish_track(LocalTrack::Audio(track), opts)
                .await
            {
                Ok(p) => p,
                Err(err) => {
                    stop_blocking("microphone pipeline", move || pipeline.stop()).await;
                    return Err(anyhow!(err).context("Failed to publish native microphone track"));
                }
            };
            (source, publication.sid())
        }
    };

    let pump_task = tokio::spawn(run_pcm_pump(
        "mic",
        pcm_rx,
        source.clone(),
        config.sample_rate,
        config.channels,
    ));

    Ok(MicChain {
        pipeline,
        pump_task,
        source,
        config,
        track_sid,
    })
}

/// Publish options for the native microphone track.
///
/// Speech mode keeps LiveKit's default 48 kbps preset with DTX + RED for packet-loss
/// resilience. Stereo music mode raises Opus to 128 kbps and disables DTX (so quiet
/// passages aren't cut) and RED (matching LiveKit JS for stereo tracks, A5).
fn mic_publish_options(stereo_music_mode: bool) -> TrackPublishOptions {
    TrackPublishOptions {
        source: TrackSource::Microphone,
        stream: CAMERA_STREAM_ID.to_string(),
        audio_encoding: stereo_music_mode.then_some(AudioEncoding {
            max_bitrate: MIC_MUSIC_MODE_BITRATE_BPS,
        }),
        dtx: !stereo_music_mode,
        red: !stereo_music_mode,
        ..Default::default()
    }
}

/// Publish options for the native screen-share system-audio track: 128 kbps stereo Opus
/// without DTX or RED, sharing the `"screen"` stream id with the screen video track so
/// remote browsers keep them in the same lip-sync group (S1).
fn screen_audio_publish_options() -> TrackPublishOptions {
    TrackPublishOptions {
        source: TrackSource::ScreenshareAudio,
        stream: SCREEN_STREAM_ID.to_string(),
        audio_encoding: Some(AudioEncoding {
            max_bitrate: SCREEN_AUDIO_BITRATE_BPS,
        }),
        dtx: false,
        red: false,
        ..Default::default()
    }
}

/// Publishes the system-audio track and spawns its PCM pump.
async fn publish_screen_audio(
    room: &Room,
    pcm_rx: mpsc::Receiver<Vec<i16>>,
    on_ended: impl FnOnce() + Send + 'static,
) -> Result<(JoinHandle<()>, TrackSid)> {
    let source = NativeAudioSource::new(
        // Desktop audio is already clean; voice DSP would wreck music.
        AudioSourceOptions {
            echo_cancellation: false,
            noise_suppression: false,
            auto_gain_control: false,
        },
        SYSTEM_AUDIO_SAMPLE_RATE,
        SYSTEM_AUDIO_CHANNELS as u32,
        // A3: direct fast path (SystemAudioCapture emits exact 10 ms frames).
        0,
    );
    let track =
        LocalAudioTrack::create_audio_track("screen-audio", RtcAudioSource::Native(source.clone()));
    let opts = screen_audio_publish_options();
    let publication = room
        .local_participant()
        .publish_track(LocalTrack::Audio(track), opts)
        .await
        .context("Failed to publish screenshare audio track")?;

    debug_assert_eq!(
        SYSTEM_AUDIO_FRAME_SAMPLES,
        (SYSTEM_AUDIO_SAMPLE_RATE / 100) as usize * SYSTEM_AUDIO_CHANNELS as usize
    );
    let pump = tokio::spawn(async move {
        run_pcm_pump("screen-audio", pcm_rx, source, SYSTEM_AUDIO_SAMPLE_RATE, SYSTEM_AUDIO_CHANNELS).await;
        on_ended();
    });
    Ok((pump, publication.sid()))
}

async fn stop_screen_share_chain(room: &Room, share: ActiveScreenShare) {
    crate::gpu::set_sharing_priority(false, false);
    share.video_pump_task.abort();
    share.stats_task.abort();
    share.dynacast_task.abort();
    let capture_session = share.capture_session;
    stop_blocking("screen capture", move || capture_session.stop()).await;
    #[cfg(target_os = "windows")]
    // The pump is the only sender of preview events. Finish its cancellation
    // before the stopped notification, without waiting on the preview worker.
    let _ = share.video_pump_task.await;
    if let Err(err) = room
        .local_participant()
        .unpublish_track(&share.track_sid)
        .await
    {
        error!(error = %err, "Failed to unpublish screenshare track");
    }
    if let Some(audio) = share.audio {
        audio.pump_task.abort();
        let capture = audio.capture;
        stop_blocking("system audio capture", move || capture.stop()).await;
        if let Err(err) = room
            .local_participant()
            .unpublish_track(&audio.track_sid)
            .await
        {
            error!(error = %err, "Failed to unpublish screenshare audio track");
        }
    }
}

/// Reporting interval for [`PcmPumpStats`] (matches `audio_stats::REPORT_INTERVAL`).
const PCM_PUMP_STATS_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30);
/// Arrival gap above which a capture stall is counted in [`PcmPumpStats`].
const PCM_PUMP_GAP_THRESHOLD: std::time::Duration = std::time::Duration::from_millis(100);
/// Rate-limit per-frame warnings from [`run_pcm_pump`].
const PCM_PUMP_WARN_INTERVAL: u64 = 100;

/// Summary of one [`run_pcm_pump`] reporting window (A3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PcmPumpReport {
    frames_sent: u64,
    /// Sent 10 ms frames whose samples were all zero (e.g. muted mic or silent capture).
    silent_frames: u64,
    /// Frames dropped before `capture_frame` (empty or not exact 10 ms for fast-path mode).
    dropped_malformed: u64,
    /// Frames rejected/dropped by `NativeAudioSource::capture_frame`.
    dropped_capture_err: u64,
    /// Arrival gaps >= [`PCM_PUMP_GAP_THRESHOLD`] (stalls with no frames arriving).
    gaps: u64,
    max_gap_ms: u32,
}

impl PcmPumpReport {
    fn is_troubled(&self) -> bool {
        self.dropped_malformed > 0 || self.dropped_capture_err > 0 || self.gaps > 0
    }
}

/// Counters for [`run_pcm_pump`]: silences forwarded, drops (malformed / `capture_frame`
/// errors) and arrival stalls, logged every [`PCM_PUMP_STATS_INTERVAL`].
struct PcmPumpStats {
    window_start: std::time::Instant,
    last_frame: Option<std::time::Instant>,
    frames_sent: u64,
    silent_frames: u64,
    dropped_malformed: u64,
    dropped_capture_err: u64,
    gaps: u64,
    max_gap: std::time::Duration,
    total_malformed: u64,
    total_capture_err: u64,
}

impl PcmPumpStats {
    fn new(now: std::time::Instant) -> Self {
        Self {
            window_start: now,
            last_frame: None,
            frames_sent: 0,
            silent_frames: 0,
            dropped_malformed: 0,
            dropped_capture_err: 0,
            gaps: 0,
            max_gap: std::time::Duration::ZERO,
            total_malformed: 0,
            total_capture_err: 0,
        }
    }

    fn observe_arrival(&mut self, now: std::time::Instant) {
        if let Some(prev) = self.last_frame {
            let gap = now.saturating_duration_since(prev);
            self.max_gap = self.max_gap.max(gap);
            if gap >= PCM_PUMP_GAP_THRESHOLD {
                self.gaps += 1;
            }
        }
        self.last_frame = Some(now);
    }

    fn record_sent(&mut self, silent: bool) {
        self.frames_sent += 1;
        if silent {
            self.silent_frames += 1;
        }
    }

    fn record_malformed(&mut self) -> u64 {
        self.dropped_malformed += 1;
        self.total_malformed += 1;
        self.total_malformed
    }

    fn record_capture_error(&mut self) -> u64 {
        self.dropped_capture_err += 1;
        self.total_capture_err += 1;
        self.total_capture_err
    }

    fn take_report_if_due(&mut self, now: std::time::Instant) -> Option<PcmPumpReport> {
        if now.saturating_duration_since(self.window_start) < PCM_PUMP_STATS_INTERVAL {
            return None;
        }
        let report = PcmPumpReport {
            frames_sent: self.frames_sent,
            silent_frames: self.silent_frames,
            dropped_malformed: self.dropped_malformed,
            dropped_capture_err: self.dropped_capture_err,
            gaps: self.gaps,
            max_gap_ms: self.max_gap.as_millis().min(u32::MAX as u128) as u32,
        };
        self.window_start = now;
        self.frames_sent = 0;
        self.silent_frames = 0;
        self.dropped_malformed = 0;
        self.dropped_capture_err = 0;
        self.gaps = 0;
        self.max_gap = std::time::Duration::ZERO;
        Some(report)
    }
}

/// Exact interleaved sample count of one 10 ms frame (required by `queue_size_ms = 0`).
fn expected_10ms_samples(sample_rate: u32, channels: u16) -> Option<usize> {
    (sample_rate >= 100 && sample_rate % 100 == 0)
        .then(|| (sample_rate as usize / 100) * channels.max(1) as usize)
}

fn is_silent_pcm(pcm: &[i16]) -> bool {
    pcm.iter().all(|&s| s == 0)
}

fn log_pcm_pump_report(label: &'static str, r: &PcmPumpReport) {
    macro_rules! emit {
        ($lvl:ident) => {
            $lvl!(
                track = label,
                frames_sent = r.frames_sent,
                silent_frames = r.silent_frames,
                dropped_malformed = r.dropped_malformed,
                dropped_capture_err = r.dropped_capture_err,
                gaps = r.gaps,
                max_gap_ms = r.max_gap_ms,
                "Audio publish pump stats"
            )
        };
    }
    if r.is_troubled() {
        emit!(warn);
    } else {
        emit!(info);
    }
}

/// Forwards interleaved 10 ms PCM frames into a `NativeAudioSource` (fast-path,
/// `queue_size_ms = 0`) and tracks silences, drops and arrival stalls (A3).
async fn run_pcm_pump(
    label: &'static str,
    mut pcm_rx: mpsc::Receiver<Vec<i16>>,
    source: NativeAudioSource,
    sample_rate: u32,
    channels: u16,
) {
    let ch = channels.max(1) as usize;
    let expected = expected_10ms_samples(sample_rate, channels);
    let mut stats = PcmPumpStats::new(std::time::Instant::now());

    while let Some(pcm) = pcm_rx.recv().await {
        let now = std::time::Instant::now();
        stats.observe_arrival(now);

        let size_ok = !pcm.is_empty()
            && pcm.len() % ch == 0
            && expected.map_or(true, |exp| pcm.len() == exp);
        if !size_ok {
            let n = stats.record_malformed();
            if n % PCM_PUMP_WARN_INTERVAL == 1 {
                warn!(
                    track = label,
                    samples = pcm.len(),
                    expected = ?expected,
                    dropped_malformed = n,
                    "Dropping non-10ms audio frame before fast-path NativeAudioSource"
                );
            }
            if let Some(report) = stats.take_report_if_due(now) {
                log_pcm_pump_report(label, &report);
            }
            continue;
        }

        let silent = is_silent_pcm(&pcm);
        let samples_per_channel = (pcm.len() / ch) as u32;
        let frame = AudioFrame {
            data: pcm.into(),
            sample_rate,
            num_channels: channels as u32,
            samples_per_channel,
        };
        match source.capture_frame(&frame).await {
            Ok(()) => stats.record_sent(silent),
            Err(err) => {
                let n = stats.record_capture_error();
                if n % PCM_PUMP_WARN_INTERVAL == 1 {
                    warn!(
                        track = label,
                        error = %err,
                        dropped_capture_err = n,
                        "Failed to push audio frame to NativeAudioSource"
                    );
                }
            }
        }
        if let Some(report) = stats.take_report_if_due(now) {
            log_pcm_pump_report(label, &report);
        }
    }
}

/// Low simulcast layer added to native screen shares (360p @ 30 fps, 500 kbps). The
/// desktop UI subscribes to it (via its viewer session) to preview your own broadcast
/// without pulling the full bitrate back through the VPN, and slow links fall back to it.
const SCREEN_SHARE_LOW_LAYER: VideoPreset = VideoPreset::new(640, 360, 500_000, 30.0);

/// Mid simulcast layer added to >= 900p native screen shares (720p @ 30 fps, 2.5 Mbps, R1).
/// Gives viewers with moderate download — or multiple viewers sharing the ~12 Mbps VPN
/// tunnel — a sharp 720p tier (~0.09 bpp, matching web `720p30`) instead of dropping
/// straight from 1080p to 360p (total 1080p60 video: 8 + 2.5 + 0.5 = 11 Mbps).
const SCREEN_SHARE_MID_LAYER: VideoPreset = VideoPreset::new(1280, 720, 2_500_000, 30.0);

/// Minimum shorter side (px) required before adding the 720p mid layer; avoids a
/// near-duplicate layer on 720p or 1280x800 (Steam Deck) shares.
const SCREEN_SHARE_MID_MIN_SHORT_SIDE: u32 = 900;
/// Minimum shorter side (px) required before adding the 360p low layer; avoids
/// duplicating a 360p share.
const SCREEN_SHARE_LOW_MIN_SHORT_SIDE: u32 = 480;

/// Computes the lower simulcast presets (ordered low → mid, as expected by
/// `livekit::options::compute_video_encodings`) for a screen share of `width`×`height`.
/// Returns `None` when the source is too small for lower layers (disables simulcast to
/// avoid duplicate layers or `compute_video_encodings` panicking on `Some(vec![])`).
fn screen_share_simulcast_layers(
    width: u32,
    height: u32,
    bitrate_bps: u64,
    fps: u32,
) -> Option<Vec<VideoPreset>> {
    let short_side = width.min(height);
    let long_side = width.max(height);
    if short_side < SCREEN_SHARE_LOW_MIN_SHORT_SIDE || long_side < 480 {
        return None;
    }
    let cap_fps = |preset_fps: f64| preset_fps.min(fps.max(1) as f64);
    let low_bitrate = SCREEN_SHARE_LOW_LAYER
        .encoding
        .max_bitrate
        .min(bitrate_bps / 2);
    if low_bitrate == 0 {
        return None;
    }
    let mut layers = vec![VideoPreset::new(
        SCREEN_SHARE_LOW_LAYER.width,
        SCREEN_SHARE_LOW_LAYER.height,
        low_bitrate,
        cap_fps(SCREEN_SHARE_LOW_LAYER.encoding.max_framerate),
    )];

    // `compute_video_encodings` only emits 3 layers when `max(w, h) >= 960`.
    if short_side >= SCREEN_SHARE_MID_MIN_SHORT_SIDE && long_side >= 960 {
        let mid_bitrate = SCREEN_SHARE_MID_LAYER
            .encoding
            .max_bitrate
            .min(bitrate_bps / 2);
        if mid_bitrate > low_bitrate {
            layers.push(VideoPreset::new(
                SCREEN_SHARE_MID_LAYER.width,
                SCREEN_SHARE_MID_LAYER.height,
                mid_bitrate,
                cap_fps(SCREEN_SHARE_MID_LAYER.encoding.max_framerate),
            ));
        }
    }
    Some(layers)
}

/// Default `(width, height, fps)` cap applied when screen share falls back to software VP8.
const SOFTWARE_SHARE_DEFAULT_LIMIT: (u32, u32, u32) = (1920, 1080, 30);

fn parse_software_share_spec(trimmed: &str) -> Option<(u32, u32, u32)> {
    crate::encoder_fallback::parse_share_spec(trimmed)
}

/// Parses `DISCORD2_SOFTWARE_SHARE_MAX` into an optional `(width, height, fps)` cap:
/// `None`/empty -> [`SOFTWARE_SHARE_DEFAULT_LIMIT`], `"off"`/`"none"` -> `None`,
/// `"WxH@FPS"` -> `Some((w, h, fps))`, invalid/zero -> [`SOFTWARE_SHARE_DEFAULT_LIMIT`].
fn software_share_limit(spec: Option<&str>) -> Option<(u32, u32, u32)> {
    let raw = spec.map(str::trim).unwrap_or("");
    if raw.is_empty() {
        return Some(SOFTWARE_SHARE_DEFAULT_LIMIT);
    }
    if raw.eq_ignore_ascii_case("off") || raw.eq_ignore_ascii_case("none") {
        return None;
    }
    Some(parse_software_share_spec(raw).unwrap_or(SOFTWARE_SHARE_DEFAULT_LIMIT))
}

/// Clamps capture resolution, framerate and bitrate to keep software VP8 within CPU budget.
fn clamp_config_for_software(config: &CaptureConfig, limit: (u32, u32, u32)) -> CaptureConfig {
    let (width, height, fps, bitrate_bps) = crate::encoder_fallback::clamp_share(
        (config.width, config.height, config.fps, config.bitrate_bps),
        limit,
    );
    let mut clamped = config.clone();
    clamped.width = width;
    clamped.height = height;
    clamped.fps = fps;
    clamped.bitrate_bps = bitrate_bps;
    clamped
}

/// Reaction to a hardware encoder falling back to software (P2/P4/P7), called by the
/// screen-share stats loop: one clear warning, the 720p30 limit without the mid layer
/// (capture ceiling + sender encodings, no republish), normal process priority and an
/// event for the UI. A recovery is logged but the limit stays for the rest of the share,
/// so the encoder does not flip between hardware and software.
fn encoder_fallback_handler(
    track: LocalVideoTrack,
    config: &CaptureConfig,
    low_layer_scale: Option<f64>,
    events_tx: broadcast::Sender<MediaEvent>,
) -> impl FnMut(crate::encoder_fallback::FallbackChange) + Send + 'static {
    use crate::encoder_fallback::{clamp_share, fallback_limit, limit_encodings, EncodingLimit, FallbackChange};
    let shared = (config.width, config.height, config.fps, config.bitrate_bps);
    let resolution_cap = config.resolution_cap.clone();
    let fps_cap = config.fps_cap.clone();
    let mut limited = false;
    move |change| match change {
        FallbackChange::Started { implementation, software, total } => {
            let limit = fallback_limit(std::env::var("DISCORD2_SOFTWARE_SHARE_MAX").ok().as_deref());
            warn!(
                encoder = %implementation,
                software_layers = software,
                layers = total,
                limit = ?limit,
                "Hardware encoder fell back to software (CPU): limiting the screen share"
            );
            crate::gpu::set_sharing_priority(true, true);
            let mut limited_to = None;
            if let (Some(limit), false) = (limit, limited) {
                let (width, height, fps, bitrate) = clamp_share(shared, limit);
                resolution_cap.set_ceiling(height);
                // N5: capture no more frames than the limited encoder takes.
                fps_cap.set(crate::capture::FpsCapSource::SoftwareFallback, fps);
                let enc_limit = EncodingLimit::new(shared.1, low_layer_scale, (height, fps, bitrate));
                let adjust: livekit::track::EncodingOverride =
                    Arc::new(move |encodings| limit_encodings(encodings, &enc_limit));
                match track.set_encoding_override(Some(adjust)) {
                    Ok(()) => {
                        limited = true;
                        info!(width, height, fps, bitrate_bps = bitrate, "Screen share limited after encoder fallback");
                        limited_to = Some(format!("{width}x{height}@{fps}"));
                    }
                    Err(err) => warn!(error = %err, "Could not limit the screen-share encodings"),
                }
            } else if limited {
                limited_to = Some("already limited".to_string());
            }
            let _ = events_tx.send(MediaEvent::ScreenShareEncoderFallback {
                encoder: implementation,
                software_layers: software as u32,
                layers: total as u32,
                limited: limited_to.is_some(),
            });
        }
        FallbackChange::Recovered { implementation } => {
            info!(
                encoder = %implementation,
                limited,
                "Hardware encoder is back; the screen-share limit stays until the share restarts"
            );
        }
    }
}

/// Codec + encoder backend for screen shares.
///
/// Software VP8 at 1080p (plus the lower simulcast layers) costs 1.5-2.5+ CPU cores and
/// cannot hold 30 fps while a game is running, so prefer a GPU H.264 encoder when the
/// runtime reports one. The priority list tries `Vaapi` before `Nvenc`:
/// * On Linux: AMD/Intel expose `Vaapi`; proprietary NVIDIA drivers expose `Nvenc`.
/// * On Windows: `Vaapi` runs on Microsoft's D3D12 driver (`vaon12`, any GPU with D3D12
///   video encode — AMD, Intel and NVIDIA alike), so `Vaapi` (vaon12) is selected ahead of
///   `Nvenc` even on NVIDIA GPUs when `vaon12` is available; `Nvenc` is only used if
///   `Vaapi` is unavailable. Media Foundation (`Hardware`) is the next candidate
///   if neither is available. All three have a same-codec software fallback if
///   encoder initialization fails after selection.
///
/// Machines without a reported GPU backend keep software VP8, capped by default to
/// 1920x1080@30 via `DISCORD2_SOFTWARE_SHARE_MAX` (accepts `WxH@FPS` or `off`/`none`).
/// `DISCORD2_VIDEO_ENCODER=software` forces the software path (troubleshooting).
/// On Windows `nvenc` selects NVIDIA explicitly if that backend is available.
fn choose_screen_share_encoder(
    available: &[VideoEncoderBackend],
    requested: &str,
) -> (VideoCodec, VideoEncoderBackend) {
    let force_software = requested.eq_ignore_ascii_case("software");
    if !force_software {
        if cfg!(windows) && requested.eq_ignore_ascii_case("nvenc")
            && available.contains(&VideoEncoderBackend::Nvenc)
        {
            return (VideoCodec::H264, VideoEncoderBackend::Nvenc);
        }
        for hw in [VideoEncoderBackend::Vaapi, VideoEncoderBackend::Nvenc] {
            if available.contains(&hw) {
                return (VideoCodec::H264, hw);
            }
        }
    }
    // On Windows a generic Hardware entry without VAAPI/NVENC means a
    // hardware Media Foundation H.264 MFT was successfully probed.
    if cfg!(windows) && !force_software && available.contains(&VideoEncoderBackend::Hardware) {
        return (VideoCodec::H264, VideoEncoderBackend::Hardware);
    }
    (VideoCodec::VP8, VideoEncoderBackend::Auto)
}

/// GPU encoders (VAAPI on Linux / vaon12 on Windows, NVENC); anything else runs on the CPU.
fn is_hardware_backend(backend: VideoEncoderBackend) -> bool {
    matches!(
        backend,
        VideoEncoderBackend::Vaapi | VideoEncoderBackend::Nvenc | VideoEncoderBackend::Hardware
    )
}

/// What `screen_stats` prints on every line about the encoder we asked for.
fn encoder_choice((codec, backend): (VideoCodec, VideoEncoderBackend)) -> crate::screen_stats::EncoderChoice {
    crate::screen_stats::EncoderChoice {
        codec: format!("{codec:?}"),
        backend: format!("{backend:?}"),
        hardware: is_hardware_backend(backend),
    }
}

pub(crate) fn screen_share_encoder() -> (VideoCodec, VideoEncoderBackend) {
    let available: Vec<VideoEncoderBackend> =
        VideoEncoderBackend::list_available().into_iter().collect();
    let requested = std::env::var("DISCORD2_VIDEO_ENCODER").unwrap_or_default();
    let force_software = requested.eq_ignore_ascii_case("software");
    let chosen = choose_screen_share_encoder(&available, &requested);
    info!(
        ?available,
        codec = ?chosen.0,
        backend = ?chosen.1,
        hardware = is_hardware_backend(chosen.1),
        force_software,
        "Screen-share encoder selected"
    );
    if chosen.1 == VideoEncoderBackend::Vaapi || chosen.1 == VideoEncoderBackend::Auto {
        crate::gpu::log_selected_encoder_adapter(&format!("{:?}", chosen.1));
    }
    chosen
}

/// Publish options for the native screen-share video track: the requested encoding as
/// the top layer plus the applicable lower tiers from [`screen_share_simulcast_layers`]
/// (360p low and, for >= 900p shares, 720p mid — R1), sharing the `"screen"` stream id
/// with the system-audio track (S1). `motion` content keeps its framerate under pressure;
/// text/UI keeps its resolution.
fn screen_share_publish_options(
    width: u32,
    height: u32,
    bitrate_bps: u64,
    fps: u32,
    motion: bool,
    (video_codec, video_encoder): (VideoCodec, VideoEncoderBackend),
) -> TrackPublishOptions {
    let simulcast_layers = screen_share_simulcast_layers(width, height, bitrate_bps, fps);
    TrackPublishOptions {
        video_codec,
        video_encoder,
        degradation_preference: Some(if motion {
            DegradationPreference::MaintainFramerate
        } else {
            DegradationPreference::MaintainResolution
        }),
        source: TrackSource::Screenshare,
        stream: SCREEN_STREAM_ID.to_string(),
        video_encoding: Some(VideoEncoding {
            max_bitrate: bitrate_bps,
            max_framerate: fps as f64,
        }),
        simulcast: simulcast_layers.is_some(),
        simulcast_layers,
        ..Default::default()
    }
}

const PREVIEW_MAX_WIDTH: u32 = 360;
const PREVIEW_INTERVAL: std::time::Duration = std::time::Duration::from_millis(250);
type PreviewImage = (u32, u32, String);
#[cfg(target_os = "windows")]
type PumpFrame = Arc<CapturedI420Frame>;
#[cfg(not(target_os = "windows"))]
type PumpFrame = CapturedI420Frame;

/// The Windows thumbnail may need a synchronous D3D11 Map or CPU conversion.
/// Keep that work off the frame pump, with at most one waiting frame. Only
/// the pump publishes preview events, so aborting it cannot leak an old image
/// into a new screen-share session.
#[cfg(target_os = "windows")]
struct WindowsPreviewWorker {
    input: Arc<crate::capture::pacing::LatestSlot<Arc<CapturedI420Frame>>>,
}

#[cfg(target_os = "windows")]
impl WindowsPreviewWorker {
    fn start() -> std::io::Result<(Self, mpsc::Receiver<PreviewImage>)> {
        let input: Arc<crate::capture::pacing::LatestSlot<Arc<CapturedI420Frame>>> =
            Arc::new(crate::capture::pacing::LatestSlot::new());
        let slot = Arc::clone(&input);
        let (results, receiver) = mpsc::channel(1);
        let _worker = std::thread::Builder::new()
            .name("native-screen-preview".to_string())
            .spawn(move || {
                let mut reader = livekit::webrtc::native::DxgiPreviewReader::default();
                let prefer_gpu = std::env::var("DISCORD2_WGC_GPU_PREVIEW").as_deref() != Ok("0");
                while !slot.is_closed() && !results.is_closed() {
                    let Some(frame) = slot.take(std::time::Duration::from_secs(60)) else {
                        continue;
                    };
                    if slot.is_closed() || results.is_closed() {
                        break;
                    }
                    if let Some(image) = encode_windows_preview(&frame, &mut reader, prefer_gpu, PREVIEW_MAX_WIDTH) {
                        // A slow receiver can lose a thumbnail, not delay the video stream.
                        if !slot.is_closed() {
                            let _ = results.try_send(image);
                        }
                    }
                }
            })?;
        Ok((Self { input }, receiver))
    }

    fn submit(&self, frame: Arc<CapturedI420Frame>) {
        self.input.put(frame);
    }

    fn clear_pending(&self) {
        let _ = self.input.take(std::time::Duration::ZERO);
    }
}

#[cfg(target_os = "windows")]
impl Drop for WindowsPreviewWorker {
    fn drop(&mut self) {
        // Do not join here: Map can still be waiting for the driver. The
        // worker holds only its own resources and a bounded number of frames.
        self.input.close();
        // Drop any waiting frame even if the worker is still reading another.
        let _ = self.input.take(std::time::Duration::ZERO);
    }
}

/// When the screen does not change, PipeWire (KDE, GNOME) delivers no new frames. Without
/// input the encoder sends nothing: LiveKit then reports `publish time out` and new viewers
/// wait for a keyframe. Re-feed the last frame at this interval while the source is idle.
const IDLE_FRAME_REPEAT: std::time::Duration = std::time::Duration::from_millis(500);

/// Keeps the timestamps handed to the encoder strictly increasing. Idle repeats of a
/// still image and real frames share one clock: a repeat is stamped from the last
/// *sent* timestamp (not the original frame's), and a frame that would repeat or go
/// back in time is moved one microsecond past the previous one.
#[derive(Debug, Default)]
struct FrameClock {
    last_us: Option<u64>,
}

impl FrameClock {
    /// Returns the timestamp to send for a frame that wants `candidate_us`.
    fn stamp(&mut self, candidate_us: u64) -> u64 {
        let ts = match self.last_us {
            Some(last) if candidate_us <= last => last.saturating_add(1),
            _ => candidate_us,
        };
        self.last_us = Some(ts);
        ts
    }

    /// Timestamp for an idle repeat sent `elapsed_us` after the previous frame.
    fn stamp_repeat(&mut self, fallback_us: u64, elapsed_us: u64) -> u64 {
        let base = self.last_us.unwrap_or(fallback_us);
        self.stamp(base.saturating_add(elapsed_us.max(1)))
    }
}

/// Forwards captured frames to the LiveKit video source and, optionally, emits throttled
/// downscaled local preview frames for UIs that cannot receive WebRTC video.
///
/// While `rest` is set (no simulcast layer active, T2) nothing is handed to the encoder;
/// when it clears, the last frame is re-sent at once so the keyframe the returning viewer
/// needs is encoded without waiting for the capture to wake up or the screen to change.
async fn run_video_pump(
    mut frame_rx: mpsc::Receiver<CapturedI420Frame>,
    video_source: NativeVideoSource,
    events_tx: broadcast::Sender<MediaEvent>,
    preview_frames: bool,
    mut preview_visible: watch::Receiver<bool>,
    rest: CaptureRest,
) {
    let mut last_preview = tokio::time::Instant::now() - PREVIEW_INTERVAL;
    #[cfg(target_os = "windows")]
    let (preview_worker, mut preview_results) = match preview_frames.then(WindowsPreviewWorker::start) {
        Some(Ok((worker, receiver))) => (Some(worker), Some(receiver)),
        Some(Err(err)) => {
            warn!(error = %err, "Could not start optional Windows screen preview worker");
            (None, None)
        }
        None => (None, None),
    };
    #[cfg(not(target_os = "windows"))]
    let mut preview_results: Option<mpsc::Receiver<PreviewImage>> = None;
    let mut last_frame: Option<PumpFrame> = None;
    let mut last_sent = tokio::time::Instant::now();
    let mut clock = FrameClock::default();
    let mut idle = tokio::time::interval(IDLE_FRAME_REPEAT);
    idle.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut rest_rx = rest.subscribe();
    let mut resting = *rest_rx.borrow_and_update();
    let mut preview_watch_open = true;

    loop {
        let frame = tokio::select! {
            next = frame_rx.recv() => match next {
                Some(frame) => frame,
                None => break,
            },
            changed = rest_rx.changed() => {
                if changed.is_err() {
                    // Sender gone (cannot happen while `rest` lives): stop watching.
                    resting = false;
                    rest_rx = tokio::sync::watch::channel(false).1;
                    continue;
                }
                let now_resting = *rest_rx.borrow_and_update();
                if resting && !now_resting {
                    if let Some(prev) = last_frame.as_ref() {
                        let elapsed_us = last_sent.elapsed().as_micros() as u64;
                        let mut repeat = CapturedI420Frame::clone(prev);
                        repeat.timestamp_us = clock.stamp_repeat(prev.timestamp_us, elapsed_us);
                        if push_frame(&video_source, &repeat) {
                            last_sent = tokio::time::Instant::now();
                        }
                    }
                }
                resting = now_resting;
                continue;
            }
            _ = idle.tick() => {
                if !resting && last_sent.elapsed() >= IDLE_FRAME_REPEAT {
                    if let Some(prev) = last_frame.as_ref() {
                        let elapsed_us = last_sent.elapsed().as_micros() as u64;
                        let mut repeat = CapturedI420Frame::clone(prev);
                        repeat.timestamp_us = clock.stamp_repeat(prev.timestamp_us, elapsed_us);
                        if push_frame(&video_source, &repeat) {
                            last_sent = tokio::time::Instant::now();
                        }
                    }
                }
                continue;
            }
            changed = preview_visible.changed(), if preview_frames && preview_watch_open => {
                if changed.is_err() {
                    preview_watch_open = false;
                    continue;
                }
                let visible = *preview_visible.borrow_and_update();
                if visible {
                    // The capture may be idle on a static screen. Refresh the local
                    // thumbnail immediately without requesting another encoder frame.
                    if let Some(prev) = last_frame.as_ref() {
                        #[cfg(target_os = "windows")]
                        if let Some(worker) = &preview_worker {
                            if preview_results.is_some() {
                                worker.submit(Arc::clone(prev));
                            }
                        }
                        #[cfg(not(target_os = "windows"))]
                        if let Some((width, height, data_url)) =
                            encode_i420_preview_bmp_data_url(prev, PREVIEW_MAX_WIDTH)
                        {
                            let _ = events_tx.send(MediaEvent::ScreenPreviewFrame { width, height, data_url });
                        }
                        last_preview = tokio::time::Instant::now();
                    }
                } else {
                    #[cfg(target_os = "windows")]
                    if let Some(worker) = &preview_worker {
                        worker.clear_pending();
                    }
                }
                continue;
            }
            result = async {
                match preview_results.as_mut() {
                    Some(receiver) => receiver.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                if let Some((width, height, data_url)) = result {
                    if *preview_visible.borrow() {
                        let _ = events_tx.send(MediaEvent::ScreenPreviewFrame { width, height, data_url });
                    }
                } else {
                    preview_results = None;
                }
                continue;
            }
        };

        let mut frame = frame;
        if resting {
            // Nothing is encoded: keep it only as the frame to re-send when a viewer returns.
            last_frame = Some(PumpFrame::from(frame));
            continue;
        }
        frame.timestamp_us = clock.stamp(frame.timestamp_us);
        let frame = PumpFrame::from(frame);
        if !push_frame(&video_source, &frame) {
            continue;
        }
        last_sent = tokio::time::Instant::now();

        if preview_frames
            && *preview_visible.borrow()
            && events_tx.receiver_count() > 0
            && last_preview.elapsed() >= PREVIEW_INTERVAL
        {
            #[cfg(target_os = "windows")]
            if let Some(worker) = &preview_worker {
                if preview_results.is_some() {
                    worker.submit(Arc::clone(&frame));
                    last_preview = tokio::time::Instant::now();
                }
            }
            #[cfg(not(target_os = "windows"))]
            if let Some((width, height, data_url)) =
                encode_i420_preview_bmp_data_url(&frame, PREVIEW_MAX_WIDTH)
            {
                let _ = events_tx.send(MediaEvent::ScreenPreviewFrame {
                    width,
                    height,
                    data_url,
                });
                last_preview = tokio::time::Instant::now();
            }
        }
        last_frame = Some(frame);
    }
    debug!("Screen capture frame channel closed");
}

/// How often the dynacast monitor reads the sender's simulcast layers.
const LAYER_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_millis(250);
/// How long every layer must stay paused before the capture rests (avoids flapping while
/// a viewer switches between layers).
const REST_AFTER: std::time::Duration = std::time::Duration::from_secs(1);

/// Decides when the capture rests (T2): after every layer has been paused for
/// [`REST_AFTER`], and wakes it the moment any layer is active again.
#[derive(Debug, Default)]
struct RestGate {
    all_paused_since: Option<std::time::Instant>,
}

impl RestGate {
    /// `layers_active` = per-layer `active` flags (empty = unknown, treated as active).
    fn update(&mut self, layers_active: &[bool], now: std::time::Instant) -> bool {
        let all_paused = !layers_active.is_empty() && layers_active.iter().all(|a| !a);
        if !all_paused {
            self.all_paused_since = None;
            return false;
        }
        let since = *self.all_paused_since.get_or_insert(now);
        now.duration_since(since) >= REST_AFTER
    }
}

/// `h=ON q=off` style summary of the sender's simulcast layers.
/// Fastest `max_framerate` among the active layers, `0` = no cap (no layer active, which
/// the rest gate handles, or an active layer without a frame-rate limit).
fn active_layers_fps(layers: &[PublishingLayer]) -> u32 {
    let mut fastest = 0;
    for layer in layers.iter().filter(|l| l.active) {
        match layer.max_framerate {
            Some(fps) => fastest = fastest.max(fps),
            None => return 0,
        }
    }
    fastest
}

fn describe_layers(layers: &[PublishingLayer]) -> String {
    layers
        .iter()
        .map(|l| {
            let rid = if l.rid.is_empty() { "-" } else { l.rid.as_str() };
            format!("{rid}={}", if l.active { "ON" } else { "off" })
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Polls the screen-share track's simulcast layers (set by dynacast from the SFU's
/// `SubscribedQualityUpdate`), logs every change as `dynacast: active layers changed`
/// and rests the capture while nobody needs frames (T2). The SDK's own `dynacast:` lines
/// are filtered out by the default `livekit=warn` log level, so this is what to grep.
async fn run_dynacast_monitor(
    track: LocalVideoTrack,
    rest: CaptureRest,
    rest_allowed: bool,
    fps_cap: crate::capture::CaptureFpsCap,
) {
    let mut ticker = tokio::time::interval(LAYER_POLL_INTERVAL);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut gate = RestGate::default();
    let mut last_desc = String::new();
    let mut rest_since: Option<std::time::Instant> = None;
    loop {
        ticker.tick().await;
        let layers = track.publishing_layers();
        let desc = describe_layers(&layers);
        if desc != last_desc {
            info!(layers = %desc, "dynacast: active layers changed");
            last_desc = desc;
        }
        let active: Vec<bool> = layers.iter().map(|l| l.active).collect();
        // N5: with only the 30 fps layers active, capturing 60 fps feeds nobody.
        let layers_fps = active_layers_fps(&layers);
        if fps_cap.get_source(crate::capture::FpsCapSource::Layers) != layers_fps {
            fps_cap.set(crate::capture::FpsCapSource::Layers, layers_fps);
            debug!(fps_cap = layers_fps, "dynacast: capture fps follows the active layers");
        }
        let now = std::time::Instant::now();
        let should_rest = gate.update(&active, now) && rest_allowed;
        if rest.set_resting(should_rest) {
            if should_rest {
                rest_since = Some(now);
                info!("dynacast: no layer active; capture and encoder rest");
            } else {
                let rested_s = rest_since.take().map(|t| t.elapsed().as_secs_f64()).unwrap_or(0.0);
                info!(
                    layers = %last_desc,
                    rested_s = format!("{rested_s:.1}"),
                    "dynacast: a layer is active again; capture resumes"
                );
            }
        }
    }
}

/// Hands one captured frame to the encoder. Returns `false` for malformed frames.
fn push_frame(video_source: &NativeVideoSource, frame: &CapturedI420Frame) -> bool {
    #[cfg(target_os = "windows")]
    if let Some(texture) = &frame.dxgi {
        video_source.capture_frame(&VideoFrame {
            rotation: VideoRotation::VideoRotation0,
            timestamp_us: frame.timestamp_us as i64,
            frame_metadata: None,
            buffer: texture.video_buffer(),
        });
        return true;
    }
    #[cfg(target_os = "windows")]
    if let Some(buffer) = &frame.nv12 {
        // The converter already filled WebRTC's NV12 buffer. Keep it on idle
        // repeats as well: the SDK retains the underlying ref-counted pixels.
        video_source.capture_frame(&VideoFrame {
            rotation: VideoRotation::VideoRotation0,
            timestamp_us: frame.timestamp_us as i64,
            frame_metadata: None,
            buffer: buffer.as_ref(),
        });
        return true;
    }
    let Some(buffer) = i420_buffer_from_frame(frame) else {
        warn!(
            width = frame.width,
            height = frame.height,
            "Dropping malformed I420 frame"
        );
        return false;
    };
    video_source.capture_frame(&VideoFrame {
        rotation: VideoRotation::VideoRotation0,
        timestamp_us: frame.timestamp_us as i64,
        frame_metadata: None,
        buffer,
    });
    true
}

/// Downscales an I420 frame to `max_width` and encodes it as a 24-bit top-down BMP data URL.
fn encode_i420_preview_bmp_data_url(
    frame: &CapturedI420Frame,
    max_width: u32,
) -> Option<PreviewImage> {
    let size = preview_dimensions(frame.width, frame.height, max_width)?;
    let stride = frame.width as usize;
    encode_preview_bmp_planes(
        (frame.width, frame.height),
        [&frame.y, &frame.u, &frame.v],
        [stride, stride.div_ceil(2), stride.div_ceil(2)],
        size,
    )
}

#[cfg(target_os = "windows")]
fn encode_windows_preview(
    frame: &CapturedI420Frame,
    reader: &mut livekit::webrtc::native::DxgiPreviewReader,
    prefer_gpu: bool,
    max_width: u32,
) -> Option<PreviewImage> {
    use livekit::webrtc::video_frame::VideoBuffer;
    if let Some(buffer) = &frame.nv12 {
        let source_size = (buffer.width(), buffer.height());
        let size = preview_dimensions(source_size.0, source_size.1, max_width)?;
        let (y, uv) = buffer.data();
        let (sy, suv) = buffer.strides();
        return encode_preview_nv12_planes(source_size, y, uv, (sy as usize, suv as usize), size);
    }
    let Some(texture) = &frame.dxgi else {
        return encode_i420_preview_bmp_data_url(frame, max_width);
    };
    let (pw, ph) = preview_dimensions(texture.width(), texture.height(), max_width)?;
    // D3D11 NV12 needs even dimensions. Preserve the exact original BMP
    // dimensions even if an odd aspect ratio needs a final one-pixel resize.
    let buffer = reader.read(texture, (pw & !1).max(2), (ph & !1).max(2), prefer_gpu)?;
    let (sy, su, sv) = buffer.strides();
    let (y, u, v) = buffer.data();
    encode_preview_bmp_planes(
        (buffer.width(), buffer.height()),
        [y, u, v],
        [sy as usize, su as usize, sv as usize],
        (pw, ph),
    )
}

fn preview_dimensions(width: u32, height: u32, max_width: u32) -> Option<(u32, u32)> {
    if width < 2 || height < 2 || max_width < 2 {
        return None;
    }
    let pw = width.min(max_width);
    let ph = ((height as u64 * pw as u64) / width as u64).max(2) as u32;
    Some((pw, ph))
}

/// Encode directly from the actual I420 strides. The full-size CPU fallback
/// does not need to allocate and repack three additional planes.
fn encode_preview_bmp_planes(
    source_size: (u32, u32),
    planes: [&[u8]; 3],
    strides: [usize; 3],
    output_size: (u32, u32),
) -> Option<PreviewImage> {
    encode_preview_bmp_with_chroma_step(source_size, planes, strides, output_size, 1)
}

/// Sample interleaved UV directly, so optional thumbnails do not unpack a
/// full-size NV12 frame merely to produce a 360-pixel-wide image.
#[cfg(any(target_os = "windows", test))]
fn encode_preview_nv12_planes(
    source_size: (u32, u32),
    y: &[u8],
    uv: &[u8],
    strides: (usize, usize),
    output_size: (u32, u32),
) -> Option<PreviewImage> {
    encode_preview_bmp_with_chroma_step(
        source_size,
        [y, uv, uv.get(1..)?],
        [strides.0, strides.1, strides.1],
        output_size,
        2,
    )
}

fn encode_preview_bmp_with_chroma_step(
    source_size: (u32, u32),
    planes: [&[u8]; 3],
    strides: [usize; 3],
    output_size: (u32, u32),
    chroma_step: usize,
) -> Option<PreviewImage> {
    let (src_w, src_h) = (source_size.0 as usize, source_size.1 as usize);
    let (pw, ph) = output_size;
    let cw = src_w.div_ceil(2);
    let chh = src_h.div_ceil(2);
    if src_w < 2 || src_h < 2 || pw < 2 || ph < 2 {
        return None;
    }
    let chroma_row = cw.checked_mul(chroma_step)?;
    if strides[1] < chroma_row || strides[2] < chroma_row {
        return None;
    }
    let chroma_span = (cw - 1).checked_mul(chroma_step)?.checked_add(1)?;
    for (data, stride, (width, height)) in [
        (planes[0], strides[0], (src_w, src_h)),
        (planes[1], strides[1], (chroma_span, chh)),
        (planes[2], strides[2], (chroma_span, chh)),
    ] {
        if stride < width || data.len() < stride.checked_mul(height - 1)?.checked_add(width)? {
            return None;
        }
    }

    let row_stride = (pw as usize).checked_mul(3)?.div_ceil(4).checked_mul(4)?;
    let pixel_bytes = row_stride.checked_mul(ph as usize)?;
    let file_size = 54usize.checked_add(pixel_bytes)?;
    let bmp_size = u32::try_from(file_size).ok()?;
    let bmp_width = i32::try_from(pw).ok()?;
    let bmp_height = i32::try_from(ph).ok()?;

    let mut bmp = Vec::with_capacity(file_size);
    bmp.extend_from_slice(b"BM");
    bmp.extend_from_slice(&bmp_size.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&54u32.to_le_bytes());
    // DIB header (BITMAPINFOHEADER)
    bmp.extend_from_slice(&40u32.to_le_bytes());
    bmp.extend_from_slice(&bmp_width.to_le_bytes());
    // Negative height = top-down scanlines.
    bmp.extend_from_slice(&(-bmp_height).to_le_bytes());
    bmp.extend_from_slice(&1u16.to_le_bytes());
    bmp.extend_from_slice(&24u16.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&(pixel_bytes as u32).to_le_bytes());
    bmp.extend_from_slice(&2835i32.to_le_bytes());
    bmp.extend_from_slice(&2835i32.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());

    let pad = row_stride - pw as usize * 3;
    for py in 0..ph as usize {
        let sy = (py * src_h) / ph as usize;
        let cy = sy / 2;
        for px in 0..pw as usize {
            let sx = (px * src_w) / pw as usize;
            let cx = (sx / 2) * chroma_step;
            let y = planes[0][sy * strides[0] + sx] as i32 - 16;
            let u = planes[1][cy * strides[1] + cx] as i32 - 128;
            let v = planes[2][cy * strides[2] + cx] as i32 - 128;
            // BT.601 limited-range YUV -> RGB
            let c = y.max(0) * 298;
            let r = ((c + 409 * v + 128) >> 8).clamp(0, 255) as u8;
            let g = ((c - 100 * u - 208 * v + 128) >> 8).clamp(0, 255) as u8;
            let b = ((c + 516 * u + 128) >> 8).clamp(0, 255) as u8;
            bmp.push(b);
            bmp.push(g);
            bmp.push(r);
        }
        for _ in 0..pad {
            bmp.push(0);
        }
    }

    let encoded = base64_encode(&bmp);
    Some((pw, ph, format!("data:image/bmp;base64,{encoded}")))
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((triple >> 6) & 0x3F) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(triple & 0x3F) as usize] as char
        } else {
            '='
        });
    }
    out
}

/// Copies tightly packed planes into a (possibly padded) `I420Buffer`.
fn i420_buffer_from_frame(frame: &CapturedI420Frame) -> Option<I420Buffer> {
    let w = frame.width as usize;
    let h = frame.height as usize;
    let cw = w.div_ceil(2);
    let chh = h.div_ceil(2);
    if w == 0
        || h == 0
        || frame.y.len() < w * h
        || frame.u.len() < cw * chh
        || frame.v.len() < cw * chh
    {
        return None;
    }

    let mut buffer = I420Buffer::new(frame.width, frame.height);
    let (sy, su, sv) = buffer.strides();
    let (sy, su, sv) = (sy as usize, su as usize, sv as usize);
    let (y, u, v) = buffer.data_mut();
    copy_plane(&frame.y, w, h, y, sy);
    copy_plane(&frame.u, cw, chh, u, su);
    copy_plane(&frame.v, cw, chh, v, sv);
    Some(buffer)
}

fn copy_plane(src: &[u8], width: usize, rows: usize, dst: &mut [u8], dst_stride: usize) {
    if dst_stride == width {
        let n = width * rows;
        dst[..n].copy_from_slice(&src[..n]);
        return;
    }
    for row in 0..rows {
        let s = &src[row * width..row * width + width];
        dst[row * dst_stride..row * dst_stride + width].copy_from_slice(s);
    }
}

/// Environment variable that turns dynacast off (`1`/`true`), as an emergency switch.
const NO_DYNACAST_ENV: &str = "DISCORD2_NO_DYNACAST";

/// Whether dynacast is enabled, given the value of [`NO_DYNACAST_ENV`].
fn dynacast_enabled(no_dynacast: Option<&str>) -> bool {
    !matches!(
        no_dynacast.map(|v| v.trim().to_ascii_lowercase()).as_deref(),
        Some("1") | Some("true")
    )
}

/// Room options for the native client: disable `auto_subscribe` so the engine only
/// subscribes to remote audio tracks and never downloads remote video (the WebView's
/// viewer session handles video, V1).
///
/// Dynacast (audit 2, T1): the Rust SDK ships it disabled, so the engine ignored the SFU's
/// `SubscribedQualityUpdate` and kept encoding and uploading every simulcast layer even
/// with nobody watching (~11 Mbps and 2-3 VAAPI sessions at 1080p). With it, layers no
/// subscriber needs are paused (`encoding.active = false`).
fn native_room_options() -> RoomOptions {
    let mut opts = RoomOptions::default();
    opts.auto_subscribe = false;
    opts.dynacast = dynacast_enabled(std::env::var(NO_DYNACAST_ENV).ok().as_deref());
    opts
}

/// Identities whose screen share is hidden in the UI (T7), shared with the room task.
#[derive(Clone, Debug, Default)]
struct HiddenScreenAudio(Arc<StdMutex<HashSet<String>>>);

impl HiddenScreenAudio {
    fn contains(&self, identity: &str) -> bool {
        lock_std(&self.0).contains(identity)
    }
}

/// Whether the native engine should subscribe to a remote publication: audio tracks
/// (microphone + remote screen-share audio) of non-viewer participants only (V1), and a
/// participant's screen-share audio only while their screen share is not hidden in the
/// UI (T7, like Discord).
fn should_subscribe_audio(
    kind: TrackKind,
    source: TrackSource,
    identity: &str,
    metadata: &str,
    screen_hidden: bool,
) -> bool {
    kind == TrackKind::Audio
        && !is_viewer_participant(identity, metadata)
        && !(source == TrackSource::ScreenshareAudio && screen_hidden)
}

/// Brings a remote publication's subscription in line with [`should_subscribe_audio`].
/// Only audio is ever unsubscribed here (video belongs to the WebView's viewer).
fn maybe_subscribe_audio(
    participant: &RemoteParticipant,
    publication: &RemoteTrackPublication,
    hidden: &HiddenScreenAudio,
) {
    let identity = participant.identity().to_string();
    let wanted = should_subscribe_audio(
        publication.kind(),
        publication.source(),
        &identity,
        &participant.metadata(),
        hidden.contains(&identity),
    );
    if wanted && !publication.is_desired() {
        debug!(
            %identity,
            sid = %publication.sid(),
            source = ?publication.source(),
            "Subscribing to remote audio track"
        );
        publication.set_subscribed(true);
    } else if !wanted
        && publication.kind() == TrackKind::Audio
        && publication.source() == TrackSource::ScreenshareAudio
        && publication.is_desired()
    {
        info!(
            %identity,
            sid = %publication.sid(),
            "Unsubscribing screen-share audio: the stream is hidden (T7)"
        );
        publication.set_subscribed(false);
    }
}

/// Room event loop: selective remote audio subscription → mixer, active speakers,
/// participant roster, participant cleanup and disconnect detection.
async fn run_room_events(
    mut room_events: mpsc::UnboundedReceiver<RoomEvent>,
    room: Arc<Room>,
    room_name: String,
    mixer: Arc<AudioMixer>,
    events_tx: broadcast::Sender<MediaEvent>,
    status: Arc<StdMutex<ClientStatus>>,
    alive: Arc<AtomicBool>,
    client: Weak<LiveKitClient>,
    hidden_screen_audio: HiddenScreenAudio,
) {
    // track sid -> (mixer key, pump task)
    let mut remote_audio: HashMap<TrackSid, (String, JoinHandle<()>)> = HashMap::new();

    while let Some(event) = room_events.recv().await {
        let roster_changed = matches!(
            event,
            RoomEvent::ParticipantConnected(_)
                | RoomEvent::ParticipantDisconnected(_)
                | RoomEvent::TrackPublished { .. }
                | RoomEvent::TrackUnpublished { .. }
                | RoomEvent::TrackMuted { .. }
                | RoomEvent::TrackUnmuted { .. }
                | RoomEvent::LocalTrackPublished { .. }
                | RoomEvent::LocalTrackUnpublished { .. }
                | RoomEvent::ParticipantNameChanged { .. }
                | RoomEvent::ParticipantMetadataChanged { .. }
                | RoomEvent::Reconnected
        );
        if let Some(state) = reconnect_state(&event) {
            // The SDK retries on its own (up to 10 times); tell the UI meanwhile (N10).
            info!(state, room = %room_name, "LiveKit connection state");
            let _ = events_tx.send(MediaEvent::ConnectionStateChanged {
                state: state.to_string(),
                room: Some(room_name.clone()),
            });
        }
        match event {
            RoomEvent::Connected {
                participants_with_tracks,
            } => {
                // With `auto_subscribe = false`, tracks published before we joined do not
                // fire `TrackPublished`; subscribe to existing non-viewer audio tracks now.
                for (participant, publications) in participants_with_tracks {
                    for publication in publications {
                        maybe_subscribe_audio(&participant, &publication, &hidden_screen_audio);
                    }
                }
            }
            RoomEvent::TrackPublished {
                publication,
                participant,
            } => {
                maybe_subscribe_audio(&participant, &publication, &hidden_screen_audio);
            }
            RoomEvent::Reconnected => {
                // Safety net after resume/full reconnect: ensure every non-viewer audio
                // publication is desired without touching video publications.
                for participant in room.remote_participants().into_values() {
                    for publication in participant.track_publications().into_values() {
                        maybe_subscribe_audio(&participant, &publication, &hidden_screen_audio);
                    }
                }
            }
            RoomEvent::TrackSubscribed {
                track,
                publication,
                participant,
            } => match track {
                RemoteTrack::Audio(audio_track) => {
                    let identity = participant.identity().to_string();
                    if is_viewer_participant(&identity, &participant.metadata()) {
                        publication.set_subscribed(false);
                        continue;
                    }
                    // Hidden while the subscription was in flight (T7).
                    if publication.source() == TrackSource::ScreenshareAudio
                        && hidden_screen_audio.contains(&identity)
                    {
                        publication.set_subscribed(false);
                        continue;
                    }
                    let sid = publication.sid();
                    let key = mixer_key(&identity, publication.source(), &sid);
                    debug!(%identity, %key, "Subscribed to remote audio track");
                    let stream = NativeAudioStream::new(
                        audio_track.rtc_track(),
                        REMOTE_AUDIO_SAMPLE_RATE as i32,
                        remote_audio_channels(publication.source(), &publication.audio_features()) as i32,
                    );
                    let pump = run_remote_audio_pump(stream, Arc::clone(&mixer), key.clone());
                    // NetEq statistics of this track (audit O1), for as long as it plays.
                    let neteq = crate::audio_stats::run_inbound_audio_stats(audio_track.clone(), key.clone());
                    let task = tokio::spawn(async move {
                        tokio::select! {
                            _ = pump => {}
                            _ = neteq => {}
                        }
                    });
                    if let Some((old_key, old_task)) = remote_audio.insert(sid, (key, task)) {
                        old_task.abort();
                        mixer.remove_participant(&old_key);
                    }
                }
                RemoteTrack::Video(_) => {
                    // Remote video is rendered by the WebView's viewer session;
                    // `auto_subscribe = false` avoids subscribing in the first place,
                    // keep this as defense-in-depth.
                    publication.set_subscribed(false);
                }
            },
            RoomEvent::TrackUnsubscribed { publication, .. } => {
                if let Some((key, task)) = remote_audio.remove(&publication.sid()) {
                    task.abort();
                    mixer.remove_participant(&key);
                }
            }
            RoomEvent::ParticipantDisconnected(participant) => {
                let identity = participant.identity().to_string();
                let prefix = format!("{identity}#");
                remote_audio.retain(|_, (key, task)| {
                    let owned = *key == identity || key.starts_with(&prefix);
                    if owned {
                        task.abort();
                        mixer.remove_participant(key);
                    }
                    !owned
                });
                mixer.remove_participant(&identity);
            }
            RoomEvent::ActiveSpeakersChanged { speakers } => {
                let speaker_ids = speakers
                    .iter()
                    .filter(|p| !is_viewer_participant(&p.identity().to_string(), &p.metadata()))
                    .map(|p| p.identity().to_string())
                    .collect();
                let _ = events_tx.send(MediaEvent::ActiveSpeakersChanged { speaker_ids });
            }
            RoomEvent::Disconnected { reason } => {
                warn!(?reason, room = %room_name, "Disconnected from LiveKit room");
                alive.store(false, Ordering::Relaxed);
                {
                    let mut st = lock_std(&status);
                    st.connected = false;
                    st.room = None;
                    st.screen_sharing = false;
                }
                let _ = events_tx.send(MediaEvent::ConnectionStateChanged {
                    state: "disconnected".to_string(),
                    room: Some(room_name.clone()),
                });
                clear_participants(&status, &events_tx);
                // Same cleanup as an explicit leave (mic, screen capture, system
                // audio). Detached: the teardown aborts this very task.
                if let Some(client) = client.upgrade() {
                    let alive = Arc::clone(&alive);
                    tokio::spawn(async move { client.release_dropped_room(&alive).await });
                }
                break;
            }
            _ => {}
        }
        if roster_changed {
            refresh_participants(&room, &status, &events_tx);
        }
    }

    for (key, task) in remote_audio.into_values() {
        task.abort();
        mixer.remove_participant(&key);
    }
}

/// UI connection state for the SDK's reconnection events: `reconnecting` while it
/// retries, `connected` once the session is back (audit N10).
fn reconnect_state(event: &RoomEvent) -> Option<&'static str> {
    match event {
        RoomEvent::Reconnecting => Some("reconnecting"),
        RoomEvent::Reconnected => Some("connected"),
        _ => None,
    }
}

async fn run_remote_audio_pump(mut stream: NativeAudioStream, mixer: Arc<AudioMixer>, key: String) {
    while let Some(frame) = stream.next().await {
        mixer.push_remote_samples(
            &key,
            &frame.data,
            frame.sample_rate,
            frame.num_channels as u16,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn share_start_publishes_only_in_the_same_live_room_and_uncancelled() {
        let room = Arc::new(AtomicBool::new(true));
        assert_eq!(share_start_abort_reason(Some(&room), &room, 3, 3), None);
        assert_eq!(share_start_abort_reason(None, &room, 3, 3), Some(ShareStartAbort::LeftRoom));
        // leave_room + join_room while the portal was open: a room, but not the same one.
        let other = Arc::new(AtomicBool::new(true));
        assert_eq!(share_start_abort_reason(Some(&other), &room, 3, 3), Some(ShareStartAbort::RoomChanged));
        // The server dropped the room, the cleanup has not run yet.
        room.store(false, Ordering::Relaxed);
        assert_eq!(share_start_abort_reason(Some(&room), &room, 3, 3), Some(ShareStartAbort::RoomChanged));
        room.store(true, Ordering::Relaxed);
        assert_eq!(share_start_abort_reason(Some(&room), &room, 3, 4), Some(ShareStartAbort::Cancelled));
    }

    #[test]
    fn stop_request_bumps_the_share_start_epoch() {
        let client = LiveKitClient::new(AudioMixer::new(48_000, 2)).0;
        let before = client.screen_share_start_epoch();
        client.cancel_pending_screen_share_start();
        assert_ne!(client.screen_share_start_epoch(), before);
    }

    #[test]
    fn remote_microphones_decode_in_mono_unless_stereo() {
        assert_eq!(remote_audio_channels(TrackSource::Microphone, &[]), 1);
        assert_eq!(
            remote_audio_channels(TrackSource::Microphone, &[AudioTrackFeature::TfEchoCancellation]),
            1
        );
        assert_eq!(remote_audio_channels(TrackSource::Microphone, &[AudioTrackFeature::TfStereo]), 2);
        assert_eq!(remote_audio_channels(TrackSource::Microphone, &[AudioTrackFeature::TfNoDtx]), 2);
        assert_eq!(remote_audio_channels(TrackSource::ScreenshareAudio, &[]), 2);
    }

    #[test]
    fn viewer_detection_by_identity_and_metadata() {
        assert!(is_viewer_participant("user-1-viewer", ""));
        assert!(is_viewer_participant(
            "user-1",
            r#"{"userId":1,"isViewer":true}"#
        ));
        assert!(!is_viewer_participant(
            "user-1",
            r#"{"userId":1,"isViewer":false}"#
        ));
        assert!(!is_viewer_participant("user-1", "not json"));
        assert!(!is_viewer_participant("user-1", ""));
    }

    #[test]
    fn participants_event_and_status_serialize_for_the_ui() {
        let alice = ParticipantInfo {
            identity: "user-1".into(),
            name: "Alice".into(),
            is_local: true,
            mic_muted: false,
            screen_sharing: true,
        };
        let v = serde_json::to_value(MediaEvent::ParticipantsChanged {
            participants: vec![alice.clone()],
        })
        .unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "event": "participants_changed",
                "data": { "participants": [{
                    "identity": "user-1",
                    "name": "Alice",
                    "is_local": true,
                    "mic_muted": false,
                    "screen_sharing": true
                }]}
            })
        );

        let status = ClientStatus {
            connected: true,
            local_identity: Some("user-1".into()),
            participants: vec![alice],
            ..Default::default()
        };
        let v = serde_json::to_value(status).unwrap();
        assert_eq!(v["engine_version"], ENGINE_VERSION);
        assert_eq!(v["protocol"], IPC_PROTOCOL_VERSION);
        assert_eq!(v["local_identity"], "user-1");
        assert_eq!(v["participants"][0]["name"], "Alice");
    }

    #[test]
    fn device_events_track_mic_and_output_availability() {
        use crate::audio::AudioDeviceEvent;
        let ev = |kind, state| AudioDeviceEvent { kind, state, device_id: None };
        let mut st = ClientStatus::default();
        assert!(st.mic_available && st.output_available);

        apply_device_availability(&mut st, &ev("input", "unavailable"));
        assert!(!st.mic_available);
        assert!(st.output_available);
        let v = serde_json::to_value(&st).unwrap();
        assert_eq!(v["mic_available"], false);
        assert_eq!(v["output_available"], true);

        apply_device_availability(&mut st, &ev("input", "reopened"));
        assert!(st.mic_available);
        apply_device_availability(&mut st, &ev("output", "lost"));
        assert!(!st.output_available);
        apply_device_availability(&mut st, &ev("output", "switched"));
        assert!(st.output_available);
        apply_device_availability(&mut st, &ev("input", "lost"));
        apply_device_availability(&mut st, &ev("input", "opened"));
        assert!(st.mic_available);
    }

    #[test]
    fn roster_names_fall_back_to_identity_and_sort() {
        assert_eq!(display_name("  ", "user-9"), "user-9");
        assert_eq!(display_name("Bob", "user-9"), "Bob");
        let p = |id: &str, name: &str| ParticipantInfo {
            identity: id.into(),
            name: name.into(),
            is_local: false,
            mic_muted: true,
            screen_sharing: false,
        };
        let mut list = vec![p("user-3", "carol"), p("user-2", "Bob"), p("user-1", "bob")];
        sort_remote_participants(&mut list);
        let ids: Vec<_> = list.iter().map(|p| p.identity.as_str()).collect();
        assert_eq!(ids, ["user-1", "user-2", "user-3"]);
    }

    #[test]
    fn frame_timestamps_strictly_increase_across_idle_repeats() {
        let mut clock = FrameClock::default();
        // A real frame, then a still image: three idle repeats ~500 ms apart.
        // Before the fix every repeat was stamped `original + elapsed since the
        // previous repeat`, i.e. the same value each time.
        let first = clock.stamp(1_000_000);
        assert_eq!(first, 1_000_000);
        let r1 = clock.stamp_repeat(1_000_000, 500_000);
        let r2 = clock.stamp_repeat(1_000_000, 500_000);
        let r3 = clock.stamp_repeat(1_000_000, 500_000);
        assert_eq!((r1, r2, r3), (1_500_000, 2_000_000, 2_500_000));

        // The next real frame carries a capture time older than the last repeat
        // (repeats run on the wall clock): it must not go back in time.
        let late = clock.stamp(2_200_000);
        assert!(late > r3, "{late} <= {r3}");
        // Duplicates and zero elapsed time still move forward.
        let dup = clock.stamp(late);
        assert!(dup > late);
        let zero = clock.stamp_repeat(0, 0);
        assert!(zero > dup);
        // A normal, newer frame keeps its own capture time.
        assert_eq!(clock.stamp(9_000_000), 9_000_000);
    }

    #[test]
    fn mixer_key_separates_non_microphone_sources() {
        let sid: TrackSid = "TR_abc".to_string().try_into().unwrap();
        assert_eq!(mixer_key("user-1", TrackSource::Microphone, &sid), "user-1");
        assert_eq!(
            mixer_key("user-1", TrackSource::ScreenshareAudio, &sid),
            "user-1#TR_abc"
        );
    }

    #[test]
    fn settings_update_merges_and_resets_empty_device_ids() {
        let mut s = RuntimeAudioSettings {
            input_device_id: Some("mic".into()),
            output_device_id: Some("spk".into()),
            rnnoise_enabled: false,
            stereo_music_mode: false,
            ..Default::default()
        };
        AudioSettingsUpdate {
            input_device_id: Some(String::new()),
            rnnoise_enabled: Some(true),
            ..Default::default()
        }
        .apply_to(&mut s);
        assert_eq!(s.input_device_id, None);
        assert_eq!(s.output_device_id.as_deref(), Some("spk"));
        assert!(s.rnnoise_enabled);
        assert!(!s.stereo_music_mode);
    }

    #[test]
    fn i420_copy_validates_plane_sizes() {
        let ok = CapturedI420Frame {
            width: 3,
            height: 3,
            y: vec![1; 9],
            u: vec![2; 4],
            v: vec![3; 4],
            timestamp_us: 0,
            #[cfg(target_os = "windows")]
            dxgi: None,
            #[cfg(target_os = "windows")]
            nv12: None,
        };
        let bad = CapturedI420Frame {
            y: vec![1; 8],
            ..ok.clone()
        };
        assert!(i420_buffer_from_frame(&bad).is_none());
        // `ok` needs libwebrtc buffers; plane copy itself is tested below.
        let mut dst = vec![0u8; 4 * 3];
        copy_plane(&ok.y, 3, 3, &mut dst, 4);
        assert_eq!(dst, vec![1, 1, 1, 0, 1, 1, 1, 0, 1, 1, 1, 0]);
    }

    #[test]
    fn screen_share_publishes_three_simulcast_layers_at_1080p_and_avoids_duplicates() {
        let vp8 = (VideoCodec::VP8, VideoEncoderBackend::Auto);
        let opts = screen_share_publish_options(1920, 1080, 8_000_000, 60, false, vp8);
        assert!(opts.simulcast);
        assert_eq!(opts.stream, "screen");
        assert!(matches!(
            opts.degradation_preference,
            Some(DegradationPreference::MaintainResolution)
        ));
        assert!(matches!(
            screen_share_publish_options(1920, 1080, 8_000_000, 60, true, vp8)
                .degradation_preference,
            Some(DegradationPreference::MaintainFramerate)
        ));
        let encodings = livekit::options::compute_video_encodings(1920, 1080, &opts);
        assert_eq!(encodings.len(), 3);
        // Highest layer first: full 1080p at the requested bitrate.
        assert_eq!(encodings[0].rid, "f");
        assert_eq!(encodings[0].scale_resolution_down_by, Some(1.0));
        assert_eq!(encodings[0].max_bitrate, Some(8_000_000));
        assert_eq!(encodings[0].max_framerate, Some(60.0));
        // Mid layer (R1): 1080 / 720 = 1.5x downscale, 30 fps, 2.5 Mbps.
        assert_eq!(encodings[1].rid, "h");
        assert_eq!(encodings[1].scale_resolution_down_by, Some(1.5));
        assert_eq!(encodings[1].max_bitrate, Some(2_500_000));
        assert_eq!(encodings[1].max_framerate, Some(30.0));
        // Low layer: 1080 / 360 = 3x downscale, 30 fps, 500 kbps.
        assert_eq!(encodings[2].rid, "q");
        assert_eq!(encodings[2].scale_resolution_down_by, Some(3.0));
        assert_eq!(encodings[2].max_bitrate, Some(500_000));
        assert_eq!(encodings[2].max_framerate, Some(30.0));
        // Total 1080p60 video stays within the ~12 Mbps VPN tunnel.
        let total_bps: u64 = encodings.iter().filter_map(|e| e.max_bitrate).sum();
        assert_eq!(total_bps, 11_000_000);
        // SFU VideoLayer dimensions advertised at publish time.
        let layers = livekit::options::video_layers_from_encodings(1920, 1080, &encodings);
        let dims: Vec<(u32, u32, u32)> =
            layers.iter().map(|l| (l.width, l.height, l.bitrate)).collect();
        assert_eq!(
            dims,
            vec![
                (1920, 1080, 8_000_000),
                (1280, 720, 2_500_000),
                (640, 360, 500_000),
            ]
        );

        // 720p and Steam Deck 1280x800 omit the 720p mid layer to avoid near-duplicate tiers.
        let opts_720 = screen_share_publish_options(1280, 720, 6_000_000, 60, true, vp8);
        let enc_720 = livekit::options::compute_video_encodings(1280, 720, &opts_720);
        assert_eq!(enc_720.len(), 2);
        assert_eq!(enc_720[0].rid, "h");
        assert_eq!(enc_720[0].scale_resolution_down_by, Some(1.0));
        assert_eq!(enc_720[1].rid, "q");
        assert_eq!(enc_720[1].scale_resolution_down_by, Some(2.0));

        let opts_deck = screen_share_publish_options(1280, 800, 6_000_000, 60, true, vp8);
        let enc_deck = livekit::options::compute_video_encodings(1280, 800, &opts_deck);
        assert_eq!(enc_deck.len(), 2);

        // 360p disables simulcast cleanly (no duplicate 360p layer, no SDK unwrap panic).
        let opts_360 = screen_share_publish_options(640, 360, 1_000_000, 30, false, vp8);
        assert!(!opts_360.simulcast);
        assert!(opts_360.simulcast_layers.is_none());
        let enc_360 = livekit::options::compute_video_encodings(640, 360, &opts_360);
        assert_eq!(enc_360.len(), 1);

        // Low-fps / low-bitrate 1080p caps lower layers so bitrates & fps stay monotonic.
        let opts_low = screen_share_publish_options(1920, 1080, 3_000_000, 15, false, vp8);
        let enc_low = livekit::options::compute_video_encodings(1920, 1080, &opts_low);
        assert_eq!(enc_low.len(), 3);
        assert_eq!(enc_low[1].max_bitrate, Some(1_500_000));
        assert_eq!(enc_low[1].max_framerate, Some(15.0));
        assert_eq!(enc_low[2].max_bitrate, Some(500_000));
        assert_eq!(enc_low[2].max_framerate, Some(15.0));
    }

    #[test]
    fn audio_publish_options_match_a5_and_s1() {
        let speech = mic_publish_options(false);
        assert_eq!(speech.source, TrackSource::Microphone);
        assert_eq!(speech.stream, "camera");
        assert!(speech.audio_encoding.is_none());
        assert!(speech.dtx);
        assert!(speech.red);

        let music = mic_publish_options(true);
        assert_eq!(music.source, TrackSource::Microphone);
        assert_eq!(music.stream, "camera");
        assert_eq!(music.audio_encoding.as_ref().map(|e| e.max_bitrate), Some(128_000));
        assert!(!music.dtx);
        assert!(!music.red);

        let screen_audio = screen_audio_publish_options();
        assert_eq!(screen_audio.source, TrackSource::ScreenshareAudio);
        assert_eq!(screen_audio.stream, "screen");
        assert_eq!(
            screen_audio.audio_encoding.as_ref().map(|e| e.max_bitrate),
            Some(128_000)
        );
        assert!(!screen_audio.dtx);
        assert!(!screen_audio.red);
        // Video and system audio share the exact same LiveKit stream id (S1).
        let screen_video = screen_share_publish_options(
            1920,
            1080,
            8_000_000,
            60,
            true,
            (VideoCodec::H264, VideoEncoderBackend::Vaapi),
        );
        assert_eq!(screen_video.stream, screen_audio.stream);
    }

    #[test]
    fn dynacast_is_on_unless_disabled_by_env() {
        assert!(dynacast_enabled(None));
        assert!(dynacast_enabled(Some("")));
        assert!(dynacast_enabled(Some("0")));
        assert!(!dynacast_enabled(Some("1")));
        assert!(!dynacast_enabled(Some(" TRUE ")));
    }

    #[test]
    fn native_room_disables_auto_subscribe_and_subscribes_only_non_viewer_audio() {
        assert!(!native_room_options().auto_subscribe);
        let mic = TrackSource::Microphone;
        assert!(should_subscribe_audio(TrackKind::Audio, mic, "user-1", "", false));
        assert!(!should_subscribe_audio(TrackKind::Video, TrackSource::Screenshare, "user-1", "", false));
        assert!(!should_subscribe_audio(TrackKind::Audio, mic, "user-1-viewer", "", false));
        assert!(!should_subscribe_audio(
            TrackKind::Audio,
            mic,
            "user-1",
            r#"{"userId":1,"isViewer":true}"#,
            false
        ));
    }

    #[test]
    fn rest_gate_waits_for_all_layers_paused_and_wakes_at_once() {
        use std::time::{Duration, Instant};
        let t0 = Instant::now();
        let mut gate = RestGate::default();
        // Unknown layers (no transceiver yet) never rest.
        assert!(!gate.update(&[], t0 + Duration::from_secs(5)));
        assert!(!gate.update(&[true, false], t0));
        assert!(!gate.update(&[false, false], t0));
        assert!(!gate.update(&[false, false], t0 + Duration::from_millis(900)));
        assert!(gate.update(&[false, false], t0 + REST_AFTER));
        assert!(!gate.update(&[false, true], t0 + REST_AFTER + Duration::from_millis(250)));
        // A new pause starts the delay over.
        let t1 = t0 + Duration::from_secs(3);
        assert!(!gate.update(&[false], t1));
        assert!(gate.update(&[false], t1 + REST_AFTER));
    }

    #[test]
    fn layer_summary_names_each_rid() {
        let layers = vec![
            PublishingLayer { rid: "h".into(), quality: PublishingLayerQuality::High, active: false, max_framerate: None },
            PublishingLayer { rid: "q".into(), quality: PublishingLayerQuality::Low, active: true, max_framerate: None },
            PublishingLayer { rid: String::new(), quality: PublishingLayerQuality::Low, active: true, max_framerate: None },
        ];
        assert_eq!(describe_layers(&layers), "h=off q=ON -=ON");
    }

    #[test]
    fn capture_fps_follows_the_fastest_active_layer() {
        let layer = |rid: &str, active: bool, fps: Option<u32>| PublishingLayer {
            rid: rid.into(),
            quality: PublishingLayerQuality::Low,
            active,
            max_framerate: fps,
        };
        let f = layer("f", true, Some(60));
        let h = layer("h", true, Some(30));
        let q = layer("q", true, Some(15));
        assert_eq!(active_layers_fps(&[f.clone(), h.clone(), q.clone()]), 60);
        let f_off = layer("f", false, Some(60));
        assert_eq!(active_layers_fps(&[f_off.clone(), h.clone(), q.clone()]), 30, "only h and q watched");
        assert_eq!(active_layers_fps(&[f_off.clone(), layer("h", false, Some(30)), q]), 15);
        assert_eq!(active_layers_fps(&[f_off, layer("h", true, None)]), 0, "an unlimited layer is not capped");
        assert_eq!(active_layers_fps(&[]), 0);
    }

    #[test]
    fn screen_share_audio_follows_whether_the_stream_is_hidden() {
        let screen = TrackSource::ScreenshareAudio;
        assert!(should_subscribe_audio(TrackKind::Audio, screen, "user-1", "", false));
        assert!(!should_subscribe_audio(TrackKind::Audio, screen, "user-1", "", true));
        // Hiding someone's screen never mutes their voice.
        assert!(should_subscribe_audio(TrackKind::Audio, TrackSource::Microphone, "user-1", "", true));

        let hidden = HiddenScreenAudio::default();
        assert!(!hidden.contains("user-1"));
        lock_std(&hidden.0).insert("user-1".to_string());
        assert!(hidden.clone().contains("user-1"));
        assert!(!hidden.contains("user-2"));
    }

    #[test]
    fn pcm_pump_stats_tracks_silences_drops_and_gaps() {
        assert_eq!(expected_10ms_samples(48_000, 1), Some(480));
        assert_eq!(expected_10ms_samples(48_000, 2), Some(960));
        assert!(is_silent_pcm(&[0; 480]));
        assert!(!is_silent_pcm(&[0, 12, 0]));

        let t0 = std::time::Instant::now();
        let mut stats = PcmPumpStats::new(t0);
        stats.observe_arrival(t0);
        stats.record_sent(false);
        stats.observe_arrival(t0 + std::time::Duration::from_millis(10));
        stats.record_sent(true);
        // 150 ms stall -> counted as a gap.
        let t_gap = t0 + std::time::Duration::from_millis(160);
        stats.observe_arrival(t_gap);
        assert_eq!(stats.record_malformed(), 1);
        assert_eq!(stats.record_capture_error(), 1);
        assert!(stats.take_report_if_due(t_gap).is_none());

        let t_due = t0 + PCM_PUMP_STATS_INTERVAL;
        let report = stats.take_report_if_due(t_due).expect("report due at 30 s");
        assert_eq!(
            report,
            PcmPumpReport {
                frames_sent: 2,
                silent_frames: 1,
                dropped_malformed: 1,
                dropped_capture_err: 1,
                gaps: 1,
                max_gap_ms: 150,
            }
        );
        assert!(report.is_troubled());

        // Counters reset for the next window.
        let t_next = t_due + PCM_PUMP_STATS_INTERVAL;
        stats.record_sent(true);
        let clean = stats.take_report_if_due(t_next).expect("second report due");
        assert_eq!(clean.frames_sent, 1);
        assert_eq!(clean.silent_frames, 1);
        assert_eq!(clean.dropped_malformed, 0);
        assert_eq!(clean.dropped_capture_err, 0);
        assert_eq!(clean.gaps, 0);
        assert!(!clean.is_troubled());
    }

    #[test]
    fn sender_stats_say_whether_the_encoder_is_hardware() {
        use VideoEncoderBackend::*;
        let vaapi = encoder_choice((VideoCodec::H264, Vaapi));
        assert_eq!((vaapi.codec.as_str(), vaapi.backend.as_str(), vaapi.hardware), ("H264", "Vaapi", true));
        assert!(encoder_choice((VideoCodec::H264, Nvenc)).hardware);
        let vp8 = encoder_choice((VideoCodec::VP8, Auto));
        assert_eq!((vp8.codec.as_str(), vp8.backend.as_str(), vp8.hardware), ("VP8", "Auto", false));
        assert!(!encoder_choice((VideoCodec::VP8, Software)).hardware);
    }

    #[test]
    fn screen_share_prefers_gpu_h264_and_falls_back_to_software_vp8() {
        use VideoEncoderBackend::*;
        assert!(matches!(
            choose_screen_share_encoder(&[Auto, Software, Vaapi, Hardware], ""),
            (VideoCodec::H264, Vaapi)
        ));
        assert!(matches!(
            choose_screen_share_encoder(&[Auto, Software, Nvenc, Hardware], ""),
            (VideoCodec::H264, Nvenc)
        ));
        assert!(matches!(
            choose_screen_share_encoder(&[Auto, Software], ""),
            (VideoCodec::VP8, Auto)
        ));
        assert!(matches!(
            choose_screen_share_encoder(&[Auto, Software, Vaapi], "software"),
            (VideoCodec::VP8, Auto)
        ));
        // Windows: list_available() as reported with the vaon12 DLLs and a D3D12 encoder.
        assert!(matches!(
            choose_screen_share_encoder(&[Auto, Software, PreEncoded, Vaapi, Hardware], ""),
            (VideoCodec::H264, Vaapi)
        ));
        // No hardware backend available: stay on software VP8.
        assert!(matches!(
            choose_screen_share_encoder(&[Auto, Software, PreEncoded], ""),
            (VideoCodec::VP8, Auto)
        ));
        let generic = choose_screen_share_encoder(&[Auto, Software, PreEncoded, Hardware], "");
        if cfg!(windows) {
            assert!(matches!(generic, (VideoCodec::H264, Hardware)));
        } else {
            assert!(matches!(generic, (VideoCodec::VP8, Auto)));
        }
        assert!(matches!(
            choose_screen_share_encoder(&[Auto, Software, Hardware], "software"),
            (VideoCodec::VP8, Auto)
        ));
        let opts = screen_share_publish_options(
            1920,
            1080,
            4_000_000,
            30,
            true,
            (VideoCodec::H264, Vaapi),
        );
        assert!(matches!(opts.video_codec, VideoCodec::H264));
        assert_eq!(opts.video_encoder, Vaapi);
    }

    #[test]
    fn nvenc_override_preserves_automatic_fallback() {
        use VideoEncoderBackend::*;
        let available = [Auto, Software, Vaapi, Nvenc, Hardware];
        assert_eq!(choose_screen_share_encoder(&available, ""), (VideoCodec::H264, Vaapi));
        let expected = if cfg!(windows) { Nvenc } else { Vaapi };
        assert_eq!(choose_screen_share_encoder(&available, "NVENC"), (VideoCodec::H264, expected));
        assert_eq!(choose_screen_share_encoder(&[Auto, Software, Vaapi], "nvenc"), (VideoCodec::H264, Vaapi));
        assert_eq!(choose_screen_share_encoder(&[Auto, Software], "nvenc"), (VideoCodec::VP8, Auto));
    }

    #[test]
    fn software_share_limit_parses_env_spec() {
        assert_eq!(software_share_limit(None), Some((1920, 1080, 30)));
        assert_eq!(software_share_limit(Some("")), Some((1920, 1080, 30)));
        assert_eq!(software_share_limit(Some("off")), None);
        assert_eq!(software_share_limit(Some("OFF")), None);
        assert_eq!(software_share_limit(Some("none")), None);
        assert_eq!(
            software_share_limit(Some("1280x720@60")),
            Some((1280, 720, 60))
        );
        assert_eq!(
            software_share_limit(Some(" 1600X900@45 ")),
            Some((1600, 900, 45))
        );
        assert_eq!(
            software_share_limit(Some("basura")),
            Some((1920, 1080, 30))
        );
        assert_eq!(
            software_share_limit(Some("0x720@30")),
            Some((1920, 1080, 30))
        );
    }

    #[test]
    fn software_share_clamps_resolution_fps_and_bitrate() {
        let high = CaptureConfig {
            width: 1920,
            height: 1080,
            fps: 60,
            bitrate_bps: 8_000_000,
            source_id: Some("display:1".into()),
            motion: true,
            ..CaptureConfig::default()
        };

        let at_30 = clamp_config_for_software(&high, (1920, 1080, 30));
        assert_eq!((at_30.width, at_30.height, at_30.fps), (1920, 1080, 30));
        assert_eq!(at_30.bitrate_bps, 6_220_800);
        assert_eq!(at_30.source_id, high.source_id);
        assert_eq!(at_30.motion, high.motion);
        assert_eq!(at_30.show_cursor, high.show_cursor);
        assert_eq!(at_30.preview_frames, high.preview_frames);

        let at_720p60 = clamp_config_for_software(&high, (1280, 720, 60));
        assert_eq!(
            (at_720p60.width, at_720p60.height, at_720p60.fps),
            (1280, 720, 60)
        );
        assert_eq!(at_720p60.bitrate_bps, 5_529_600);

        let within_limit = CaptureConfig {
            width: 1280,
            height: 720,
            fps: 30,
            bitrate_bps: 2_000_000,
            ..CaptureConfig::default()
        };
        assert_eq!(
            clamp_config_for_software(&within_limit, SOFTWARE_SHARE_DEFAULT_LIMIT),
            within_limit
        );

        let zero_dims = CaptureConfig {
            width: 0,
            height: 0,
            fps: 60,
            bitrate_bps: 8_000_000,
            ..CaptureConfig::default()
        };
        let clamped_zero = clamp_config_for_software(&zero_dims, SOFTWARE_SHARE_DEFAULT_LIMIT);
        assert_eq!(
            (clamped_zero.width, clamped_zero.height, clamped_zero.fps),
            (1920, 1080, 30)
        );
        assert_eq!(clamped_zero.bitrate_bps, 6_220_800);

        let small_high_br = CaptureConfig {
            width: 640,
            height: 360,
            fps: 30,
            bitrate_bps: 3_000_000,
            ..CaptureConfig::default()
        };
        assert_eq!(
            clamp_config_for_software(&small_high_br, SOFTWARE_SHARE_DEFAULT_LIMIT).bitrate_bps,
            1_500_000
        );

        let small_low_br = CaptureConfig {
            width: 640,
            height: 360,
            fps: 30,
            bitrate_bps: 1_000_000,
            ..CaptureConfig::default()
        };
        assert_eq!(
            clamp_config_for_software(&small_low_br, SOFTWARE_SHARE_DEFAULT_LIMIT).bitrate_bps,
            1_000_000
        );
    }

    #[test]
    fn preview_bmp_downscales_and_encodes_valid_header() {
        let frame = CapturedI420Frame {
            width: 640,
            height: 360,
            y: vec![128; 640 * 360],
            u: vec![128; 320 * 180],
            v: vec![128; 320 * 180],
            timestamp_us: 0,
            #[cfg(target_os = "windows")]
            dxgi: None,
            #[cfg(target_os = "windows")]
            nv12: None,
        };
        let (pw, ph, url) = encode_i420_preview_bmp_data_url(&frame, 320).expect("valid preview");
        assert_eq!((pw, ph), (320, 180));
        assert!(url.starts_with("data:image/bmp;base64,Qk0"));
    }

    #[test]
    fn preview_bmp_keeps_aspect_ratio_including_portrait_and_odd_output() {
        assert_eq!(preview_dimensions(1920, 1080, 360), Some((360, 202)));
        assert_eq!(preview_dimensions(1080, 1920, 360), Some((360, 640)));
        assert_eq!(preview_dimensions(1920, 1084, 360), Some((360, 203)));
        assert_eq!(preview_dimensions(200, 100, 360), Some((200, 100)));
        assert_eq!(preview_dimensions(0, 1080, 360), None);
        assert_eq!(preview_dimensions(1920, 1080, 1), None);
        // With a 360x202 NV12 texture, retain the requested odd BMP height.
        let y = vec![128; 360 * 202];
        let uv = vec![128; 180 * 101];
        let (w, h, _) = encode_preview_bmp_planes(
            (360, 202), [&y, &uv, &uv], [360, 180, 180], (360, 203),
        ).unwrap();
        assert_eq!((w, h), (360, 203));
    }

    #[test]
    fn preview_bmp_reads_padded_i420_without_copying_padding() {
        let y = [16, 30, 80, 235, 17, 31, 81, 234, 18, 32, 82, 233, 19, 33, 83, 232];
        let u = [70, 110, 120, 150];
        let v = [160, 180, 150, 70];
        let expected = encode_preview_bmp_planes((4, 4), [&y, &u, &v], [4, 2, 2], (3, 3));
        assert!(expected.is_some());
        let padded_y = [16, 30, 80, 235, 255, 17, 31, 81, 234, 255,
            18, 32, 82, 233, 255, 19, 33, 83, 232];
        let padded_u = [70, 110, 255, 120, 150];
        let padded_v = [160, 180, 0, 0, 150, 70];
        assert_eq!(encode_preview_bmp_planes(
            (4, 4), [&padded_y, &padded_u, &padded_v], [5, 3, 4], (3, 3),
        ), expected);
        assert!(encode_preview_bmp_planes((4, 4), [&padded_y[..18], &padded_u, &padded_v],
            [5, 3, 4], (3, 3)).is_none());
        assert!(encode_preview_bmp_planes((4, 4), [&y, &u, &v], [3, 2, 2], (3, 3)).is_none());
    }

    #[test]
    fn preview_bmp_samples_interleaved_nv12_with_the_original_chroma_order() {
        let y = [16, 30, 80, 235, 17, 31, 81, 234, 18, 32, 82, 233, 19, 33, 83, 232];
        let u = [70, 110, 120, 150];
        let v = [160, 180, 150, 70];
        let uv = [70, 160, 110, 180, 255, 255, 120, 150, 150, 70];
        let expected = encode_preview_bmp_planes((4, 4), [&y, &u, &v], [4, 2, 2], (3, 3));
        assert!(expected.is_some());
        assert_eq!(encode_preview_nv12_planes((4, 4), &y, &uv, (4, 6), (3, 3)), expected);
        assert!(encode_preview_nv12_planes((4, 4), &y, &uv[..9], (4, 6), (3, 3)).is_none());
        assert!(encode_preview_nv12_planes((4, 4), &y, &uv, (4, 3), (3, 3)).is_none());
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn windows_preview_worker_encodes_cpu_frame_and_stops_when_dropped() {
        let (worker, mut images) = WindowsPreviewWorker::start().unwrap();
        let frame = Arc::new(CapturedI420Frame {
            width: 640,
            height: 360,
            timestamp_us: 0,
            y: vec![128; 640 * 360],
            u: vec![128; 320 * 180],
            v: vec![128; 320 * 180],
            dxgi: None,
            nv12: None,
        });
        worker.submit(Arc::clone(&frame));
        let image = tokio::time::timeout(std::time::Duration::from_secs(3), images.recv())
            .await.unwrap().unwrap();
        assert_eq!((image.0, image.1), (360, 202));
        assert_eq!(image, encode_i420_preview_bmp_data_url(&frame, PREVIEW_MAX_WIDTH).unwrap());
        drop(worker);
        assert!(tokio::time::timeout(std::time::Duration::from_secs(3), images.recv())
            .await.unwrap().is_none());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_preview_accepts_nv12_without_i420_planes() {
        use livekit::webrtc::video_frame::NV12Buffer;
        let mut buffer = NV12Buffer::new(4, 4);
        let (y, uv) = buffer.data_mut();
        y.copy_from_slice(&[16, 30, 80, 235, 17, 31, 81, 234, 18, 32, 82, 233, 19, 33, 83, 232]);
        uv.copy_from_slice(&[70, 160, 110, 180, 120, 150, 150, 70]);
        let frame = CapturedI420Frame {
            width: 4, height: 4, timestamp_us: 0,
            y: Vec::new(), u: Vec::new(), v: Vec::new(), dxgi: None,
            nv12: Some(Arc::new(buffer)),
        };
        let mut reader = livekit::webrtc::native::DxgiPreviewReader::default();
        let (w, h, url) = encode_windows_preview(&frame, &mut reader, true, 4).unwrap();
        assert_eq!((w, h), (4, 4));
        assert!(url.starts_with("data:image/bmp;base64,Qk"));
    }

    /// N3: a stop that joins threads must not stall the async workers. On a
    /// current-thread runtime an inline 150 ms stop would freeze the ticker.
    #[tokio::test(flavor = "current_thread")]
    async fn blocking_stops_leave_the_async_runtime_responsive() {
        let ticks = Arc::new(AtomicU64::new(0));
        let ticker = {
            let ticks = Arc::clone(&ticks);
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                    ticks.fetch_add(1, Ordering::Relaxed);
                }
            })
        };
        let stopped = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&stopped);
        stop_blocking("test", move || {
            std::thread::sleep(std::time::Duration::from_millis(150));
            flag.store(true, Ordering::Relaxed);
        })
        .await;
        ticker.abort();
        assert!(stopped.load(Ordering::Relaxed));
        assert!(ticks.load(Ordering::Relaxed) >= 5, "runtime stalled during the stop");
    }

    #[test]
    fn starting_flag_is_cleared_even_after_a_panic() {
        let flag = AtomicBool::new(true);
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = StartingFlag(&flag);
            panic!("capture start blew up");
        }));
        assert!(result.is_err());
        assert!(!flag.load(Ordering::Acquire));
    }

    #[test]
    fn reconnection_events_map_to_ui_connection_states() {
        assert_eq!(reconnect_state(&RoomEvent::Reconnecting), Some("reconnecting"));
        assert_eq!(reconnect_state(&RoomEvent::Reconnected), Some("connected"));
        assert_eq!(
            reconnect_state(&RoomEvent::ActiveSpeakersChanged { speakers: vec![] }),
            None
        );
    }
}
