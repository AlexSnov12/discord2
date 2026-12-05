# Diseño: Cliente Nativo de Escritorio para Discord 2 (Tauri v2 + Motor Rust)

**Fecha:** 2026-12-04  
**Estado:** Listo para aprobación

---

## 1. Intención y el porqué

Cuando los amigos juegan títulos exigentes en CPU/GPU (como Fortnite) usando Discord 2 dentro de Chromium/navegador, el proceso del navegador compite por recursos, sufre *throttling* en segundo plano y provoca cortes de micrófono o congelamientos en la transmisión de pantalla.

El objetivo es completar la arquitectura ya iniciada en `native-client/` para entregar una **app de escritorio nativa en Windows (`.exe`) y Linux (`.AppImage`)** donde **todo el audio en tiempo real y la captura/codificación de pantalla saliente corren en un proceso Rust aislado fuera de Chromium**, manteniendo intacta la experiencia web actual de Discord 2 (chat, playlist sincronizada, Neko y visualización de streams).

---

## 2. Objetivos, No-Objetivos y Anti-Objetivos

### Objetivos
- **Motor de medios 100 % nativo (`native-client/`):**
  - Captura de micrófono y reproducción de audio remoto en tiempo real mediante `cpal` (WASAPI en Windows, PipeWire/ALSA en Linux), con selección de dispositivos y adaptación segura al formato nativo del dispositivo.
  - Controles nativos de silencio (`mute`), ensordecer (`deafen`) y volumen/silencio individual por participante remoto.
  - Captura de pantalla acelerada por GPU con `scap` (WGC/DXGI en Windows, xdg-desktop-portal + PipeWire en Linux), selección de monitor/ventana (`source_id`), perfiles de calidad (`720p30`, `1080p30`, `1080p60`) y conversión directa/eficiente a I420.
  - Captura de audio del sistema (loopback WASAPI en Windows; monitor PipeWire/Pulse en Linux) publicada como pista `TrackSource::ScreenshareAudio` al compartir pantalla.
- **Integración transparente con `frontend/`:** detección automática del puente IPC local (`ws://127.0.0.1:47821`); si el cliente nativo está activo, el navegador/WebView delega voz y screen-share al motor Rust; si no, mantiene el flujo WebRTC estándar del navegador sin romper nada.
- **Empaquetado Tauri v2 (`.exe` y `.AppImage`):** ventana única de escritorio que inicia y cierra `discord2-native-client` como *sidecar*, con bandeja del sistema, selector/persistencia de URL del servidor y mitigaciones para Linux WebKitGTK (Wayland/DMA-BUF y GStreamer).
- **Verificación y CI:** compilación y pruebas en Rust (`cargo check` / `cargo test`), pruebas en `frontend/` y `backend/`, y workflow de GitHub Actions actualizado para generar los instaladores/binarios finales.

### No-Objetivos
- Reemplazar la interfaz web React por una UI nativa en Rust (`egui`/`iced`).
- Decodificar y retransmitir vídeo remoto por IPC hacia `<canvas>` en el WebView (se usa sesión *viewer* solo-vídeo en LiveKit).
- Publicar cámara web en modo nativo en esta fase (el botón de cámara queda deshabilitado con aviso en modo nativo).
- Cancelación de eco acústico (AEC) o AGC en C++ dentro de Rust en v1 (se asume uso de audífonos; sí se incluye `nnnoiseless` opcional en Rust puro).
- Reproducción persistente en segundo plano de la Playlist al cambiar a la sala de voz (queda anotado como mejora futura de UI, fuera del alcance de esta fase).

### Anti-Objetivos
- Duplicar participantes visibles en la sala o disparar avisos de entrada/salida por la sesión *viewer*.
- Superar el techo de ~10 Mbps de subida del servidor (se respetan los límites de bitrate por perfil y Dynacast).
- Bloquear la app si no existe dispositivo de loopback de audio del sistema (debe degradar con aviso y seguir compartiendo vídeo).

---

## 3. Restricciones y Entorno

