# Auditoría de la cadena de transmisión de vídeo y audio (2026-12-09, sobre 2.6.5)

Revisión de extremo a extremo: emisor nativo y web, SFU y túnel, receptor (WebView y motor nativo) y audio.
Se hizo leyendo el código (`native-client/`, `native-client/vendor/{webrtc-sys,livekit}`, `frontend/`,
`desktop/`, `infra/`) y contrastando con el log real del PC Linux del usuario
(`~/.config/discord2-desktop/logs/native-client.log`, 2398 líneas, 6 comparticiones del 2026-12-09,
VAAPI en radeonsi, 2560x1440 → 1920x1080 a 60 fps, 8 Mbps, publicación por el atajo local: `rtt_ms=0`).

No se ha cambiado código. Cada hallazgo indica **Comprobado** (visto en el código o en el log) o
**Sospechado** (razonado y pendiente de medir).

## Resumen

Lo más importante que se nos escapa:

1. **Pantalla desde el navegador (web): la calidad elegida no llega nunca al codificador.**
   - La sala se crea con el perfil por defecto (720p30): 2,5 Mbps, 30 fps y una sola capa, aunque
     se elija 1080p60.
   - Encaja con la sesión «cámara lenta» de Opera: H.264 a 2,5 Mbps y una capa.
   - Ver W1.
2. **NVENC nunca aplica los cambios de bitrate.** Se queda para siempre con el bitrate inicial, el
   mismo fallo que ya se corrigió en VAAPI. Afecta a Linux con NVIDIA y a Windows con NVIDIA cuando
   vaon12 no está disponible. Además, NVENC no tiene respaldo por software (E1).
3. **El micrófono del motor nativo no tiene cancelación de eco.**
   - Solo pasa por RNNoise y AGC. Quien hable por altavoces (la Steam Deck sin cascos, un portátil)
     devuelve al resto sus propias voces.
   - Ver A1.
4. **Si se desconecta un dispositivo de audio (cascos Bluetooth, USB), el motor no se recupera.** El
   error de cpal solo se registra y el usuario deja de oír o de ser oído hasta que sale y vuelve a
   entrar (A2).
5. **La cola de 100 ms de `NativeAudioSource`, junto con una captura del micro en bloques de 42,7 ms:**
   - mete huecos de silencio de 10 ms en la voz enviada;
   - acumula latencia que solo sube;
   - el log ya muestra descartes «channel full» en el micro y en el audio del sistema.
   - Ver A3.
6. **Los IDR periódicos de VAAPI (cada 5 s) salen etiquetados como fotogramas delta.**
   - Las estadísticas dicen `keyframes=0` aunque haya un IDR cada ~300 fotogramas.
   - El *frame dropper* de WebRTC trata el IDR como un delta enorme.
   - La calidad «late» cada 5 s.
   - Ver E2.
7. **Solo hay dos capas de simulcast (1080p a 8 Mbps y 360p a 500 kbps)** y el túnel da unos
   12 Mbps de subida en total:
   - con dos espectadores a capa completa ya no cabe;
   - quien no puede con 8 Mbps cae directamente a 360p, sin término medio.
   - Ver R1.
8. **Sincronización labial:**
   - el motor nativo publica la pantalla y su audio sin `stream` común, así que el navegador del
     espectador no los sincroniza;
   - en la app de escritorio el audio remoto va por el mezclador nativo y el vídeo por Chromium:
     dos relojes sin relación.
   - Ver S1.

Prioridad de arreglo propuesta: W1 → E1 → A1/A2 → A3 → E2 → R1 → S1. El resto es medio o bajo.

---

## Hallazgos priorizados

Formato: **ID · severidad · plataforma · estado**. Las rutas son relativas a la raíz del repo.

### Alta

#### W1 · alta · ambos (emisor en navegador) · Comprobado
**La compartición de pantalla web ignora el perfil elegido: siempre 2,5 Mbps, 30 fps y una capa.**
- **Dónde:**
  - `frontend/src/components/VoiceStage.tsx:842`: `new Room(createVoiceRoomOptions(audioSettingsRef.current))`
    se llama sin `screenQuality`, así que `screenShareEncoding` sale del perfil por defecto `'720p30'`
    (`frontend/src/utils/voiceConfig.ts:56-99`).
  - `VoiceStage.tsx:1453-1457`: `setScreenShareEnabled(true, captura, buildScreenShareAudioPublishOptions())`;
    las opciones de publicación solo traen campos de audio (`voiceConfig.ts:158-165`).
  - Resultado: la captura pide 1080p60, pero el codificador se limita a `maxBitrate 2_500_000` y
    `maxFramerate 30`.
- **Más:**
  - `screenShareSimulcastLayers: []` (`voiceConfig.ts:98`) deja una sola capa.
  - `degradationPreference: 'maintain-framerate'` (`:88`) se aplica también al contenido de texto
    (`contentHint 'detail'`), que bajo presión pierde resolución en vez de fps.
- **Síntoma:**
  - Quien comparte desde Chrome, Opera o Firefox se ve borroso o lento aunque elija 1080p60.
  - Un espectador con poca bajada no tiene capa baja: o lo recibe todo o se congela.
