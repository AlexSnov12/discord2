# Cliente Nativo de Escritorio (Tauri v2 + Motor Rust) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Completar el motor nativo de audio/pantalla en `native-client/`, conectarlo de forma transparente desde `frontend/` vía `ws://127.0.0.1:47821` (con respaldo IPC de Tauri), resolver la sesión *viewer* en `backend/` y empaquetar la app final en Tauri v2 para Windows (`.exe`) y Linux (`.AppImage`).

**Architecture:** `discord2-native-client` corre como proceso *sidecar* gestionado por Tauri v2, conectándose a LiveKit con el token principal (`user-${id}`) para capturar micrófono (con `nnnoiseless` opcional), reproducir y mezclar audio remoto por `cpal`, capturar audio del sistema sin eco de voces de Discord 2 y capturar pantalla por GPU (`scap` + conversión directa BGRA→I420). La UI React en WebView detecta el puente IPC local y usa un `viewerToken` (`user-${id}-viewer`, `canPublish: false`, `metadata.isViewer: true`) solo para renderizar pistas de vídeo remotas en `<video>`, filtrando los `*-viewer` de tarjetas y sonidos.

**Tech Stack:** Rust (`cpal 0.15`, `nnnoiseless`, `scap 0.0.8`, `livekit 0.7`, `tokio-tungstenite 0.24`, `windows` WASAPI process loopback en Windows), Tauri v2 (`tauri 2`, `externalBin` sidecar, tray), React 18 + TypeScript + Vite + Vitest, Fastify + `livekit-server-sdk`.

**Spec:** `docs/superpowers/specs/2026-12-04-native-desktop-client-design.md`

## Global Constraints

- Todo audio en tiempo real (micrófono, reproducción remota, audio del sistema) y la captura/envío de pantalla saliente corren fuera de Chromium en `discord2-native-client`.
- El callback RT de `cpal` no debe bloquear en `tokio` ni usar locks pesados.
- `ws://127.0.0.1:47821` debe seguir funcionando para navegadores externos; en Tauri Linux se añade respaldo por IPC nativo si WebKitGTK restringe `ws://` desde HTTPS.
- `TrackSource::ScreenshareAudio` no debe retransmitir las voces remotas de Discord 2 (sin doble eco).
- En modo nativo, la cámara web queda deshabilitada en `VoiceStage.tsx`, y los participantes con `isViewer === true` no aparecen en tarjetas ni disparan `peerJoin`/`peerLeave`.
- Si no hay dispositivo de loopback disponible, el screen-share debe degradar con aviso y seguir compartiendo vídeo.
- Mantener compatibilidad 100 % con navegador puro cuando el cliente nativo no esté activo.

## Review Focus

- **Dispositivos `cpal` con sample rate/canales distintos de 48 kHz mono:** Windows WASAPI y Linux PipeWire suelen exigir su *mix format* nativo (p. ej. 44.1 kHz o 48 kHz estéreo); el pipeline debe negociar y remuestrear/adaptar sin fallar al abrir el stream.
- **Sustracción de eco en audio del sistema (Linux) o ausencia de loopback:** Si no existe dispositivo loopback/monitor o el buffer del mezclador está vacío, `system_audio` debe emitir silencio o aviso limpio sin pánico ni bloqueo del vídeo.
- **Pérdida o desconexión abrupta del sidecar / WebSocket IPC:** Si el cliente nativo se cierra o falla al conectar a LiveKit, la UI debe recibir `error` / `disconnected` y no quedar bloqueada con estado "Conectando..." infinito.
- **URL de LiveKit relativa (`/livekit`) enviada al motor Rust:** `backend/src/routes/media.ts` puede devolver `url: null` o ruta relativa; el frontend debe pasar siempre `resolveLiveKitServerUrl(url)` (`wss://...` absoluto) en `join_room`.
- **Participantes `*-viewer` en `VoiceStage.tsx`:** Ni en tarjetas de participantes, ni en `ActiveSpeakersChanged`, ni en `ParticipantConnected`/`ParticipantDisconnected` debe contarse o sonar un participante cuyo `metadata` tenga `isViewer: true` (o `identity.endsWith('-viewer')`).

