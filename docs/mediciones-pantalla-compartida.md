# Mediciones de la pantalla compartida nativa

Emisor: AppImage Electron en Fedora/KDE Wayland, RX 6600, H.264 VAAPI + libyuv.
Espectador: Chromium (navegador integrado, usuario "Alex", ensordecido), capa alta, tile grande.
Red: subida directa ~30 Mbps; a través del túnel gluetun/AirVPN (EE. UU.) ~12 Mbps, RTT ~170 ms.

## Cómo se mide

- **Emisor** (desde la rama `perf/screen-share-quality`): el motor nativo escribe cada 5 s una
  línea `screen-share sender stats` por capa simulcast, con `capture_fps`, `encoded_fps`, `sent_fps`,
  `kbps`, `target_kbps`, `bwe_kbps`, `rtt_ms`, `qp`, `encode_ms`, `limited_by` y `encoder`. Lanzar el
  AppImage desde una terminal para verlas.
  - `capture_fps` > `encoded_fps`: WebRTC descarta frames antes del codificador.
  - `kbps` muy por encima de `target_kbps`: el control de tasa del codificador se pasa del objetivo.
- **Espectador**: hook sobre `RTCPeerConnection` en el navegador integrado + `getStats()`
  (`framesReceived`, `framesDecoded`, `framesDropped`, `bytesReceived`, `freezeCount`), deltas de 10 s.
- **SFU**: `docker logs discord2-livekit` (rtpStats por capa).

## Antes (v2.0.0)

| Perfil | Objetivo | fps en LiveKit | fps en el espectador | Notas |
|---|---|---|---|---|
| 1080p60 "Modo juego" (6 Mbps) | 60 fps | ~45 | ~30 (28–35) | stream pegado a 6 Mbps; motor ~40 % CPU |
| 720p60 (4.5 Mbps) | 60 fps | — | — | sin medir |
| 1080p60 alta (10 Mbps) | 60 fps | — | — | sin medir |

## Causas encontradas en el código (webrtc-sys 0.3.39, codificador VAAPI)

1. **Framerate mal declarado.** El SPS fijaba 30 fps (`time_scale = 900`, `num_units_in_tick = 15`) y nunca
   se enviaba `VAEncMiscParameterFrameRate`. A 60 fps el CBR del driver se pasaba del objetivo y el
   *frame dropper* de WebRTC descartaba frames (~45 fps). Confirmado en vivo: tras el parche el bitrate real
   sigue al objetivo y se codifican 51–57 fps.
2. **Bitrate aplicado con hasta 5 s de retraso.** Los cambios de `SetRates()` solo llegaban al driver en el
   siguiente IDR.
3. **Frames repetidos (A-B-A-B) ~0,7 s cada 5 s.** La cabecera de slice escribía el POC completo en el campo
   de 8 bits `pic_order_cnt_lsb` y `bitstream_put_ui` no enmascaraba: desde el frame 256 de cada GOP (IDR cada
   300 frames) el bit sobrante caía en el bit bajo de `frame_num` (257, 257, 259, 259…). El decodificador
   mostraba frames viejos hasta el siguiente IDR. Diagnóstico: detector A-B-A en la captura (limpia), prueba
   con VP8 (sin repeticiones) y lectura del bitstream H.264 recibido con *insertable streams*.
4. Otros fallos reales del mismo wrapper, corregidos de paso: estado de `calc_poc` compartido (variables
   `static`) entre las dos instancias del simulcast, y `MaxFrameNum`/`MaxPicOrderCntLsb` el doble de lo que
   declara el SPS.

Parches en `native-client/vendor/webrtc-sys` (ver `DISCORD2_PATCHES.md`).

## Después (rama `perf/screen-share-quality`, 2026-12-05)

Emisor medido con el log `screen-share sender stats`; espectador con `getStats()` en ventanas de 20–40 s.
La red varía mucho entre ventanas (pérdidas en ráfagas en el túnel), así que se dan rangos.

| Perfil | Emisor: fps codificados | Bitrate real vs objetivo | Espectador: fps | Congelones / 20 s | Frames repetidos |
|---|---|---|---|---|---|
| 1080p60 (6 Mbps) | 51–57 (antes ~45) | lo sigue (antes pegado al tope) | 36–40 (antes ~30) | 9–15 | — |
| 720p60 (4.5 Mbps) | 52–57 | lo sigue | ~56 | 1–8 | — |
| 1080p60 alta (10 Mbps), antes del arreglo 3 | 45–57 | ~+15 % | 43–55 | 8–20 | 29–34 por 30–40 s |
| 1080p60 alta (10 Mbps), con el arreglo 3 | 45–57 | ~+15 % | ~42 | ~15 | **0** |

- Captura PipeWire/KWin: tope ~57 fps; el detector A-B-A del emisor no encontró frames repetidos.
- Búfer de reproducción de 400 ms en el espectador (prueba manual en 1080p60 alta): congelones por pérdidas
  pequeñas de 8–20 → 0 por 20 s. Ahora fijo en el frontend para pantallas compartidas (+~330 ms de latencia
  solo en la pantalla y su audio).