- **Evidencia:**
  - El código.
  - La nota `windows-camara-lenta.md`: «perfil web: H.264, una capa a 2,5 Mbps», con 14 fps de origen.
- **Arreglo:** pasar en el tercer argumento de `setScreenShareEnabled` lo siguiente:
  - `screenShareEncoding: { maxBitrate, maxFramerate }` del perfil activo;
  - `degradationPreference` según el contenido (`maintain-resolution` para `detail` y
    `maintain-framerate` para `motion`);
  - `screenShareSimulcastLayers` con al menos una capa baja (p. ej. `VideoPresets.h360`; ver R1).
  - Añadir un test de `buildScreenShare…PublishOptions` por perfil.

#### E1 · alta · Linux con NVIDIA (Windows con NVIDIA solo si falla vaon12) · Comprobado (código)
**NVENC no reconfigura nunca el bitrate ni los fps.**
- **Dónde:** `native-client/vendor/webrtc-sys/src/nvidia/h264_encoder_impl.cpp`.
  - `:224-232`: CBR con `averageBitRate = codec_.startBitrate` y VBV de 5 fotogramas.
  - `SetRates` (`:418-447`) solo guarda `configuration_.target_bps`.
  - No hay ninguna llamada a `NvEncoder::Reconfigure` en todo el archivo.
  - Con `gopLength`/`idrPeriod` infinitos ni siquiera se «refresca» en un IDR.
  - `WithSoftwareFallback` (`src/video_encoder_factory.cpp:308`) solo envuelve VAAPI: si NVENC falla
    en `InitEncode` (p. ej. límite de sesiones de las GeForce), no hay vídeo.
- **Síntoma:**
  - Calidad fijada a la tasa de arranque (cientos de kbps a ~1 Mbps): imagen muy pixelada todo el
    rato aunque el BWE dé 20 Mbps.
  - O, si el BWE baja, el codificador sigue a su tasa y llena la cola del *pacer*: retraso y pérdidas.
  - La calidad solo cambia cuando algo reinicia el codificador (cambio de resolución).
- **Evidencia:**
  - El código. Es el mismo defecto que el parche 2 de `DISCORD2_PATCHES.md` corrigió en VAAPI.
  - Sin log de NVENC disponible: el PC del usuario usa VAAPI.
- **Arreglo:**
  - En `SetRates`, si cambian `target_bps` o los fps, rellenar `NV_ENC_RECONFIGURE_PARAMS`
    (`averageBitRate`, `maxBitRate`, `vbvBufferSize`, `frameRateNum`) y llamar a `encoder_->Reconfigure`.
  - Envolver también NVENC en `WithSoftwareFallback`.
  - Mientras tanto: en Linux con NVIDIA, preferir VP8 por software o vaon12; en Windows ya gana
    vaon12 (ver E8).

#### A1 · alta · ambos · Comprobado (código)
**El micrófono nativo no tiene cancelación de eco (AEC).**
- **Dónde:**
  - `native-client/src/audio.rs`: la cadena es ganancia → RNNoise → AGC propio; no hay nada de eco.
  - `livekit_client.rs:940` crea el `NativeAudioSource` con `AudioSourceOptions::default()`.
  - Esas opciones no activan ningún APM: el `NativeAudioSource` entrega las muestras directamente a
    los *sinks* (`vendor/webrtc-sys/src/audio_track.cpp:161-188`, `:194-227`).
  - El ADM es sintético (`synthetic_audio_device.cpp`), así que tampoco hay AEC del ADM.
  - La reproducción va por cpal, fuera de WebRTC: WebRTC no tiene la señal de referencia de lo que suena.
- **Síntoma:**
  - Quien usa altavoces (la Steam Deck sin cascos es el caso típico) devuelve al resto sus voces con
    ~100-300 ms de retraso.
  - RNNoise atenúa algo, pero no es un AEC. En la versión web sí hay AEC (`echoCancellation` del navegador).
- **Arreglo:**
  - `webrtc-sys` ya expone `apm.rs` (`AudioProcessingModule`): procesar el micro en bloques de 10 ms con
    `process_stream`, y lo que suena con `process_reverse_stream`.
  - La señal de lo que suena puede salir de `AudioMixer::output_since`, que ya usa el respaldo de eco
    del audio del sistema.
  - Calcular el retraso con los periodos de cpal (`set_stream_delay_ms`).
  - Activarlo por defecto; desactivarlo en «modo música».

#### A2 · alta · Windows (Linux parcialmente) · Comprobado (código); efecto en Linux sospechado
**No hay recuperación cuando el dispositivo de audio desaparece o cambia el predeterminado.**
- **Dónde:** `native-client/src/audio.rs:787` y `:1257`: el callback de error de cpal solo hace `error!`.
  - El hilo de audio (`run_audio_thread`, `:447-520`) sigue en su bucle de 25 ms sin enterarse.
  - No hay escucha de cambios de dispositivo predeterminado (en Windows, `IMMNotificationClient`).