---

### Task 1: Backend `viewerToken` y `max_participants` en LiveKit

**Files:**
- Modify: `backend/src/routes/media.ts:32-62`
- Modify: `infra/livekit/livekit.yaml:12-16`
- Test: `backend/tests/channels.test.ts`

**Interfaces:**
- Produces: `POST /api/media/livekit-token` acepta `{ channelId: number, includeViewer?: boolean }` y devuelve `{ token: string, viewerToken?: string, url: string | null, room: string, identity: string }`.

- [ ] **Step 1: Write the failing test in `backend/tests/channels.test.ts`**

```ts
  it('POST /api/media/livekit-token issues viewerToken when includeViewer is true', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/media/livekit-token',
      headers: { cookie: memberCookie },
      payload: { channelId: voiceChannelId(), includeViewer: true },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { token: string; viewerToken?: string; identity: string };
    expect(body.viewerToken).toBeTruthy();

    const verifier = new TokenVerifier(config.livekitApiKey, config.livekitApiSecret);
    const claims = await verifier.verify(body.viewerToken!);
    expect(claims.sub).toBe(`${body.identity}-viewer`);
    expect(claims.video?.canPublish).toBe(false);
    expect(claims.video?.canSubscribe).toBe(true);
    expect(JSON.parse(claims.metadata ?? '{}')).toMatchObject({ isViewer: true });
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix backend test -- tests/channels.test.ts`
Expected: FAIL (`body.viewerToken` is undefined).

- [ ] **Step 3: Implement `includeViewer` in `backend/src/routes/media.ts` and bump `max_participants` in `infra/livekit/livekit.yaml`**

En `backend/src/routes/media.ts`, ampliar el schema del body con `includeViewer: { type: 'boolean' }` y si `request.body.includeViewer` es `true`, firmar un segundo `AccessToken` con `identity: "${identity}-viewer"`, `metadata: JSON.stringify({ userId: user.id, role: user.role, isViewer: true })` y `addGrant({ roomJoin: true, room, canPublish: false, canSubscribe: true, canPublishData: false })`, devolviendo `viewerToken`. En `infra/livekit/livekit.yaml`, cambiar `max_participants: 10` a `max_participants: 20`.

- [ ] **Step 4: Run backend tests to verify they pass**