- **Servidor existente:** Backend Fastify + WebSocket + SQLite ([`backend/src/routes/media.ts`](file:///home/alex/Documentos/Proyectos/Discord%202/backend/src/routes/media.ts)), proxy HTTPS con Caddy + DuckDNS y LiveKit SFU ([`infra/livekit/livekit.yaml`](file:///home/alex/Documentos/Proyectos/Discord%202/infra/livekit/livekit.yaml)).
- **Plataformas cliente:** Windows 10/11 (`x86_64 .exe`) y Linux (`x86_64 .AppImage`, Wayland y X11).
- **Entorno local actual:** Fedora 45 sin `rustup`/`cargo` instalados todavía (requiere instalar `rustup` si se compila localmente o validar mediante CI de GitHub Actions).

---

## 4. Enfoques Considerados

### Empaquetado de Escritorio
1. **Tauri v2 con sidecar nativo — ELEGIDA:** Empaqueta la app en `.exe` y `.AppImage`, gestiona el ciclo de vida de `discord2-native-client` automáticamente, evita bloqueos de red privada en navegadores externos y ofrece bandeja del sistema. Se mitigan las fricciones de WebKitGTK en Linux mediante variables de entorno en `AppRun` (`WEBKIT_DISABLE_DMABUF_RENDERER=1` como respaldo seguro) y dependencias/paquetes GStreamer en el empaquetado.
2. **Launcher ligero + navegador `--app`:** Menor peso en Linux, pero depende del navegador instalado en cada PC y de permisos de red local desde orígenes HTTPS hacia `127.0.0.1`.

### Conexión LiveKit para Vídeo Remoto
1. **Opción A: Motor nativo principal + sesión *viewer* solo-vídeo en UI — ELEGIDA:** `discord2-native-client` entra a LiveKit con `user-${id}` (audio bidireccional + screen-share saliente). La UI entra solo si/cuando hace falta visualizar pistas de vídeo remotas usando un `viewerToken` (`user-${id}-viewer`, `canPublish: false`, `metadata.isViewer = true`), sin suscribirse a audio y filtrando los `*-viewer` de tarjetas, contadores y sonidos en [`VoiceStage.tsx`](file:///home/alex/Documentos/Proyectos/Discord%202/frontend/src/components/VoiceStage.tsx).
2. **Opción B: Conexión única en Rust + relay de frames por IPC:** Evita la segunda conexión LiveKit pero obliga a decodificar vídeo en Rust y bombear frames sin comprimir hacia `<canvas>` en el WebView, perdiendo `<video>` hardware y Simulcast/Dynacast nativos.

---

## 5. Arquitectura Decidida

```text
+-------------------------------------------------------------------------+
| App Tauri v2 (Windows .exe / Linux .AppImage)                           |
|  - Carga la URL del servidor Discord 2 (guardada en configuración)      |
|  - Gestiona el proceso sidecar `discord2-native-client`                 |
|  - Bandeja del sistema + mitigaciones WebKitGTK en Linux (`AppRun`)     |
|                                                                         |
|  +-------------------------------+     ws://127.0.0.1:47821 (JSON-RPC)  |
|  | WebView UI (React/Vite)       | <----------------------------------> |
|  | - Chat, Playlist, Neko        |                                      |
|  | - VoiceStage (modo nativo):   |     +------------------------------+ |
|  |   * Controles -> IPC          |     | discord2-native-client (Rust)| |
|  |   * Video remoto (<video>)    |     | - cpal IN/OUT + loopback     | |
|  |     vía `viewerToken`         |     | - scap WGC/PipeWire GPU      | |
|  +---------------+---------------+     | - LiveKit Room (`user-${id}`) | |
|                  |                     +--------------+---------------+ |
+------------------|------------------------------------|-----------------+
                   | WSS (solo video remoto)            | WebRTC SRTP/ICE
                   v                                    v
             LiveKit SFU (max_participants: 20 en livekit.yaml)
```

### Componentes clave

1. **Motor Nativo (`native-client/`):**
   - `audio.rs`:
     - Hilo dedicado de captura de micrófono (`cpal` input) y hilo/stream de salida (`cpal` output) negociando el formato real soportado por el dispositivo (frecuencia/canales), aplicando `nnnoiseless` opcional (RNNoise en Rust puro) y remuestreando/adaptando a `48 kHz` mono/estéreo sin asignar buffers innecesarios en el callback RT.
     - Mezclador de audio remoto en tiempo real: cada pista remota `Track::Audio` alimenta un buffer compartido con ganancia individual (`volume`) y `muted` por `participant_identity`, más `deafened` global atómico.
     - Captura de audio del sistema **sin eco de voces de Discord 2** para alimentar `TrackSource::ScreenshareAudio` cuando `include_system_audio` esté activo:
       - **Windows (10 20348+ / 11):** WASAPI Process Loopback (`PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE` excluyendo el proceso del motor nativo que reproduce las voces remotas).
       - **Linux (PipeWire / PulseAudio):** captura del monitor del sistema con exclusión de flujo o sustracción del buffer PCM reciente del mezclador de salida.
     - Enumeración de dispositivos de entrada/salida (`list_devices`) y cambio en caliente.
   - `capture.rs`:
     - Enumeración de monitores/ventanas (`list_capture_sources` con `scap::get_all_targets()`).
     - Resolución de `source_id` al `Target` correspondiente y captura BGRA con conversión directa BGRA→I420 (y escalado al perfil `720p30` / `1080p30` / `1080p60`) en un hilo dedicado de procesamiento de vídeo, evitando el paso intermedio BGRA→RGBA y reduciendo carga de CPU.
   - `livekit_client.rs`:
     - Suscripción a `RoomEvent::TrackSubscribed` / `TrackUnsubscribed` para pistas de audio remotas, conectándolas al mezclador de salida de `audio.rs`.
     - Emisión de `ActiveSpeakersChanged` hacia la UI.
     - Publicación de `LocalVideoTrack` con `NativeVideoSource` ajustado a la resolución del perfil y `VideoEncoding` acorde (`1.5 / 2.5 / 3.8 Mbps`, `30 / 60 fps`), más pista opcional de audio del sistema.
   - `ipc.rs`:
     - Ampliación de métodos JSON-RPC 2.0: `get_status`, `list_devices`, `set_audio_settings`, `set_deafened`, `set_participant_volume`, `set_participant_muted`, `list_capture_sources`, además de los ya existentes (`join_room`, `leave_room`, `set_mic_muted`, `start_screen_share`, `stop_screen_share`).

2. **Backend e Infraestructura (`backend/`, `infra/`):**
   - [`backend/src/routes/media.ts`](file:///home/alex/Documentos/Proyectos/Discord%202/backend/src/routes/media.ts): `POST /api/media/livekit-token` aceptará `includeViewer?: boolean` (o `mode`) para devolver opcionalmente `viewerToken` con `identity: "user-${user.id}-viewer"`, `canPublish: false`, `canSubscribe: true` y `metadata: { userId, role, isViewer: true }`.
   - [`infra/livekit/livekit.yaml`](file:///home/alex/Documentos/Proyectos/Discord%202/infra/livekit/livekit.yaml): subir `max_participants` de `10` a `20` para soportar hasta 8–10 usuarios nativos simultáneos con su sesión *viewer*.

3. **Frontend (`frontend/`):**
   - Nuevo cliente IPC [`nativeBridge.ts`](file:///home/alex/Documentos/Proyectos/Discord%202/frontend/src/utils/nativeBridge.ts) que detecta `ws://127.0.0.1:47821` (para navegadores externos) y usa respaldo por IPC nativo de Tauri si WebKitGTK en Linux restringe `ws://` desde un origen HTTPS.
   - [`VoiceStage.tsx`](file:///home/alex/Documentos/Proyectos/Discord%202/frontend/src/components/VoiceStage.tsx):
     - En modo nativo: resuelve la URL de LiveKit (`resolveLiveKitServerUrl`), envía `join_room` al motor Rust, conecta el `Room` del WebView con `viewerToken` (deshabilitando publicación, cámara web y audio remoto en el navegador) y filtra participantes con `isViewer === true`.
     - En modo navegador puro (sin cliente nativo): comportamiento idéntico al actual.
   - [`ProfileSettingsModal.tsx`](file:///home/alex/Documentos/Proyectos/Discord%202/frontend/src/components/ProfileSettingsModal.tsx): en modo nativo, lista los dispositivos nativos devueltos por `list_devices`, mantiene `RNNoise` (`nnnoiseless`) y `Modo música estéreo`, y oculta los filtros exclusivos de WebRTC del navegador (`echoCancellation`, `noiseSuppression`, `autoGainControl`).

4. **App Tauri v2 (`desktop/`):**
   - Proyecto Tauri v2 (`src-tauri/`) configurado con `externalBin` para lanzar `discord2-native-client` al iniciar y detenerlo al cerrar.
   - Pequeña vista local inicial para introducir/guardar la URL del servidor Discord 2 (p. ej. `https://...duckdns.org:...`) y redirigir el WebView hacia ella.
   - Workflow `.github/workflows/build-native-client.yml` actualizado para compilar el sidecar + app Tauri en Windows (`.exe` / NSIS) y Linux (`.AppImage` con `AppRun` ajustado para WebKitGTK/Wayland y GStreamer).

---

## 6. Decisiones que quedan para el implementador

- Estructura exacta de módulos internos dentro de `native-client/src/` (p. ej. separación de `mixer.rs` o `resampler.rs` si mejora la claridad).
- Crate o algoritmo concreto de remuestreo de audio (interpolación lineal/sinc ligera o `rubato`) y de escalado de imagen (nearest/bilinear rápido) según compatibilidad de compilación en Windows y Linux.
- Detalles visuales de la pantalla de configuración de URL del servidor y menú de bandeja en Tauri v2.
- Instalación temporal o permanente de `rustup` en el entorno de desarrollo para ejecutar `cargo check` / `cargo test` localmente, además de validar en GitHub Actions.