- **Síntoma:**
  - Al apagar o desconectar unos cascos Bluetooth o USB, la entrada y/o la salida mueren en silencio:
    no oyes a nadie, o nadie te oye, hasta salir y entrar o cambiar de dispositivo en Ajustes.
  - En Windows, al conectar unos cascos Bluetooth el motor sigue sacando el sonido por los altavoces
    anteriores.
  - En Linux, con «Predeterminado» lo suele resolver PipeWire (pipewire-alsa mueve el stream), pero un
    dispositivo `pw:<nodo>` elegido a mano que desaparece cae en el mismo caso.
- **Arreglo:**
  - El callback de error marca una bandera; el hilo de audio reabre el dispositivo (con reintentos y
    vuelta al predeterminado).
  - En Windows, sondear `default_output_device()` / `default_input_device()` cada ~2 s, o implementar
    `IMMNotificationClient`, y reabrir si cambió y el usuario tiene «Predeterminado».
  - Avisar a la UI con un `MediaEvent`.

### Media

#### A3 · media · ambos · Comprobado (código y log)
**La cola de 100 ms de `NativeAudioSource` mete silencios y acumula latencia (micro y audio del sistema).**
- **Dónde:**
  - `livekit_client.rs:940-945` (micro) y `:990-999` (audio del sistema): `NativeAudioSource::new(…, 100)`.
  - En `audio_track.cpp:161-188`, una tarea de 10 ms saca 10 ms del búfer y, **si no hay 10 ms
    completos, envía 10 ms de silencio**.
  - `capture_frame` (`:194-227`) acepta hasta 100 ms más el umbral y después bloquea; entonces se llena
    el canal Rust de 32 bloques y se descarta («channel full»).
  - La captura del micro llega en bloques de 2048 muestras = **42,7 ms**. El log lo muestra:
    `kind="input" … frames_min=2048 period_ms="42.7"`.
  - Por eso, justo antes de cada bloque, el búfer puede tener menos de 10 ms: hueco de silencio, y
    después queda 10 ms más de latencia permanente.
  - Con deriva, el reloj de la tarjeta frente al temporizador del sistema (el log mide +6 a +10 ppm),
    el búfer crece hasta 100-200 ms y luego descarta.
- **Síntoma:**
  - A quien escucha, pequeños chasquidos o huecos en la voz recibida al empezar a hablar o tras unos
    minutos.
  - Latencia de boca a oído que crece a lo largo de una sesión larga.
  - Audio de la pantalla retrasado respecto a la imagen (empeora S1).
- **Evidencia (log):**
  - `WARN … Audio PCM channel full; dropping 10ms frames to preserve low latency` (1 vez).
  - `WARN … System audio channel full; dropping 10ms frames` (4 veces).
  - Periodo de entrada de 42,7 ms en todas las líneas de `kind="input"`.
- **Arreglo:**
  - `queue_size_ms = 0` (camino rápido, entrega directa). La cadena ya produce bloques de 10 ms exactos;
    WebRTC tolera ráfagas.
  - Pedir a cpal un periodo menor para el micro (`BufferSize::Fixed(480)` o `PIPEWIRE_LATENCY=480/48000`):
    se ahorran ~30 ms de latencia.
  - Contador de silencios insertados y de descartes en las «Audio I/O stats».

#### E2 · media · ambos (VAAPI y vaon12) · Comprobado (código y log)
**Los IDR periódicos de VAAPI salen como fotogramas delta, y hay uno cada 5 s.**
- **Dónde:**
  - `vendor/webrtc-sys/src/vaapi/h264_encoder_impl.cpp:144-146`: `keyFrameInterval = maxFramerate * 5`,
    que se pasa como `intra_period` e `intra_idr_period`.
  - En `vaapi_h264_encoder_wrapper.cpp:1939-1947`, el codificador genera un IDR cada 300 fotogramas (a 60 fps).
  - Pero `h264_encoder_impl.cpp:312` marca `_frameType` y `idr_frame` solo con `send_key_frame`, que es
    `true` únicamente si lo pidió WebRTC.
  - `EnsureParameterSets` (parche 10) tampoco se aplica a esos IDR.
- **Síntoma:**
  - Cada ~5 s, un IDR de 1080p (decenas a cientos de kB) etiquetado como delta:
    - el *frame dropper* de WebRTC lo cuenta como sobrepaso de un delta y tira los fotogramas
      siguientes (sospechado);
    - con VBR de pico igual al objetivo y HRD de 500 ms, la calidad de los fotogramas siguientes baja:
      «pulso» visible cada 5 s;
    - en vaon12, sin SPS/PPS, el SFU no puede usarlo como punto de cambio de capa.
  - Las estadísticas mienten: `keyframes=0` casi siempre.
- **Evidencia:**
  - 508 líneas `rid=h` del log: 496 con `keyframes=0`, que coincide casi exactamente con los PLI (501 con `plis=0`).
  - Casi todas con `keyframes=0` y `plis=0`, cuando debería aparecer ~1 IDR por línea de 5 s.
  - `encoded_fps` suele quedar 1-3 fps por debajo de `capture_fps`.