Run: `npm --prefix backend test`
Expected: PASS (all tests in `backend/tests/`).

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/media.ts backend/tests/channels.test.ts infra/livekit/livekit.yaml
git commit -m "feat(media): support viewerToken for native desktop client and raise LiveKit max_participants"
```

---

### Task 2: Mezclador de Audio, Remuestreador y `cpal` IN/OUT + `nnnoiseless` (`native-client/`)

**Files:**
- Modify: `native-client/Cargo.toml`
- Create: `native-client/src/mixer.rs`
- Modify: `native-client/src/audio.rs`
- Test: `native-client/src/mixer.rs` (unit tests), `native-client/src/audio.rs` (unit tests)

**Interfaces:**
- Produces in `mixer.rs`:
  - `pub struct AudioMixer` (`new(sample_rate: u32, channels: u16) -> Arc<Self>`)
  - `push_remote_samples(&self, participant_id: &str, samples: &[i16], sample_rate: u32, channels: u16)`
  - `remove_participant(&self, participant_id: &str)`
  - `set_deafened(&self, deafened: bool)` / `is_deafened(&self) -> bool`
  - `set_participant_volume(&self, participant_id: &str, volume: f32)`
  - `set_participant_muted(&self, participant_id: &str, muted: bool)`
  - `mix_into(&self, out: &mut [i16], out_sample_rate: u32, out_channels: u16)`
  - `recent_output_snapshot(&self, len: usize) -> Vec<i16>` (para sustracción de eco en Linux)
  - `pub fn resample_linear_i16(input: &[i16], in_rate: u32, in_ch: u16, out_rate: u32, out_ch: u16) -> Vec<i16>`
- Produces in `audio.rs`:
  - `pub struct AudioDeviceInfo { pub id: String, pub name: String, pub is_default: bool }`
  - `pub struct AudioDevices { pub inputs: Vec<AudioDeviceInfo>, pub outputs: Vec<AudioDeviceInfo> }`
  - `pub fn list_audio_devices() -> Result<AudioDevices>`
  - `pub struct RuntimeAudioSettings { pub input_device_id: Option<String>, pub output_device_id: Option<String>, pub rnnoise_enabled: bool, pub stereo_music_mode: bool }`
  - `AudioPipeline::start(config: AudioConfig, settings: RuntimeAudioSettings, pcm_tx: mpsc::Sender<Vec<i16>>, mixer: Arc<AudioMixer>) -> Result<Self>`
  - `AudioPipeline::set_rnnoise_enabled(&self, enabled: bool)`

- [ ] **Step 1: Add `nnnoiseless` (and `parking_lot` / `ringbuf` if desired) to `native-client/Cargo.toml` and write failing unit tests in `mixer.rs`**

Tests a incluir en `native-client/src/mixer.rs`:
1. `mix_respects_participant_volume_and_mute`: dos participantes empujan muestras; uno silenciado o con `volume = 0.5` produce la suma esperada con *clamping* `i16`.
2. `deafen_zeros_output_and_keeps_recent_snapshot_clean`: con `set_deafened(true)`, `mix_into` escribe `0`s.
3. `resample_linear_converts_44100_stereo_to_48000_mono`: verifica longitud aproximada `(n * 48000 / 44100) / 2` y preservación de señal.

- [ ] **Step 2: Run `cargo test` to verify compilation/tests fail before implementation**

Run: `cargo test --manifest-path native-client/Cargo.toml mixer`
Expected: FAIL (module `mixer` not implemented yet).

- [ ] **Step 3: Implement `mixer.rs` and update `audio.rs` for input+output streams, device selection, format resampling, and optional `nnnoiseless` (480-sample 10 ms frames)**

En `audio.rs`: abrir tanto `input_device` (seleccionado por nombre/id o default) como `output_device`, negociando `supported_input_configs` / `supported_output_configs` (prefiriendo 48 kHz si existe, y si no usando el default del dispositivo + `resample_linear_i16` hacia/desde 48 kHz). Aplicar `nnnoiseless::DenoiseState` sobre bloques de 480 muestras (`10 ms @ 48 kHz`) cuando `rnnoise_enabled` sea `true`. Alimentar el stream de salida desde `mixer.mix_into(...)`.

- [ ] **Step 4: Run `cargo test` for `mixer` and `audio`**

Run: `cargo test --manifest-path native-client/Cargo.toml`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add native-client/Cargo.toml native-client/src/mixer.rs native-client/src/audio.rs
git commit -m "feat(native-client): add real-time audio mixer, resampler, output playback and nnnoiseless"
```

---

### Task 3: Captura de Audio del Sistema sin Eco de Discord 2 (`native-client/src/system_audio.rs`)

**Files:**
- Modify: `native-client/Cargo.toml` (target-specific `[target.'cfg(target_os = "windows")'.dependencies]` for `windows` crate with `Win32_Media_Audio`, `Win32_System_Com`, `Win32_System_Threading`)
- Create: `native-client/src/system_audio.rs`
- Test: `native-client/src/system_audio.rs` (unit tests for echo subtraction)