- La estimación de ancho de banda del **emisor** cae a veces a ~3 Mbps: el emisor sube a Florida y vuelve por
  el túnel, compartiendo la subida con lo que LiveKit envía a los espectadores. Ver
  `docs/propuesta-publicar-local.md`.

## Recomendación con la red actual

- **720p60** es el perfil más fluido a través de la VPN (~56 fps, pocos congelones).
- 1080p60 alta solo compensa si la subida del túnel aguanta ~10 Mbps por espectador más la publicación.

## Windows: «cámara lenta» y cómo diagnosticarla (v2.5.0)

### Causa en el motor nativo (corregida en 2.5.0)

`scap` 0.0.8 mete **cada** fotograma de Windows Graphics Capture en un canal `std::sync::mpsc`
**sin límite** y en Windows ignora `Options::fps` (WGC entrega a la frecuencia del monitor, p. ej.
144 Hz). El motor convertía BGRA → I420 con la ruta **escalar** (la SIMD de libyuv solo se usaba en
Linux), que se queda en ~33 fps a 1440p → 1080p y gasta un núcleo. Si la conversión va más lenta que WGC,
la cola crece sin parar: el vídeo llega cada vez más tarde, la memoria sube y, como la marca de tiempo
se ponía al *sacar* el fotograma de la cola, los fotogramas se reproducen estirados («cámara lenta»).

Desde 2.5.0 (`native-client/src/capture.rs`, `capture/pacing.rs`):
- Un hilo solo vacía la cola de `scap`, aplica el ritmo de los fps pedidos (`FramePacer`) y deja el
  fotograma **más reciente** en una ranura de un elemento (`LatestSlot`); si el conversor no da abasto,
  se descarta el viejo en vez de encolarlo. No hay acumulación posible.
- Otro hilo convierte con **libyuv** (SIMD, igual que Linux; la escalar queda de reserva).
- Marca de tiempo = momento en que `scap` entregó el fotograma, con reloj monotónico.

El bitrate lo adapta libwebrtc a la estimación de ancho de banda (BWE/TWCC) del transporte; la línea
`screen-share sender stats` muestra `target_kbps` y `bwe_kbps` para comprobarlo.

### Prueba del 2026-12-09 (logs de LiveKit)

La sesión que se vio en cámara lenta (00:25–02:26Z, H.264 una sola capa a 2,5 Mbps) **no era el motor
nativo**: `clientInfo` era el SDK **JS 2.26.2 en el navegador Opera** (perfil web de
`frontend/src/utils/voiceConfig.ts`: H.264, sin simulcast). Los Sender Reports llegaban 4,5–8,5 s tarde
tanto en el vídeo como en el **audio** (`rtt` 5–11 s): la cola estaba en la red de subida del emisor
(RTCP también retrasado, así que no era el codificador). El motor nativo (SDK Rust 0.7.53, «HP Pavilion
Power Laptop 15-cb0xx») solo publicó de 02:27 a 02:31Z, y en **VP8 por software** (no encontró
codificador H.264 por GPU), primero 1080p y luego 720p.

### Qué mirar en la próxima prueba en Windows

Fichero: `%APPDATA%\discord2-desktop\logs\native-client.log` (rota a `native-client.log.1` a los 5 MB;
en Linux `~/.config/discord2-desktop/logs/`). Cada línea lleva la hora en UTC.

1. `Screen-share encoder selected` → `available=[...]`, `codec`, `backend`. `Vaapi` = GPU (vaon12/D3D12);
   `VP8`/`Auto` = software (más CPU; se limita a 1080p30 con `DISCORD2_SOFTWARE_SHARE_MAX`).
   `Software VP8 screen share: limiting resolution/fps for CPU` confirma la caída a software.
2. `native capture stats` (cada 5 s):
   - `source_fps`: fotogramas que entrega WGC; `sent_fps`: los que llegan al codificador; `target_fps`.
   - `paced_out`: descartados por llegar más rápido que los fps pedidos (normal con monitores > 60 Hz).
   - `stale_dropped` / `channel_full`: descartados porque el conversor o el codificador no daban abasto.
     Si pasan del 10 % sale como `WARN ... conversion cannot keep up`: bajar resolución o fps.
   - `convert_ms_avg/max`: coste de la conversión (libyuv: pocos ms; `scalar_conversions` > 0 = ruta lenta).
   - `latency_ms_avg/max`: de la entrega de WGC al codificador. Debe quedarse en decenas de ms.
   - `src`/`dst`: tamaño capturado y enviado.
3. `screen-share sender stats` (cada 5 s, por capa): `encoded_fps`, `kbps` frente a `target_kbps`,
   `bwe_kbps` (estimación de subida), `rtt_ms`, `limited_by` (`bandwidth`/`cpu`), `encoder`. Un `rtt_ms`
   de segundos con `bwe_kbps` bajo indica cola en la red (como en la prueba del navegador), no en el motor.
4. En el servidor, `docker logs discord2-livekit | grep "clock skew"` y `clientInfo` del participante
   (`sdk: RUST` = motor nativo; `sdk: JS` = navegador o la propia interfaz).