- **Arreglo:**
  - **GOP infinito**, como NVENC (`intra_idr_period = 0`): el SFU pide IDR con PLI cuando hace falta.
  - Exponer `current_frame_type` del *wrapper* y marcar `kVideoFrameKey`/`idr_frame` (y
    `EnsureParameterSets`) con el tipo real.
  - Probar en la Deck con `drop_enc_fps`/`drop_pre_enc_fps` antes y después.

#### R1 · media · ambos · Comprobado (configuración); efecto razonado
**Simulcast de solo dos capas, de 1080p/8 Mbps a 360p/500 kbps, a través de un túnel de ~12 Mbps de subida.**
- **Dónde:**
  - `livekit_client.rs:1083` (`SCREEN_SHARE_LOW_LAYER` 640x360, 500 kbps).
  - `voiceConfig.ts:22-29` (perfiles de 6, 8 y 12 Mbps).
  - El nuevo `screenShareQuality.ts` pide 3840x2160 para cualquier mosaico de al menos 200 px.
- **Síntoma:**
  - Un espectador con 2-7 Mbps de bajada, o el SFU cuando dos espectadores ya saturan el túnel
    (2 × 8 > 12 Mbps), salta de 1080p nítido a 360p borroso, sin término medio.
  - Con tres espectadores, todos sufren.
- **Arreglo:**
  - Añadir una capa media en el motor nativo: p. ej. `[q 640x360 500 k, m 1280x720 ~2,5 Mbps, h]`.
    WebRTC y LiveKit admiten tres; con VAAPI son tres sesiones de codificación, viable en radeonsi y en
    la Deck (comprobar `encode_ms`).
  - En web, `screenShareSimulcastLayers: [h360, h720]`.
  - Valorar bajar el perfil por defecto de 60 fps a 6 Mbps si hay más de un espectador.

#### S1 · media · ambos · Comprobado (código); desfase sin medir
**No hay sincronización labial entre la pantalla y su audio cuando emite el motor nativo.**
- **Dónde:**
  - `vendor/livekit/src/rtc_engine/rtc_session.rs:1889`: `stream_ids: Default::default()`.
  - Las publicaciones nativas no fijan `TrackPublishOptions.stream` (`livekit_client.rs:1204-1226` y
    `:1002-1009`), y su valor por defecto es `""` (`vendor/livekit/src/room/options.rs:167`).
  - El SDK web sí agrupa `screen_share` y `screen_share_audio` por defecto (`livekit-client` 2.26.2,
    `options.d.ts:148-152`): el emisor web está bien.
- **Además, en el receptor de escritorio:**
  - el audio de la transmisión va por el mezclador nativo (NetEq → ADM sintético → colchón de
    30-150 ms → cpal);
  - el vídeo va por Chromium en la WebView (búfer de jitter → decodificación);
  - no hay forma de sincronizarlos.
  - Y en el emisor, A3 retrasa el audio hasta 100-200 ms.
- **Síntoma:** el sonido de un vídeo o juego compartido no casa con la imagen (sobre todo en diálogos);
  el desfase puede variar durante la sesión.
- **Arreglo:**
  1. En el motor, `stream: "screen"` en el vídeo y en el audio de la pantalla (y `"camera"` en micro y
     cámara, como hace el SDK JS).
  2. Arreglar A3.
  3. Para la app de escritorio: medir `jitterBufferDelay/jitterBufferEmittedCount` del vídeo remoto en
     la WebView, mandarlo por IPC y retrasar en el mezclador solo la clave `identity#sid` de esa
     transmisión.
  4. Alternativa más simple: reproducir el audio de pantalla remoto en la WebView (`<audio>`, Chromium
     sincroniza al estar en el mismo `stream`). Se pierden el volumen nativo y el sub-limitador, salvo
     que se usen Web Audio.

#### W2 · media · ambos (voz desde el navegador) · Comprobado
**Voz web sin RED y con el preset `speech` (24 kbps), aunque el comentario dice lo contrario.**
- **Dónde:** `voiceConfig.ts:82-86`: `red: audioSettings.stereoMusicMode` (RED solo en modo música),
  `dtx: true`, `AudioPresets.speech`.
  - El comentario de `:51-55` dice «with RED enabled for packet-loss resilience».
  - El motor nativo usa el preset por defecto `MUSIC` (48 kbps) con RED y DTX
    (`vendor/livekit/src/room/options.rs:162-163`, `local_participant.rs:436-437`).
- **Síntoma:** a través del túnel (pérdidas sueltas), la voz de quien usa el navegador se entrecorta
  más que la de quien usa el escritorio, y suena más pobre.
- **Arreglo:** `red: true` para voz (LiveKit lo desactiva solo en estéreo) y `AudioPresets.music`
  (48 kbps) para igualar al nativo.

#### R2 · media · servidor · Comprobado
**`livekit/livekit-server:latest` sin fijar, con un ajuste fino de `congestion_control` que depende de la versión.**
- **Dónde:** `docker-compose.yml:72` e `infra/livekit/livekit.yaml:27-40`.
- **Síntoma:** un `docker compose pull` puede cambiar en silencio el comportamiento del control de
  congestión. Si las claves `remote_bwe.channel_observer_*` cambian de nombre, LiveKit las ignora sin
  error y volvemos a las caídas a 360p arregladas en 2.6.0.