**Interfaces:**
- Consumes: `AudioMixer::recent_output_snapshot`
- Produces:
  - `pub struct SystemAudioCapture`
  - `SystemAudioCapture::start(mixer: Arc<AudioMixer>, pcm_tx: mpsc::Sender<Vec<i16>>) -> Result<Self>` (emite frames `48 kHz`, `2 canales`, `10 ms` = 960 muestras `i16`)
  - `pub fn subtract_echo_frame(captured: &mut [i16], playback_ref: &[i16])`
  - `SystemAudioCapture::stop(self)`

- [ ] **Step 1: Write failing unit test in `native-client/src/system_audio.rs`**

```rust
#[test]
fn subtract_echo_removes_matching_discord_playback_preserving_game_audio() {
    let game = vec![1000i16, -1000, 500, -500];
    let voice = vec![400i16, 200, -300, 100];
    let mut captured: Vec<i16> = game.iter().zip(&voice).map(|(g, v)| g + v).collect();
    subtract_echo_frame(&mut captured, &voice);
    assert_eq!(captured, game);
}
```

- [ ] **Step 2: Run test to verify failure**

Run: `cargo test --manifest-path native-client/Cargo.toml system_audio`
Expected: FAIL.

- [ ] **Step 3: Implement `system_audio.rs` (Windows WASAPI Process Loopback excluding current process tree + Linux monitor capture with mixer subtraction)**

En Windows (`#[cfg(target_os = "windows")]`), implementar `ActivateAudioInterfaceAsync` con `VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK` y `PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE` usando `GetCurrentProcessId()`, con fallback a loopback estándar + `subtract_echo_frame` si el sistema es anterior a Windows 10 20348. En Linux (`#[cfg(target_os = "linux")]`), abrir dispositivo monitor (`cpal` input buscando dispositivo con `"monitor"` en el nombre sobre PipeWire/Pulse) y restar el buffer reciente de `mixer.recent_output_snapshot` con `subtract_echo_frame` (correlación de retardo breve para alinear fase si hace falta).

- [ ] **Step 4: Run `cargo test` and `cargo check`**

Run: `cargo test --manifest-path native-client/Cargo.toml`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add native-client/Cargo.toml native-client/src/system_audio.rs
git commit -m "feat(native-client): add echo-free system audio capture for screen share"
```

---

### Task 4: Captura GPU (`capture.rs`) con Selector de Fuentes, Perfiles y Conversión Directa BGRA→I420

**Files:**
- Modify: `native-client/src/capture.rs`
- Test: `native-client/src/capture.rs` (unit tests)

**Interfaces:**
- Produces:
  - `pub struct CaptureSourceInfo { pub id: String, pub title: String, pub kind: String }`
  - `pub fn list_capture_sources() -> Result<Vec<CaptureSourceInfo>>`
  - `CaptureConfig { pub fps: u32, pub width: u32, pub height: u32, pub bitrate_bps: u64, pub source_id: Option<String>, pub show_cursor: bool }`
  - `pub struct CapturedI420Frame { pub width: u32, pub height: u32, pub y: Vec<u8>, pub u: Vec<u8>, pub v: Vec<u8>, pub timestamp_us: u64 }`
  - `pub fn bgra_to_i420_scaled(bgra: &[u8], src_w: u32, src_h: u32, dst_w: u32, dst_h: u32) -> (Vec<u8>, Vec<u8>, Vec<u8>)`

- [ ] **Step 1: Write failing unit tests in `native-client/src/capture.rs`**

Tests:
1. `bgra_to_i420_scaled_produces_exact_plane_sizes_even_when_downscaling`: convierte un frame `4x4` BGRA a `2x2` I420 y verifica `y.len() == 4`, `u.len() == 1`, `v.len() == 1`.
2. `fit_target_dimensions_preserves_aspect_ratio_and_even_alignment`: asegura dimensiones pares (requerido por I420/H.264) dentro del bounding box `1280x720` o `1920x1080`.

- [ ] **Step 2: Run test to verify failure**

Run: `cargo test --manifest-path native-client/Cargo.toml capture`
Expected: FAIL.

- [ ] **Step 3: Implement `list_capture_sources`, `source_id` -> `scap::Target` lookup, and `bgra_to_i420_scaled` in `capture.rs`**

Eliminar `bgra_to_rgba` y emitir `CapturedI420Frame` directamente desde el hilo de captura (o worker de conversión), respetando `source_id` si se indica.

- [ ] **Step 4: Run `cargo test` to verify pass**

Run: `cargo test --manifest-path native-client/Cargo.toml capture`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add native-client/src/capture.rs
git commit -m "feat(native-client): add capture source listing, scaling and direct BGRA to I420 conversion"
```

