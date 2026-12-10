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

use std::collections::HashMap;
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
use tokio::sync::{broadcast, mpsc, Mutex};
use tokio::task::JoinHandle;
use tracing::{debug, error, info, warn};

use crate::audio::{AudioConfig, AudioPipeline, RuntimeAudioSettings};
use crate::capture::{CaptureConfig, CapturedI420Frame, ScreenCaptureSession};
use crate::mixer::AudioMixer;
use crate::system_audio::{
    SystemAudioCapture, SYSTEM_AUDIO_CHANNELS, SYSTEM_AUDIO_FRAME_SAMPLES, SYSTEM_AUDIO_SAMPLE_RATE,
};

/// Format requested from `NativeAudioStream` for remote tracks (matches the mixer).
pub const REMOTE_AUDIO_SAMPLE_RATE: u32 = 48_000;
pub const REMOTE_AUDIO_CHANNELS: u16 = 2;
/// Opus bitrate for the system-audio track (music quality, stereo).
const SCREEN_AUDIO_BITRATE_BPS: u64 = 128_000;

/// High-level events emitted by the native media engine toward the UI over IPC.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "event", content = "data", rename_all = "snake_case")]
pub enum MediaEvent {
    ConnectionStateChanged { state: String, room: Option<String> },
    MicMutedChanged { muted: bool },
    DeafenedChanged { deafened: bool },
    ScreenShareStateChanged { active: bool },
    /// Periodic downscaled local preview frame while native screen share is active.
    ScreenPreviewFrame { width: u32, height: u32, data_url: String },
    ActiveSpeakersChanged { speaker_ids: Vec<String> },
    /// Full roster (local participant first), sent on join and whenever a
    /// participant joins/leaves, (un)mutes or (un)publishes a track.
    ParticipantsChanged { participants: Vec<ParticipantInfo> },
    /// The engine lost, re-opened or switched an audio device (`kind`: input/output;
    /// `state`: lost/reopened/switched; `device_id`: UI id in use, `None` = default).
    AudioDeviceChanged { kind: String, state: String, device_id: Option<String> },
    Error { message: String },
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

/// Snapshot returned by the `get_status` RPC.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ClientStatus {
    pub connected: bool,
    pub room: Option<String>,
    pub mic_muted: bool,
    pub deafened: bool,
    pub screen_sharing: bool,
    /// Identity of the native participant while connected.
    pub local_identity: Option<String>,
    /// Current roster (same content as the last `participants_changed`).
    pub participants: Vec<ParticipantInfo>,
}

/// Partial update of [`RuntimeAudioSettings`] (only `Some` fields change).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AudioSettingsUpdate {
    pub input_device_id: Option<String>,
    pub output_device_id: Option<String>,
    pub rnnoise_enabled: Option<bool>,
    pub stereo_music_mode: Option<bool>,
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
        if let Some(v) = self.stereo_music_mode {
            settings.stereo_music_mode = v;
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
    events_tx: broadcast::Sender<MediaEvent>,
    /// Lets background tasks (room events, video pump) run end-of-session
    /// cleanup on the client without keeping it alive.
    weak_self: Weak<Self>,
}

