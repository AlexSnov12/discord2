# Arquitectura del Cliente Nativo de Medios (`native-client`)

## 1. Objetivo

Separar por completo la captura, codificación y transmisión de **audio en tiempo real** y **pantalla compartida por GPU** del proceso de interfaz de usuario (Chromium / WebView), replicando la arquitectura de escritorio de Discord:

- **UI (WebView / Tauri / navegador local)**: renderiza canales, chat, lista de participantes y controles (`mute`, `deafen`, `share screen`). **Nunca toca frames de audio ni de vídeo.**
- **Proceso nativo (`discord2-native-client`)**: ejecuta los pipelines de audio, captura de pantalla y conexión WebRTC/SFU mediante el SDK nativo de LiveKit en Rust.

```text
+-----------------------------------+        JSON-RPC / WebSocket (127.0.0.1:47821)        +------------------------------------------+
|     UI (WebView / Tauri / Web)    |  <------------------------------------------------->  |      native-client (Binario Rust)        |
|                                   |   Comandos: join_room, leave_room, set_mic_muted,     |                                          |
|  - Solicita JWT a POST            |             start_screen_share, stop_screen_share     |  - ipc.rs: servidor WS local + eventos   |
|    /api/media/livekit-token       |   Eventos:  connection_state, participant_speaking,   |  - livekit_client.rs: Room + Tracks      |
|  - Envía { url, token } por IPC   |             capture_error, stats                      |  - audio.rs: hilo RT (cpal)              |
|  - No procesa PCM ni YUV/H.264    |                                                       |  - capture.rs: DXGI/WGC / PipeWire       |
+-----------------------------------+                                                       +------------------------------------------+
                                                                                                               |
                                                                                                               v  WebRTC (SRTP / ICE / Opus / H264)
                                                                                                   Servidor LiveKit (SFU)
```

---

## 2. Pipeline de Audio en Tiempo Real (`src/audio.rs`)

1. **Hilo dedicado de baja latencia**: `cpal` abre el dispositivo de entrada (micrófono) y salida (altavoces/auriculares) sobre el backend nativo del sistema operativo:
   - **Windows**: WASAPI (modo compartido/exclusivo de baja latencia).
   - **Linux**: PipeWire / ALSA (vía `cpal` + `libasound2` / `pipewire-pulse`).
2. **Aislamiento del runtime async**: el callback de audio de `cpal` corre en un hilo de tiempo real gestionado por el SO, sin bloqueos (`Mutex` pesados ni asignaciones en el hot path). Los frames PCM (`i16`, 48 kHz, mono/estéreo en bloques de 10 ms) se envían mediante un canal *lock-free* / acotado (`tokio::sync::mpsc` o ring-buffer) hacia `NativeAudioSource` del SDK de LiveKit.
3. **Procesamiento y publicación**:
   - El estado de silencio (`set_mic_muted`) se controla mediante un `AtomicBool` leído directamente en el callback de captura para anular las muestras (`0`) al instante sin renegociar WebRTC.
   - Los tracks de audio remotos suscritos en la sala se decodifican en `libwebrtc` y alimentan el stream de salida de `cpal`.

---

## 3. Captura de Pantalla y Aceleración GPU (`src/capture.rs`)

La captura de pantalla utiliza `scap` como abstracción multiplataforma sobre las APIs modernas de composición del SO:

- **Windows**: **Windows Graphics Capture (WGC) + DXGI Desktop Duplication**, capturando texturas directamente desde la GPU con sobrecarga mínima de CPU y soporte para ventanas individuales o monitores completos.
- **Linux**: **xdg-desktop-portal + PipeWire**, compatible tanto con **Wayland** como con **X11**, respetando los permisos del escritorio y recibiendo buffers DMA-BUF / frames de vídeo del compositor.
- **Codificación H.264 por hardware**: los frames capturados se entregan a `NativeVideoSource` (`livekit::webrtc`), donde `libwebrtc` utiliza codificadores hardware cuando están disponibles (NVENC / AMF / QuickSync en Windows; VA-API / NVENC en Linux) antes de publicar el `LocalVideoTrack` con fuente `TrackSource::Screenshare`.

---

## 4. Puente de Control UI ↔ Cliente Nativo (`src/ipc.rs`)

La UI se comunica exclusivamente mediante **JSON-RPC 2.0 sobre WebSocket local** (`ws://127.0.0.1:47821` por defecto, configurable con `NATIVE_CLIENT_ADDR`):

1. La UI autentica al usuario contra el backend existente y obtiene `{ token, url, room, identity }` llamando a `POST /api/media/livekit-token`.
2. La UI envía los comandos de control por WebSocket:
   - `join_room` (`{ url, token, room? }`): conecta el cliente nativo a la sala LiveKit y publica la pista de micrófono.
   - `leave_room`: detiene captura de pantalla y audio, y cierra la sesión LiveKit.
   - `set_mic_muted` (`{ muted: bool }`): silencia o reactiva el micrófono de forma atómica.
   - `start_screen_share` (`{ source_id?, fps?, width?, height? }`): inicia la captura nativa y publica el track de pantalla.
   - `stop_screen_share`: detiene la captura y despublica el track de vídeo.
3. El cliente nativo emite notificaciones JSON-RPC hacia la UI (`state_changed`, `track_published`, `error`) para mantener sincronizado el estado visual sin transferir ningún flujo multimedia por el puente IPC.
