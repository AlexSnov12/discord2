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