- **Arreglo:** fijar la versión o el *digest*, como ya se hace con gluetun, y anotar en
  `docs/mediciones-pantalla-compartida.md` qué comprobar al actualizar.

#### R3 · media-baja · servidor · Sospechado
**El umbral NACK del 20 % oculta congestión real cuando varios espectadores comparten el túnel.**
- **Dónde:** `livekit.yaml:33` (`ratio_threshold: 0.2`).
- **Contexto:**
  - Con REMB, en el túnel la señal de congestión real son las pérdidas.
  - Con un espectador, el 20 % evita falsos positivos (medido).
  - Con 2-3 espectadores saturando los ~12 Mbps de subida del túnel, el SFU tardará más en bajar
    capas y todos verán pérdidas o NACK en ráfaga antes de que baje alguno.
- **Arreglo:** medir con dos espectadores a 1080p60; si pasa, combinarlo con R1 (capa media) en vez de
  endurecer el umbral. Ver O6 para tener las métricas.

#### R4 · media · Linux receptor (Steam Deck) · Sospechado
**Electron en Linux probablemente decodifica H.264 y VP8 por software.**
- **Dónde:** `desktop/src/main.js:89-90`: solo `ozone-platform-hint` y
  `enable-features=WaylandWindowDecorations`.
  - Chromium en Linux no activa la decodificación VAAPI por defecto
    (`AcceleratedVideoDecodeLinuxGL` / `AcceleratedVideoDecodeLinuxZeroCopyGL` / `VaapiVideoDecoder`,
    según la versión de Electron 45).
  - Ojo: un segundo `appendSwitch('enable-features', …)` **sustituye** al primero; hay que unirlos en
    una sola lista.
- **Síntoma:** recibir 1080p60 en la Deck cuesta un núcleo entero o más: menos batería, tirones
  (`framesDropped`) y calor. En Windows Chromium usa D3D11 por defecto (sin problema).
- **Arreglo:**
  - Comprobar primero en la Deck: `chrome://gpu` y, en la WebView, `getStats()` → `inbound-rtp`
    `decoderImplementation` / `powerEfficientDecoder`.
  - Si sale `FFmpeg`/`libvpx`, añadir las *features* VAAPI en una única `enable-features`, con una
    opción para desactivarlas.

#### E3 · media · Linux · Sospechado (causa); comprobado (síntoma)
**La captura de Linux recibe los fotogramas en memoria compartida (MemFd), sin DMA-BUF.**
- **Dónde:**
  - `capture/linux.rs:799`: «DMA-BUF … we don't advertise modifiers».
  - `build_enum_format_pod` (`:646`) no ofrece modificadores, así que el compositor descarga cada
    fotograma de la GPU a la CPU.
  - A 2560x1440 BGRx son ~14,7 MB por fotograma, unos 880 MB/s a 60 fps.
- **Síntoma:** `source_fps` de 35-59 con objetivo de 60 en el log real (`buffer=MemFd`, `framerate=0/1`).
  Puede ser el propio juego (ZenlessZoneZero en Proton) o el coste de la copia en KWin; no se puede
  distinguir sin medir.
- **Arreglo:**
  - Primero medir: compartir el escritorio quieto con un vídeo a 60 fps frente a compartir el juego.
  - Si el compositor es el cuello: ofrecer DMA-BUF con modificadores e importar a VAAPI (*zero-copy*).
    Es un trabajo grande. También vale escalar en GPU con el `VAProcPipeline` del propio VAAPI.

#### A4 · media-baja · ambos · Comprobado (código y log); impacto pequeño en este PC
**El mezclador de recepción no compensa la deriva de reloj y recorta sin fundido.**
- **Dónde:**
  - El ADM sintético saca 10 ms cada 10 ms del reloj del sistema (`synthetic_audio_device.cpp:55-71`);
    cpal consume al reloj de la tarjeta.
  - `mixer.rs:314-321` recorta lo que pase de `MAX_BUFFER_MS = 200` con un `drain` sin fundido; no hay
    nivel objetivo.
- **Síntoma:**
  - Con una tarjeta lenta respecto al sistema (Bluetooth, USB baratos: cientos de ppm), la latencia de
    las voces sube despacio hasta 200 ms y luego da un chasquido.
  - Con una tarjeta rápida, hay huecos (`underruns`) periódicos.
- **Evidencia:** en este PC, `measured_rate` de salida es 48000,2-48000,5 (+4-10 ppm) y `underruns`
  vale 0-2 por ventana: aquí el efecto es pequeño.
- **Arreglo:**
  - Nivel objetivo por participante (p. ej. colchón + 20 ms), con remuestreo fino ±0,1 % (el
    `StreamResampler` ya existe) cuando se aleja del objetivo.
  - Fundido de 2 ms en el recorte.
  - Exponer en las estadísticas el nivel del búfer y los recortes (O1).