---

### Task 5: Integración LiveKit Completa y Puente IPC Ampliado (`livekit_client.rs`, `ipc.rs`, `main.rs`)

**Files:**
- Modify: `native-client/src/livekit_client.rs`
- Modify: `native-client/src/ipc.rs`
- Modify: `native-client/src/main.rs`
- Test: `native-client/src/ipc.rs` (unit tests)

**Interfaces:**
- Consumes: `AudioPipeline`, `AudioMixer`, `SystemAudioCapture`, `ScreenCaptureSession`, `list_audio_devices`, `list_capture_sources`.
- Produces (JSON-RPC methods on `127.0.0.1:47821`):
  - `get_status` -> `{ connected, room, mic_muted, deafened, screen_sharing }`
  - `list_devices` -> `{ inputs, outputs }`
  - `list_capture_sources` -> `{ sources }`
  - `set_audio_settings` (`{ input_device_id?, output_device_id?, rnnoise_enabled?, stereo_music_mode? }`)
  - `set_deafened` (`{ deafened: bool }`)
  - `set_participant_volume` (`{ identity: string, volume: number }`)
  - `set_participant_muted` (`{ identity: string, muted: bool }`)
  - `start_screen_share` (`{ fps?, width?, height?, bitrate_bps?, source_id?, show_cursor?, include_system_audio? }`)
  - Events: `ConnectionStateChanged`, `MicMutedChanged`, `DeafenedChanged`, `ScreenShareStateChanged`, `ActiveSpeakersChanged { speaker_ids: Vec<String> }`, `Error { message }`.

- [ ] **Step 1: Write failing unit tests in `native-client/src/ipc.rs`**

Tests de deserialización/serialización JSON-RPC para `set_deafened`, `set_participant_volume`, `start_screen_share` (con `include_system_audio`, `width`, `height`, `bitrate_bps`) y `MediaEvent::ActiveSpeakersChanged`.

- [ ] **Step 2: Run test to verify failure**

Run: `cargo test --manifest-path native-client/Cargo.toml ipc`
Expected: FAIL.

- [ ] **Step 3: Implement remote audio subscription (`NativeAudioStream` -> `AudioMixer`), `ScreenshareAudio` publication, `ActiveSpeakersChanged`, `VideoEncoding` bitrate/fps in `livekit_client.rs` and new RPC handlers in `ipc.rs`**

En `livekit_client.rs`:
- Al recibir `RoomEvent::TrackSubscribed { track: RemoteTrack::Audio(audio_track), publication: _, participant }`, crear `NativeAudioStream::new(audio_track.rtc_track(), 48_000, 2)` y bombear sus frames a `mixer.push_remote_samples(&participant.identity().to_string(), ...)`.
- Al recibir `RoomEvent::ActiveSpeakersChanged { speakers }`, emitir `MediaEvent::ActiveSpeakersChanged`.
- En `start_screen_share`: configurar `TrackPublishOptions` con `video_encoding: Some(VideoEncoding { max_bitrate: config.bitrate_bps, max_framerate: config.fps as f64 })` y si `include_system_audio` es `true`, iniciar `SystemAudioCapture` y publicar `TrackSource::ScreenshareAudio` (si falla, emitir `MediaEvent::Error` de aviso no fatal y continuar con el vídeo).