impl LiveKitClient {
    /// Creates a new [`LiveKitClient`] that plays remote audio through `mixer`,
    /// along with a broadcast receiver for UI events.
    pub fn new(mixer: Arc<AudioMixer>) -> (Arc<Self>, broadcast::Receiver<MediaEvent>) {
        let (events_tx, events_rx) = broadcast::channel(128);
        let client = Arc::new_cyclic(|weak_self| Self {
            state: Mutex::new(None),
            mixer,
            settings: StdMutex::new(RuntimeAudioSettings::default()),
            status: Arc::new(StdMutex::new(ClientStatus::default())),
            screen_share_starting: AtomicBool::new(false),
            share_generation: AtomicU64::new(0),
            events_tx,
            weak_self: weak_self.clone(),
        });
        let device_events = client.events_tx.clone();
        crate::audio::set_device_event_sink(move |e| {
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
        let (room, room_events) = Room::connect(url, token, RoomOptions::default())
            .await
            .context("Failed to connect to LiveKit room")?;
        let room = Arc::new(room);
        let room_name = room.name().to_string();
        info!(room = %room_name, "Connected to LiveKit room");

        let alive = Arc::new(AtomicBool::new(true));
        let room_events_task = tokio::spawn(run_room_events(
            room_events,
            Arc::clone(&room),
            room_name,
            Arc::clone(&self.mixer),
            self.events_tx.clone(),
            Arc::clone(&self.status),
            Arc::clone(&alive),
            self.weak_self.clone(),
        ));

        let settings = self.audio_settings();
        let mic = match start_mic_chain(&room, &settings, &self.mixer, None).await {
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
            mic.pipeline.stop();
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

        let Some(active) = guard.as_mut() else {
            return Ok(next);
        };

        let needs_restart = next.input_device_id != previous.input_device_id
            || next.output_device_id != previous.output_device_id
            || next.stereo_music_mode != previous.stereo_music_mode
            || active.mic.is_none();

        if !needs_restart {
            if let Some(mic) = active.mic.as_ref() {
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
            old.pipeline.stop();
        }

        match start_mic_chain(&active.room, &next, &self.mixer, reuse.clone()).await {
            Ok(mic) => {
                mic.pipeline.set_muted(muted);
                set_mic_publication_muted(&active.room, &mic.track_sid, muted);
                active.mic = Some(mic);
                Ok(next)
            }
            Err(err) => {
                warn!(error = %err, "Audio restart failed; reverting to previous settings");
                *lock_std(&self.settings) = previous.clone();
                match start_mic_chain(&active.room, &previous, &self.mixer, reuse).await {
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

    /// Starts native OS screen capture and publishes it as a LiveKit
    /// screenshare track (plus optional system audio).
    pub async fn start_screen_share(
        &self,
        config: CaptureConfig,
        include_system_audio: bool,
    ) -> Result<()> {
        {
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
        }

        let result = self
            .start_screen_share_inner(config, include_system_audio)
            .await;
        self.screen_share_starting.store(false, Ordering::Release);
        result
    }

    async fn start_screen_share_inner(
        &self,
        config: CaptureConfig,
        include_system_audio: bool,
    ) -> Result<()> {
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
        let capture_session =
            tokio::task::spawn_blocking(move || ScreenCaptureSession::start(capture_cfg, frame_tx))
                .await
                .map_err(|e| anyhow!("Screen capture start task panicked: {e}"))?
                .context("Failed to start native screen capture")?;

        let system_audio = if include_system_audio {
            let (pcm_tx, pcm_rx) = mpsc::channel::<Vec<i16>>(32);
            let mixer = Arc::clone(&self.mixer);
            let started =
                tokio::task::spawn_blocking(move || SystemAudioCapture::start(mixer, pcm_tx))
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
                    self.emit(MediaEvent::Error {
                        message: format!("System audio unavailable, sharing video only: {err:#}"),
                    });
                    None
                }
            }
        } else {
            None
        };

        let mut guard = self.state.lock().await;
        let Some(active) = guard.as_mut() else {
            capture_session.stop();
            if let Some((capture, _)) = system_audio {
                capture.stop();
            }
            bail!("Left the LiveKit room while screen share was starting");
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
            config.bitrate_bps,
            config.fps,
            config.motion,
            encoder,
        );

        let publication = match active
            .room
            .local_participant()
            .publish_track(LocalTrack::Video(local_video_track.clone()), publish_opts)
            .await
        {
            Ok(p) => p,
            Err(err) => {
                video_pump_task.abort();
                capture_session.stop();
                if let Some((capture, _)) = system_audio {
                    capture.stop();
                }
                return Err(anyhow!(err).context("Failed to publish native screenshare track"));
            }
        };
        let track_sid = publication.sid();
        // Games/video: drop to 720p/540p when the upload cannot carry the configured
        // resolution (resolution_adapt.rs). Text/UI keeps its resolution.
        let adapt = if config.motion {
            crate::resolution_adapt::ResolutionAdapter::new(config.height, config.fps, config.bitrate_bps)
                .map(|a| (a, config.resolution_cap.clone()))
        } else {
            None
        };
        let stats_task = tokio::spawn(crate::screen_stats::run_screen_share_stats(
            local_video_track,
            adapt,
            encoder_choice(encoder),
        ));

        // --- Optional system audio track (non-fatal) -------------------------
        let audio = match system_audio {
            Some((capture, pcm_rx)) => match publish_screen_audio(&active.room, pcm_rx).await {
                Ok((pump_task, audio_sid)) => Some(ScreenShareAudio {
                    capture,
                    pump_task,
                    track_sid: audio_sid,
                }),
                Err(err) => {
                    capture.stop();
                    warn!(error = %err, "Failed to publish system audio; sharing video only");
                    self.emit(MediaEvent::Error {
                        message: format!(
                            "Could not publish system audio, sharing video only: {err:#}"
                        ),
                    });
                    None
                }
            },
            None => None,
        };

        // Capture + encoding must never compete with the game (see `gpu.rs`).
        crate::gpu::set_sharing_priority(true);
        active.screen_share = Some(ActiveScreenShare {
            generation,
            capture_session,
            video_pump_task,
            stats_task,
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
        Ok(())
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

fn lock_std<T>(m: &StdMutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poison| poison.into_inner())
}

/// Starts the audio pipeline and wires it to a published mic track. When
/// `reuse` holds a source whose format matches the new pipeline, the existing
/// publication is kept; otherwise the old track is unpublished and a new one
/// is published.
async fn start_mic_chain(
    room: &Room,
    settings: &RuntimeAudioSettings,
    mixer: &Arc<AudioMixer>,
    reuse: Option<(NativeAudioSource, AudioConfig, TrackSid)>,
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
                100,
            );
            let track =
                LocalAudioTrack::create_audio_track("mic", RtcAudioSource::Native(source.clone()));
            let opts = TrackPublishOptions {
                source: TrackSource::Microphone,
                // Music mode: no DTX so quiet passages aren't cut.
                dtx: !settings.stereo_music_mode,
                ..Default::default()
            };
            let publication = match room
                .local_participant()
                .publish_track(LocalTrack::Audio(track), opts)
                .await
            {
                Ok(p) => p,
                Err(err) => {
                    pipeline.stop();
                    return Err(anyhow!(err).context("Failed to publish native microphone track"));
                }
            };
            (source, publication.sid())
        }
    };

    let pump_task = tokio::spawn(run_pcm_pump(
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

/// Publishes the system-audio track and spawns its PCM pump.
async fn publish_screen_audio(
    room: &Room,
    pcm_rx: mpsc::Receiver<Vec<i16>>,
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
        100,
    );
    let track =
        LocalAudioTrack::create_audio_track("screen-audio", RtcAudioSource::Native(source.clone()));
    let opts = TrackPublishOptions {
        source: TrackSource::ScreenshareAudio,
        audio_encoding: Some(AudioEncoding {
            max_bitrate: SCREEN_AUDIO_BITRATE_BPS,
        }),
        dtx: false,
        ..Default::default()
    };
    let publication = room
        .local_participant()
        .publish_track(LocalTrack::Audio(track), opts)
        .await
        .context("Failed to publish screenshare audio track")?;

    debug_assert_eq!(
        SYSTEM_AUDIO_FRAME_SAMPLES,
        (SYSTEM_AUDIO_SAMPLE_RATE / 100) as usize * SYSTEM_AUDIO_CHANNELS as usize
    );
    let pump = tokio::spawn(run_pcm_pump(
        pcm_rx,
        source,
        SYSTEM_AUDIO_SAMPLE_RATE,
        SYSTEM_AUDIO_CHANNELS,
    ));
    Ok((pump, publication.sid()))
}

async fn stop_screen_share_chain(room: &Room, share: ActiveScreenShare) {
    crate::gpu::set_sharing_priority(false);
    share.video_pump_task.abort();
    share.stats_task.abort();
    share.capture_session.stop();
    if let Err(err) = room
        .local_participant()
        .unpublish_track(&share.track_sid)
        .await
    {
        error!(error = %err, "Failed to unpublish screenshare track");
    }
    if let Some(audio) = share.audio {
        audio.pump_task.abort();
        audio.capture.stop();
        if let Err(err) = room
            .local_participant()
            .unpublish_track(&audio.track_sid)
            .await
        {
            error!(error = %err, "Failed to unpublish screenshare audio track");
        }
    }
}

/// Forwards interleaved 10 ms PCM frames into a `NativeAudioSource`.
async fn run_pcm_pump(
    mut pcm_rx: mpsc::Receiver<Vec<i16>>,
    source: NativeAudioSource,
    sample_rate: u32,
    channels: u16,
) {
    let ch = channels.max(1) as usize;
    while let Some(pcm) = pcm_rx.recv().await {
        if pcm.is_empty() {
            continue;
        }
        let samples_per_channel = (pcm.len() / ch) as u32;
        let frame = AudioFrame {
            data: pcm.into(),
            sample_rate,
            num_channels: channels as u32,
            samples_per_channel,
        };
        if let Err(err) = source.capture_frame(&frame).await {
            warn!(error = %err, "Failed to push audio frame to NativeAudioSource");
        }
    }
}

/// Low simulcast layer added to native screen shares. The desktop UI subscribes to it
/// (via its viewer session) to preview your own broadcast without pulling the full
/// bitrate back through the VPN; remote viewers get the full layer as before.
const SCREEN_SHARE_LOW_LAYER: VideoPreset = VideoPreset::new(640, 360, 500_000, 30.0);

/// Default `(width, height, fps)` cap applied when screen share falls back to software VP8.
const SOFTWARE_SHARE_DEFAULT_LIMIT: (u32, u32, u32) = (1920, 1080, 30);
/// Floor for software-VP8 bitrate clamping (unless the requested bitrate is already lower).
const SOFTWARE_SHARE_MIN_BITRATE_BPS: u64 = 1_500_000;

fn parse_software_share_spec(trimmed: &str) -> Option<(u32, u32, u32)> {
    let (res, fps_str) = trimmed.split_once('@')?;
    let (w_str, h_str) = res.split_once(['x', 'X'])?;
    let w: u32 = w_str.trim().parse().ok()?;
    let h: u32 = h_str.trim().parse().ok()?;
    let fps: u32 = fps_str.trim().parse().ok()?;
    (w > 0 && h > 0 && fps > 0).then_some((w, h, fps))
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
    let (lw, lh, lfps) = limit;
    let width = if config.width == 0 {
        lw
    } else {
        config.width.min(lw)
    };
    let height = if config.height == 0 {
        lh
    } else {
        config.height.min(lh)
    };
    let fps = config.fps.min(lfps);
    let pixels_per_sec = (width as u64)
        .saturating_mul(height as u64)
        .saturating_mul(fps as u64);
    let bitrate_cap = (pixels_per_sec / 10).max(SOFTWARE_SHARE_MIN_BITRATE_BPS);
    let bitrate_bps = config.bitrate_bps.min(bitrate_cap);
    let mut clamped = config.clone();
    clamped.width = width;
    clamped.height = height;
    clamped.fps = fps;
    clamped.bitrate_bps = bitrate_bps;
    clamped
}

/// Codec + encoder backend for screen shares.
///
/// Software VP8 at 1080p (plus the low layer) costs 1.5-2.5 CPU cores and could not hold
/// 30 fps while a game was running, so prefer a GPU H.264 encoder (VAAPI on AMD/Intel,
/// NVENC on NVIDIA) when the runtime reports one. On Windows VAAPI runs on Microsoft's
/// D3D12 driver (vaon12, any GPU with D3D12 video encode); webrtc-sys only lists `Vaapi`
/// when the DLLs load and the GPU exposes an H.264 encode entrypoint, and wraps the encoder
/// in a software fallback if it fails later. Machines without one keep software VP8,
/// capped by default to 1920x1080@30 via `DISCORD2_SOFTWARE_SHARE_MAX` (accepts `WxH@FPS`
/// or `off`/`none`). `DISCORD2_VIDEO_ENCODER=software` forces the software path
/// (troubleshooting).
fn choose_screen_share_encoder(
    available: &[VideoEncoderBackend],
    force_software: bool,
) -> (VideoCodec, VideoEncoderBackend) {
    if !force_software {
        for hw in [VideoEncoderBackend::Vaapi, VideoEncoderBackend::Nvenc] {
            if available.contains(&hw) {
                return (VideoCodec::H264, hw);
            }
        }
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

fn screen_share_encoder() -> (VideoCodec, VideoEncoderBackend) {
    let available: Vec<VideoEncoderBackend> =
        VideoEncoderBackend::list_available().into_iter().collect();
    let force_software = std::env::var("DISCORD2_VIDEO_ENCODER")
        .map(|v| v.eq_ignore_ascii_case("software"))
        .unwrap_or(false);
    let chosen = choose_screen_share_encoder(&available, force_software);
    info!(
        ?available,
        codec = ?chosen.0,
        backend = ?chosen.1,
        hardware = is_hardware_backend(chosen.1),
        force_software,
        "Screen-share encoder selected"
    );
    crate::gpu::log_selected_encoder_adapter(&format!("{:?}", chosen.1));
    chosen
}

/// Publish options for the native screen-share video track: the requested encoding as
/// the top layer plus [`SCREEN_SHARE_LOW_LAYER`] (the SDK only adds it for >= 480 px).
/// `motion` content keeps its framerate under pressure; text/UI keeps its resolution.
fn screen_share_publish_options(
    bitrate_bps: u64,
    fps: u32,
    motion: bool,
    (video_codec, video_encoder): (VideoCodec, VideoEncoderBackend),
) -> TrackPublishOptions {
    TrackPublishOptions {
        video_codec,
        video_encoder,
        degradation_preference: Some(if motion {
            DegradationPreference::MaintainFramerate
        } else {
            DegradationPreference::MaintainResolution
        }),
        source: TrackSource::Screenshare,
        video_encoding: Some(VideoEncoding {
            max_bitrate: bitrate_bps,
            max_framerate: fps as f64,
        }),
        simulcast: true,
        simulcast_layers: Some(vec![SCREEN_SHARE_LOW_LAYER]),
        ..Default::default()
    }
}

const PREVIEW_MAX_WIDTH: u32 = 360;
const PREVIEW_INTERVAL: std::time::Duration = std::time::Duration::from_millis(250);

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
async fn run_video_pump(
    mut frame_rx: mpsc::Receiver<CapturedI420Frame>,
    video_source: NativeVideoSource,
    events_tx: broadcast::Sender<MediaEvent>,
    preview_frames: bool,
) {
    let mut last_preview = tokio::time::Instant::now() - PREVIEW_INTERVAL;
    let mut last_frame: Option<CapturedI420Frame> = None;
    let mut last_sent = tokio::time::Instant::now();
    let mut clock = FrameClock::default();
    let mut idle = tokio::time::interval(IDLE_FRAME_REPEAT);
    idle.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        let frame = tokio::select! {
            next = frame_rx.recv() => match next {
                Some(frame) => frame,
                None => break,
            },
            _ = idle.tick() => {
                if last_sent.elapsed() >= IDLE_FRAME_REPEAT {
                    if let Some(prev) = last_frame.as_ref() {
                        let elapsed_us = last_sent.elapsed().as_micros() as u64;
                        let mut repeat = prev.clone();
                        repeat.timestamp_us = clock.stamp_repeat(prev.timestamp_us, elapsed_us);
                        if push_frame(&video_source, &repeat) {
                            last_sent = tokio::time::Instant::now();
                        }
                    }
                }
                continue;
            }
        };

        let mut frame = frame;
        frame.timestamp_us = clock.stamp(frame.timestamp_us);
        if !push_frame(&video_source, &frame) {
            continue;
        }
        last_sent = tokio::time::Instant::now();

        if preview_frames
            && events_tx.receiver_count() > 0
            && last_preview.elapsed() >= PREVIEW_INTERVAL
        {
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

/// Hands one I420 frame to the encoder. Returns `false` for malformed frames.
fn push_frame(video_source: &NativeVideoSource, frame: &CapturedI420Frame) -> bool {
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
) -> Option<(u32, u32, String)> {
    let src_w = frame.width as usize;
    let src_h = frame.height as usize;
    let cw = src_w.div_ceil(2);
    let chh = src_h.div_ceil(2);
    if src_w < 2
        || src_h < 2
        || max_width < 2
        || frame.y.len() < src_w * src_h
        || frame.u.len() < cw * chh
        || frame.v.len() < cw * chh
    {
        return None;
    }

    let pw = frame.width.min(max_width).max(2);
    let ph = ((frame.height as u64 * pw as u64) / frame.width as u64).max(2) as u32;
    let row_stride = (pw as usize * 3).div_ceil(4) * 4;
    let pixel_bytes = row_stride * ph as usize;
    let file_size = 54 + pixel_bytes;

    let mut bmp = Vec::with_capacity(file_size);
    bmp.extend_from_slice(b"BM");
    bmp.extend_from_slice(&(file_size as u32).to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&54u32.to_le_bytes());
    // DIB header (BITMAPINFOHEADER)
    bmp.extend_from_slice(&40u32.to_le_bytes());
    bmp.extend_from_slice(&(pw as i32).to_le_bytes());
    // Negative height = top-down scanlines.
    bmp.extend_from_slice(&(-(ph as i32)).to_le_bytes());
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
            let cx = sx / 2;
            let y = frame.y[sy * src_w + sx] as i32 - 16;
            let u = frame.u[cy * cw + cx] as i32 - 128;
            let v = frame.v[cy * cw + cx] as i32 - 128;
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

/// Room event loop: remote audio subscription → mixer, active speakers,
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
        match event {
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
                    let sid = publication.sid();
                    let key = mixer_key(&identity, publication.source(), &sid);
                    debug!(%identity, %key, "Subscribed to remote audio track");
                    let stream = NativeAudioStream::new(
                        audio_track.rtc_track(),
                        REMOTE_AUDIO_SAMPLE_RATE as i32,
                        REMOTE_AUDIO_CHANNELS as i32,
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
                    // don't spend bandwidth/decoder time on it here.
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
        assert_eq!(v["local_identity"], "user-1");
        assert_eq!(v["participants"][0]["name"], "Alice");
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
    fn screen_share_publishes_full_layer_plus_low_preview_layer() {
        let vp8 = (VideoCodec::VP8, VideoEncoderBackend::Auto);
        let opts = screen_share_publish_options(6_000_000, 60, false, vp8);
        assert!(opts.simulcast);
        assert!(matches!(
            opts.degradation_preference,
            Some(DegradationPreference::MaintainResolution)
        ));
        assert!(matches!(
            screen_share_publish_options(6_000_000, 60, true, vp8).degradation_preference,
            Some(DegradationPreference::MaintainFramerate)
        ));
        let encodings = livekit::options::compute_video_encodings(1920, 1080, &opts);
        assert_eq!(encodings.len(), 2);
        // Highest layer first: full resolution at the requested bitrate.
        assert_eq!(encodings[0].scale_resolution_down_by, Some(1.0));
        assert_eq!(encodings[0].max_bitrate, Some(6_000_000));
        assert_eq!(encodings[0].max_framerate, Some(60.0));
        // Low layer: 1080 / 360 = 3x downscale, 30 fps (smooth for small viewer tiles).
        assert_eq!(encodings[1].rid, "q");
        assert_eq!(encodings[1].scale_resolution_down_by, Some(3.0));
        assert_eq!(encodings[1].max_framerate, Some(30.0));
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
            choose_screen_share_encoder(&[Auto, Software, Vaapi, Hardware], false),
            (VideoCodec::H264, Vaapi)
        ));
        assert!(matches!(
            choose_screen_share_encoder(&[Auto, Software, Nvenc, Hardware], false),
            (VideoCodec::H264, Nvenc)
        ));
        assert!(matches!(
            choose_screen_share_encoder(&[Auto, Software], false),
            (VideoCodec::VP8, Auto)
        ));
        assert!(matches!(
            choose_screen_share_encoder(&[Auto, Software, Vaapi], true),
            (VideoCodec::VP8, Auto)
        ));
        // Windows: list_available() as reported with the vaon12 DLLs and a D3D12 encoder.
        assert!(matches!(
            choose_screen_share_encoder(&[Auto, Software, PreEncoded, Vaapi, Hardware], false),
            (VideoCodec::H264, Vaapi)
        ));
        // vaon12 missing or without H.264 encode: no specific backend is listed, and the
        // generic `Hardware` entry alone must not select H.264 (it has no encoder behind it
        // on desktop), so the share stays on software VP8.
        assert!(matches!(
            choose_screen_share_encoder(&[Auto, Software, PreEncoded], false),
            (VideoCodec::VP8, Auto)
        ));
        assert!(matches!(
            choose_screen_share_encoder(&[Auto, Software, PreEncoded, Hardware], false),
            (VideoCodec::VP8, Auto)
        ));
        let opts = screen_share_publish_options(4_000_000, 30, true, (VideoCodec::H264, Vaapi));
        assert!(matches!(opts.video_codec, VideoCodec::H264));
        assert_eq!(opts.video_encoder, Vaapi);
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
        };
        let (pw, ph, url) = encode_i420_preview_bmp_data_url(&frame, 320).expect("valid preview");
        assert_eq!((pw, ph), (320, 180));
        assert!(url.starts_with("data:image/bmp;base64,Qk0"));
    }
}