#### A5 · media-baja · ambos · Comprobado
**El «modo música» estéreo del motor nativo sale a 48 kbps.**
- **Dónde:** `livekit_client.rs:947-952`: el modo música cambia solo `dtx`; `audio_encoding` queda en
  `None`, y eso es el preset `MUSIC` de 48 kbps (`local_participant.rs:436-437`).
  - En web el mismo modo usa `musicHighQualityStereo` (128 kbps).
- **Síntoma:** un instrumento o música por el micro suena peor desde la app de escritorio que desde el
  navegador.
- **Arreglo:** `audio_encoding: Some(AudioEncoding { max_bitrate: 128_000 })` cuando
  `stereo_music_mode`; con RED desactivado en ese caso, como hace LiveKit en estéreo.

### Baja

#### E4 · baja · Linux · Comprobado (código)
**Cada cambio de tamaño de la ventana compartida reconfigura el codificador.**
- **Dónde:** `capture/linux.rs:811`: `fit_target_dimensions` por fotograma.
  - El tamaño de salida sigue el de la ventana, conservando la proporción.
  - Cada tamaño nuevo provoca un `ReconfigureEncoder` → `InitEncode` VAAPI: un IDR y un SPS nuevo en
    las dos capas.
- **Síntoma:** al arrastrar el borde de una ventana compartida, decenas de IDR seguidos: ráfaga de
  bitrate, congelones breves en los espectadores.
- **Arreglo:** fijar el tamaño de salida al iniciar y meter la ventana en él con bandas, o aplicar los
  cambios de tamaño con un retardo de ~500 ms.

#### E5 · baja · Linux · Comprobado
**Las marcas de tiempo de Linux son de reloj de pared y se toman después de la conversión.**
- **Dónde:** `capture/linux.rs:826` (`SystemTime::now()`). Windows usa `pacing::monotonic_timestamp_us(received)`.
- **Síntoma:**
  - Un ajuste NTP salta las marcas (el `FrameClock` corrige hacia atrás, no hacia delante).
  - La fluctuación de la conversión (2-10 ms) pasa al ritmo de los fotogramas.
- **Arreglo:** usar el `pts` de `spa_meta_header` del búfer de PipeWire o, si no, `monotonic_timestamp_us`
  tomado al recibir el búfer.

#### E6 · baja · ambos · Sospechado (mejora)
**H.264 Constrained Baseline (CAVLC) en lugar de Main o High (CABAC).**
- **Dónde:** `vendor/webrtc-sys/src/vaapi/vaapi_encoder_factory.cpp:25` y `:32`.
  - Se ofrece `42e01f` antes que `4d0032`, y el comentario de `voiceConfig.ts:20` confirma que se
    negocia CB.
- **Síntoma:** ~10-15 % más de bitrate para la misma calidad: bloques en escenas oscuras a 8 Mbps.
- **Arreglo:** ofrecer `4d0032` (Main) primero y comprobar que el SFU y los navegadores lo negocian.
  Todos los navegadores actuales decodifican Main.

#### E7 · baja · ambos · Comprobado (código)
**La capa baja usa un factor fijo y el SFU conoce dimensiones que dejan de ser ciertas.**
- **Dónde:** `livekit_client.rs:1083`. `scale_resolution_down_by` sale de la altura inicial (1080/360 = 3).
- **Síntoma:**
  - Cuando `resolution_adapt.rs` baja a 720p, la capa q pasa a 240p (no 360p).
  - El SFU sigue creyendo h=1080 y q=360: la elección por tamaño de `adaptiveStream` y la «pastilla»
    de estadísticas no cuadran.
- **Arreglo:** recalcular la capa baja al adaptar (o aceptarlo y documentarlo); con R1 conviene revisarlo.

#### E8 · baja · Windows con NVIDIA · Comprobado (código)
**El código elige vaon12 antes que NVENC, aunque la documentación dice «NVENC en NVIDIA».**
- **Dónde:** `livekit_client.rs:1156` (`[Vaapi, Nvenc]`) y el comentario de `:1139-1150`.
- **Síntoma:** en Windows con NVIDIA y D3D12 se usa vaon12. Hoy eso es bueno por E1, pero vaon12 sobre
  NVIDIA no se ha medido.
- **Arreglo:** corregir el comentario y, una vez arreglado E1, decidir con medidas.

#### V1 · baja · ambos (app de escritorio) · Comprobado (código)
**La sesión visora de la WebView se suscribe a todo y luego se desuscribe del audio.**
- **Dónde:**
  - `VoiceStage.tsx:773-779`: el visor entra con `autoSubscribe` por defecto y se desuscribe del audio
    al sincronizar.
  - El motor nativo hace lo mismo con el vídeo (nota `visor-capa-baja.md`).
- **Síntoma:** al entrar o al publicarse una pista, una ráfaga corta de descarga duplicada a través del
  túnel.
- **Arreglo:** conectar el visor con `autoSubscribe: false` y suscribir solo vídeo; en el motor,
  `RoomOptions.auto_subscribe = false` y suscribir solo audio.