- [ ] **Step 4: Run `cargo test` to verify all Rust unit tests pass**

Run: `cargo test --manifest-path native-client/Cargo.toml`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add native-client/src/livekit_client.rs native-client/src/ipc.rs native-client/src/main.rs
git commit -m "feat(native-client): wire remote audio playback, system audio track and full JSON-RPC IPC"
```

---

### Task 6: Puente Transparente en `frontend/` (`nativeBridge.ts`, `VoiceStage.tsx`, `ProfileSettingsModal.tsx`)

**Files:**
- Create: `frontend/src/utils/nativeBridge.ts`
- Modify: `frontend/src/types/discord.ts:52-55`
- Modify: `frontend/src/api/client.ts:202-217`
- Modify: `frontend/src/components/VoiceStage.tsx`
- Modify: `frontend/src/components/ProfileSettingsModal.tsx`
- Test: `frontend/tests/voiceAndStore.test.tsx`, `frontend/tests/nativeBridge.test.ts`

**Interfaces:**
- Consumes: `POST /api/media/livekit-token` (`includeViewer?: boolean`), `ws://127.0.0.1:47821` (y `__TAURI_INTERNALS__` fallback).
- Produces: `NativeBridgeClient` en `frontend/src/utils/nativeBridge.ts` con `connect(): Promise<boolean>`, `isConnected()`, `joinRoom(url, token)`, `leaveRoom()`, `setMicMuted(muted)`, `setDeafened(deafened)`, `setParticipantVolume(identity, volume)`, `setParticipantMuted(identity, muted)`, `startScreenShare(opts)`, `stopScreenShare()`, `listDevices()`, `listCaptureSources()`, `setAudioSettings(settings)`, `onEvent(cb)`.

- [ ] **Step 1: Write failing tests in `frontend/tests/nativeBridge.test.ts` and `frontend/tests/voiceAndStore.test.tsx`**

Tests:
1. `nativeBridge.test.ts`: verifica resolución JSON-RPC de `joinRoom`/`setMicMuted` sobre WebSocket mockeado y fallback limpio (`false`) si el puerto `47821` no responde en timeout corto.
2. `voiceAndStore.test.tsx`: cuando `nativeBridge` está disponible:
   - `api.getLiveKitToken` se llama con `(channelId, true)` y envía `join_room` al bridge con URL resuelta (`resolveLiveKitServerUrl`).
   - `Room.connect` del navegador usa `viewerToken` y **no** llama `setMicrophoneEnabled`.
   - Participantes remotos con `metadata: '{"isViewer":true}'` (o `identity` terminado en `-viewer`) se filtran de las tarjetas de participantes y de `peerJoin`.
   - El botón de cámara web queda `disabled` en modo nativo.
   - El botón de silenciar/ensordecer/compartir pantalla llama a `nativeBridge` en lugar de `room.localParticipant`.

- [ ] **Step 2: Run frontend tests to verify they fail**

Run: `npm --prefix frontend test`
Expected: FAIL.

- [ ] **Step 3: Implement `nativeBridge.ts`, update `api/client.ts`, `types/discord.ts`, `VoiceStage.tsx`, and `ProfileSettingsModal.tsx`**

En `VoiceStage.tsx`: mantener intacto el flujo navegador si `nativeBridge.connect()` devuelve `false`. Si devuelve `true`, activar `nativeMode = true`, ocultar/filtrar `isViewer`, deshabilitar botón de cámara con `title="Cámara web deshabilitada en modo nativo"` y delegar audio/screen-share al puente nativo.

- [ ] **Step 4: Run frontend tests and build**

