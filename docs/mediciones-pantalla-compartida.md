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

1. El SPS declaraba un framerate fijo de 30 fps (`time_scale = 900`, `num_units_in_tick = 15`) y nunca
   enviaba `VAEncMiscParameterFrameRate`. El CBR del driver reparte el bitrate entre 30 frames/s, así que
   a 60 fps produce ~2× el objetivo y el *frame dropper* de WebRTC descarta frames para compensar.
   (Hipótesis basada en cómo Mesa calcula el framerate; se confirma con `kbps` frente a `target_kbps`.)
2. Los cambios de bitrate de `SetRates()` (estimación de ancho de banda) no llegaban al driver hasta el
   siguiente IDR, cada 5 s.

Parches en `native-client/vendor/webrtc-sys` (ver `DISCORD2_PATCHES.md`).

## Después

_Pendiente de medir en vivo con el AppImage de la rama._