#### R5 · baja · servidor · Sospechado (sin evidencia de problema)
**MTU del túnel, TURN y TCP.**
- **MTU:**
  - No se fija `WIREGUARD_MTU` (`docker-compose.yml:24-37`).
  - Los paquetes RTP de pion y libwebrtc son de ≤ ~1200 B de carga (~1240 B por IP), por debajo de
    cualquier MTU de WireGuard razonable (1280-1420). No debería haber fragmentación.
  - Comprobar una vez con `ip link show tun0` dentro de gluetun.
- **Sin TURN:**
  - Quien tenga el UDP bloqueado cae a TCP en el mismo puerto (`--rtc.tcp_port`).
  - RTP sobre TCP sobre un túnel con 150 ms de RTT da congelones por bloqueo de cabeza de línea, y hoy
    no hay forma de saber quién va por TCP (O2).
- **`playout_delay`:** no está configurado. Está bien para pantalla en directo; no hace falta tocarlo.

---

## Observabilidad

| ID | Qué falta o qué se mide mal | Dónde | Propuesta |
|---|---|---|---|
| O1 | El receptor nativo no tiene estadísticas de audio: ni NetEq (`concealedSamples`, `jitterBufferDelay`, `insertedSamplesForDeceleration`, `removedSamplesForAcceleration`) ni el nivel del búfer del mezclador por participante, los recortes por `MAX_BUFFER_MS` o los silencios insertados en el emisor (A3). `Received audio stats` no aparece ni una vez en el log revisado. | `mixer.rs`, `audio.rs:403-438` | `get_stats()` de los receptores de audio cada 5 s (inbound-rtp audio), más contadores del mezclador; comprobar por qué no sale `Received audio stats` (¿nadie habló o no se registra?). |
| O2 | Las estadísticas del emisor no incluyen `remote-inbound-rtp` (pérdidas y jitter vistos por el SFU), `retransmittedBytesSent`, `totalPacketSendDelay` (cola del *pacer*, clave tras el túnel) ni el par ICE elegido (UDP/TCP, local/atajo/VPN). | `native-client/src/screen_stats.rs:108-190` | Añadirlos a `screen-share sender stats` y, una vez al conectar, una línea `transport=udp/tcp local_rtc=sí/no`. |
| O3 | `keyframes` cuenta solo los IDR pedidos (E2), así que `keyframes=0` engaña. | `vaapi/h264_encoder_impl.cpp:312` | Se arregla con E2; mientras tanto, contar los IDR en `discord2_encoder_stats`. |
| O4 | La «pastilla» del receptor web solo da tamaño, fps y kbps. Faltan `framesDropped`, `freezeCount`, `totalFreezesDuration`, `packetsLost`, `nackCount`/`pliCount`, `jitterBufferDelay`, `decoderImplementation` y `powerEfficientDecoder`. | `frontend/src/utils/screenShareQuality.ts:119-149`, `useScreenShareReception.ts` | Leer `track.getRTCStatsReport()` (inbound-rtp + codec) y sacar el resto en `console.info` cada 10 s; congelones y decodificador en la pastilla. |
| O5 | El log del motor guarda códigos de color ANSI: complica `grep`/`awk` y los análisis. | `native-client/src/main.rs` (suscriptor de `tracing`) | `with_ansi(false)` cuando la salida no es una terminal. |
| O6 | No hay métricas del SFU por suscriptor (bitrate, capa, pérdidas, NACK y PLI por espectador); para R1/R3 hay que deducirlo desde los clientes. | `infra/livekit/livekit.yaml` | `prometheus_port` en LiveKit (solo en loopback) y un panel mínimo, o al menos `logging.level: debug` durante las pruebas. |
| O7 | No hay medida de la latencia de extremo a extremo ni del desfase entre audio y vídeo. | — | Prueba manual: compartir un reloj o claqueta (vídeo con pitido y destello) y grabar al espectador; documentarlo en `docs/mediciones-pantalla-compartida.md`. |

Lo que ya funciona bien y basta para varios diagnósticos:
- `native capture stats`: `source_fps`, `paced_out`, `channel_full`, `convert_ms`, buffer y negociación.
- `screen-share sender stats` por capa: `limited_by`, `bwe_kbps`, `qp`, `encode_ms` y, tras 2.6.4, `drop_pre_enc_fps`/`drop_enc_fps`.
- `Audio I/O stats`: periodo, `measured_rate`, `xruns`, `underruns`.

---

## Cosas revisadas sin problema (para no repetirlas)

- **Visor de la app:** el arreglo de `screenShareQuality.ts` (pedir 4K a partir de 200 px CSS) es
  correcto, no rompe la pausa en segundo plano (el observador extra nunca se declara visible) y la
  vista previa propia sigue pidiendo la capa baja.
- **Pausa en segundo plano:** `backgroundThrottling: false` en la ventana principal. `adaptiveStream`
  pausa el vídeo con la ventana oculta, como se espera; al volver, el PLI del SFU da imagen enseguida.
- **Captura en Windows:** canal acotado, conversión SIMD, `FramePacer`, marcas monótonas y corte tras
  2 s de errores (`capture.rs:402-640`).