Run: `npm --prefix frontend test && npm --prefix frontend run build`
Expected: PASS and clean `tsc --noEmit && vite build`.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/utils/nativeBridge.ts frontend/src/types/discord.ts frontend/src/api/client.ts frontend/src/components/VoiceStage.tsx frontend/src/components/ProfileSettingsModal.tsx frontend/tests/nativeBridge.test.ts frontend/tests/voiceAndStore.test.tsx
git commit -m "feat(frontend): integrate transparent native IPC bridge and viewer-only video mode"
```

---

### Task 7: Empaquetado Tauri v2 (`desktop/`), Mitigaciones Linux y Workflow CI (`.github/workflows/build-native-client.yml`)

**Files:**
- Create: `desktop/package.json`
- Create: `desktop/ui/index.html` (pantalla de conexión/URL del servidor guardada en `localStorage` + redirección al servidor HTTPS)
- Create: `desktop/src-tauri/Cargo.toml`
- Create: `desktop/src-tauri/tauri.conf.json`
- Create: `desktop/src-tauri/capabilities/default.json`
- Create: `desktop/src-tauri/src/main.rs` & `desktop/src-tauri/src/lib.rs` (sidecar `discord2-native-client`, tray icon, comando `native_ipc_request` como respaldo para WebKitGTK)
- Create: `desktop/linux/AppRun` (wrapper con `WEBKIT_DISABLE_DMABUF_RENDERER=1` en Wayland si no está definido)
- Modify: `.github/workflows/build-native-client.yml`

**Interfaces:**
- Consumes: binario compilado de `native-client` copiado como `desktop/src-tauri/binaries/discord2-native-client-<target-triple>[.exe]`.
- Produces: instalador Windows (`.exe` NSIS) y Linux (`.AppImage`) en GitHub Actions.

- [ ] **Step 1: Scaffold `desktop/ui/index.html` and `desktop/src-tauri/` (Tauri v2 config with `externalBin: ["binaries/discord2-native-client"]`, `tauri-plugin-shell`, tray icon, and remote-origin capability)**

- [ ] **Step 2: Implement `desktop/src-tauri/src/lib.rs` (spawn sidecar on setup, kill on exit, system tray Show/Hide/Quit, `native_ipc_request` Tauri command forwarding JSON-RPC to `ws://127.0.0.1:47821`)**

- [ ] **Step 3: Update `.github/workflows/build-native-client.yml`**

Configurar dos jobs (`build-windows` en `windows-latest` y `build-linux` en `ubuntu-22.04` con dependencias de Tauri v2 + GStreamer `libgstreamer1.0-dev`, `gstreamer1.0-plugins-good`, `gstreamer1.0-plugins-bad`, `gstreamer1.0-libav`, `libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`), ejecutar `cargo test --manifest-path native-client/Cargo.toml`, compilar `native-client`, copiar el sidecar con su *target triple* a `desktop/src-tauri/binaries/`, compilar con `tauri-apps/tauri-action@v0` (o `cargo tauri build`) e inyectar el `AppRun` con mitigación Wayland/DMA-BUF en el `.AppImage` si aplica, subiendo `.exe` y `.AppImage` como artefactos.

- [ ] **Step 4: Verify local toolchain & builds**

Instalar `rustup` si el usuario autoriza o verificar con `cargo check`/`cargo test` en `native-client/` y `desktop/src-tauri/`, además de `npm --prefix backend test` y `npm --prefix frontend test`.

- [ ] **Step 5: Commit**

```bash
git add desktop/ .github/workflows/build-native-client.yml
git commit -m "feat(desktop): add Tauri v2 desktop wrapper, Linux WebKitGTK mitigations and CI build"
```

---

## Self-Review Summary
- Cobertura completa del spec (`native-client/`, `backend/`, `infra/livekit/livekit.yaml`, `frontend/`, `desktop/`, `.github/workflows/build-native-client.yml`).
- Consistencia de nombres entre tareas (`viewerToken`, `isViewer`, `NativeBridgeClient`, `AudioMixer`, `SystemAudioCapture`, `CaptureSourceInfo`).
- Todos los riesgos de `Review Focus` tienen pruebas o mitigaciones explícitas en sus tareas correspondientes.