- **Captura en Linux:** `FramePacer`, canal de 4, conversión libyuv de ~2,7 ms a 1440p → 1080p y cero
  conversiones escalares en el log.
- **VAAPI:**
  - control de tasa, HRD, fps, POC por codificador y SPS/PPS en IDR pedidos (parches 1-11, revisados
    por encima);
  - `scaling_settings = kOff`, coherente con `resolution_adapt.rs`;
  - con el atajo local, en el log: `bwe_kbps` de 16-50 Mbps, `limited_by=none`, `qp` de 18-35 a 8 Mbps.
- **Audio del sistema en Linux por aplicación:** excluye la app y el motor (`excluded={"PipeWire ALSA
  [discord2-native-client]", "discord2-desktop"}`) y sigue las apps que aparecen y desaparecen.
- **Audio del sistema en Windows:** *process loopback* que excluye el árbol de Electron (`DISCORD2_HOST_PID`).
- **Publicación del audio de pantalla:** 128 kbps, estéreo, sin DTX ni DSP, en nativo y en web.
- **Opus estéreo:** el SDK nativo añade `stereo=1` a todos los `fmtp` de Opus (`peer_transport.rs:282-325`).

---

## Plan de arreglos en bloques independientes

Cada bloque toca archivos distintos de los demás, así que se pueden delegar en paralelo. Entre
paréntesis, los hallazgos que cubre. Todos los que tocan `native-client/` o `desktop/` necesitan
AppImage (`publicar.sh`) y, si afectan a Windows, el CI de Windows.

1. **Bloque W, emisor web** (`frontend/src/utils/voiceConfig.ts`, `frontend/src/components/VoiceStage.tsx`,
   tests). Pequeño y de impacto inmediato en quien usa el navegador; recomendado primero.
   - W1: `screenShareEncoding`, `degradationPreference` por contenido y capas en las opciones de
     publicación.
   - W2: RED y preset `music` en la voz.
   - V1, parte de la WebView: visor con `autoSubscribe: false`.
   - R1, parte web: capas h360/h720.
2. **Bloque E, codificadores de webrtc-sys** (`native-client/vendor/webrtc-sys/src/{vaapi,nvidia}/`,
   `video_encoder_factory.cpp`, `DISCORD2_PATCHES.md`). Necesita el CI de Windows (vaon12, NVENC) y una
   prueba en la Deck.
   - E1: NVENC con `Reconfigure` y respaldo por software.
   - E2: GOP infinito y tipo de fotograma real.
   - O3 y E6: perfil Main.
3. **Bloque P, publicación del motor nativo** (`native-client/src/livekit_client.rs`, `resolution_adapt.rs`).
   - A3: `queue_size_ms = 0` y contadores.
   - A5: 128 kbps en modo música.
   - S1, punto 1: `stream: "screen"`.
   - R1: capa media.
   - E7: capa baja al adaptar.
   - E8: comentario.
   - V1, parte del motor: `auto_subscribe`.
4. **Bloque A, audio del motor: eco, dispositivos y mezclador** (`native-client/src/audio.rs`, `mixer.rs`,
   `audio_stats.rs`, nuevo módulo `aec.rs` sobre `webrtc-sys` `apm.rs`). Es el más delicado: probar con
   altavoces en la Deck y con Bluetooth en Windows.
   - A1: AEC con APM.
   - A2: reapertura y seguimiento del predeterminado.
   - A3, segunda parte: periodo de captura de 10 ms.
   - A4: deriva y fundidos.
   - O1: estadísticas del mezclador y de NetEq.
5. **Bloque C, captura de Linux** (`native-client/src/capture/linux.rs`, `capture/pacing.rs`).
   - E5: `pts` de PipeWire.
   - E4: tamaño de salida fijo o con retardo.
   - E3: primero medir; DMA-BUF solo si la medida lo justifica.
6. **Bloque X, Electron** (`desktop/src/main.js`). Medir antes en la Deck (`decoderImplementation`).
   - R4: decodificación VAAPI con una única `enable-features` y opción para desactivarla.
7. **Bloque I, infraestructura** (`docker-compose.yml`, `infra/livekit/livekit.yaml`, docs). Hay que
   rearmar con `rearmar.sh`; no se ha ejecutado nada aquí.
   - R2: fijar LiveKit.
   - O6: Prometheus en loopback.
   - R5: comprobar la MTU de `tun0`.
   - R3: prueba con dos espectadores.
8. **Bloque O, observabilidad** (`native-client/src/screen_stats.rs`, `native-client/src/main.rs`,
   `frontend/src/utils/screenShareQuality.ts`, `useScreenShareReception.ts`).
   - O2: `remote-inbound`, retransmisiones, *pacer* y transporte ICE.
   - O4: estadísticas del receptor web.
   - O5: log sin ANSI.
   - O7: procedimiento de claqueta en la documentación.

Dependencias suaves:
- S1, punto 3 (retrasar el audio de pantalla en el mezclador), necesita O4 (medir `jitterBufferDelay`
  en la WebView) y A3. Dejarlo para después de los bloques P, A y O.
- R1 toca P (nativo) y W (web): cada uno su parte, sin archivos en común.
