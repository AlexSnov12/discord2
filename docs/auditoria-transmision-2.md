# Auditoría de transmisión y audio, segunda ronda (2026-12-10, sobre 2.6.8)

Objetivo: encontrar mejoras **nuevas** de uso de recursos (CPU, GPU, RAM, ancho de banda) y de
latencia en el audio y la pantalla compartida, y oportunidades que no cubrió la primera auditoría
(`docs/auditoria-transmision.md`, bloques A, C, E, I, O, P, W y X ya integrados).

Método:
- lectura del código (`native-client/`, `native-client/vendor/{livekit,webrtc-sys}`, `frontend/`,
  `desktop/`, `infra/livekit/livekit.yaml`), con un barrido previo delegado y las conclusiones
  verificadas a mano;
- log real del motor en este PC (`~/.config/discord2-desktop/logs/native-client.log*`,
  2026-12-09/10: RX 6600 con radeonsi, 2560x1440 → 1280x720 a 60 fps, perfil 6 Mbps, atajo local);
- `vainfo` en este PC: H.264 CB/Main/High y **HEVC Main/Main10** por VAAPI; **sin AV1**
  (RDNA2: tampoco en la Steam Deck).

Cada hallazgo indica **Comprobado** (código o log) o **Sospechado** (razonado, pendiente de medir).
Los ID empiezan por `T` para no chocar con los de la primera auditoría.

## Resumen

1. **El motor nativo no tiene dynacast (T1).** El SDK de Rust lo trae desactivado por defecto y
   `native_room_options()` no lo activa: el emisor codifica y sube **todas** las capas de simulcast
   siempre, las mire alguien o no. Con 1080p son ~11 Mbps (8 + 2,5 + 0,5) y tres sesiones VAAPI
   aunque nadie vea la transmisión. La web sí lo tiene (`voiceConfig.ts:78`). Arreglo de una línea;
   queda hecho en esta rama (ver «Cambios en esta rama»).
2. **La captura sigue trabajando aunque no se codifique nada (T2).** Incluso con dynacast, la
   captura de Linux convierte cada fotograma (12 % de un núcleo y 880 MB/s de memoria compartida
   en el log) y el compositor sigue descargando la GPU a la CPU.
3. **Cada fotograma se copia 3-4 veces en la CPU antes de llegar a la GPU (T3, T4).** Hay
   conversión a I420 a resolución completa, escalado, copia a `Vec`, otra copia a `I420Buffer` y,
   por cada capa, un entrelazado U/V escalar byte a byte en la superficie VAAPI.
4. **H.264 Main/High (CABAC) ya está implementado, pero apagado (T5).** Basta con medirlo y
   activarlo por defecto: ~10-15 % menos bitrate a igual calidad, sin coste de CPU ni de GPU.
5. **Latencia de recepción de voz (T6).** La salida de audio usa el periodo por defecto
   (26,7 ms), así que el colchón del mezclador se queda en ~48 ms. Con un periodo de 10 ms, como
   el del micro, se ahorran ~20-25 ms de boca a oído.
6. **Oportunidad grande, para después: HEVC por VAAPI (T8).** Tanto la RX 6600 como la Deck lo
   codifican. Daría ~30-40 % menos bitrate en el túnel de ~12 Mbps, pero hay que escribir el
   codificador y resolver los receptores sin H.265. AV1 y SVC quedan descartados por ahora (T9).

Orden propuesto: T1 (hecho, falta probar) → T5 → T2 → T3/T4 → T6 → resto. T8 solo si, tras T1 y
T5, el túnel sigue siendo el cuello con dos o más espectadores.

---

## Hallazgos

Formato: **ID · impacto · esfuerzo · riesgo · estado**.

### Alto impacto

#### T1 · alto · trivial · medio · Comprobado — dynacast desactivado en el motor nativo
- **Dónde:**
  - `native-client/src/livekit_client.rs:1873-1877`: `RoomOptions::default()` y solo
    `auto_subscribe = false`.
  - `vendor/livekit/src/room/mod.rs:425`: `dynacast: false` por defecto.
  - `vendor/livekit/src/room/mod.rs:1920`: `handle_subscribed_quality_update` sale sin hacer
    nada si `!self.options.dynacast`, así que nunca se llama a `set_publishing_layers`
    (`local_video_track.rs:355-410`), que es lo que pone `encoding.active = false`.
- **Evidencia:**
  - En el log no hay ni una línea `dynacast:` (0 coincidencias).
  - Todas las líneas `screen-share sender stats` dicen `active=true` en `h` y `q`, también cuando
    solo mira la vista previa propia (que pide `q`).
- **Coste actual:** con 0 espectadores, o con espectadores que solo piden una capa, se siguen
  codificando (VAAPI, `SimulcastEncoderAdapter` con 2-3 codificadores) y subiendo todas las capas:
  - perfil 1080p: ~11 Mbps;
  - perfil 720p: ~6,5 Mbps.

  Además, el escalado por CPU de las capas bajas sigue corriendo dentro de
  `SimulcastEncoderAdapter`.
- **Arreglo:** `opts.dynacast = true`. Al volver a activarse una capa, WebRTC pide un IDR y el
  parche 12 ya garantiza SPS/PPS en los IDR.
- **Riesgo:** activar y desactivar capas con el codificador VAAPI propio no se ha probado. El
  punto delicado es volver a `h` tras una pausa (ver si la imagen llega negra o tarda). Se deja
  `DISCORD2_NO_DYNACAST=1` como interruptor de emergencia.
- **Cómo medirlo:**
  - Compartir sin espectadores: `rid=h … active=false kbps=0` y línea `dynacast: SFU quality update`.
  - Entrar como espectador: `active=true` en `h` en menos de 1 s, con imagen.
  - Repetir con la Deck y con Windows (vaon12).
  - Comparar `radeontop` / `nvtop` (uso del bloque VCN) con y sin espectadores.

#### T2 · alto · medio · bajo · Comprobado (coste); arreglo sospechado — la captura no descansa cuando nadie mira
- **Dónde:**
  - `capture/linux.rs:1046-1060`: cada búfer de PipeWire se convierte y escala.
  - `livekit_client.rs:1660-1712` (`run_video_pump`): todo se entrega a `NativeVideoSource`,
    aunque no haya ninguna capa activa.
- **Evidencia (log):** en la captura de 1440p, `busy_pct=12.0-12.6`, `convert_ms_avg=2.1` y
  `bw_mbs=865-885` (memoria compartida, lo que KWin descarga de la GPU en cada fotograma).
- **Arreglo, por pasos:**
  1. Con T1 activo, sondear `LocalVideoTrack::publishing_layers()` (o escuchar el cambio) desde el
     *pump* cada ~250 ms. Si ninguna capa está activa, saltarse la conversión y entregar como
     mucho 1 fps (para que WebRTC no se quede sin fotograma de referencia cuando vuelva una capa).
  2. Mejor todavía: `pw_stream_set_active(false)` en la captura de Linux mientras no haya capas
     activas, para que el compositor deje de capturar y descargar. Reanudarlo tarda un fotograma.
     En Windows (WGC) basta con no convertir.
- **Impacto:** compartir y dejarlo puesto sin espectadores es habitual («por si alguien mira»):
  libera ~12 % de un núcleo y casi 900 MB/s de memoria en el PC, y más en la Deck.
- **Cómo medirlo:** `native capture stats` (`busy_pct`, `bw_mbs`) y `top -p <motor>` con 0 y con 1
  espectador.

#### T3 · medio-alto · medio · bajo · Comprobado — cadena de copias por fotograma en la captura
- **Dónde:**
  - `capture.rs:803-831` (`packed_rgb_to_i420_scaled_simd`) hace, en cada fotograma:
    1. `I420Buffer::new(src_w, src_h)` y la conversión a resolución **completa** (5,5 MB a 1440p);
    2. `full.scale(...)`, que crea otro búfer (1,4 MB a 720p, 3,1 MB a 1080p);
    3. una copia a tres `Vec` nuevos (`tight`).
  - `livekit_client.rs:1848-1855` (`i420_buffer_from_frame`): otro `I420Buffer::new` y otra copia
    de los tres planos antes de `capture_frame`.
  - La repetición en reposo (`livekit_client.rs:1678-1685`) clona el fotograma entero y lo vuelve
    a copiar.
- **Coste:** a 1080p60, ~3 asignaciones grandes y ~2 copias completas de más por fotograma
  (~370 MB/s de tráfico de memoria inútil), además de la conversión a resolución completa cuando
  se escala.
- **Arreglo:**
  - Que el canal transporte el `I420Buffer` final, no `Vec` (`CapturedI420Frame` pasaría a
    envolverlo), y escribir el resultado directamente en él.
  - Al escalar, usar `ARGBScale` en el espacio de origen y después `ARGBToI420` a la resolución
    de salida, o convertir y escalar por franjas: hay que medir cuál gana.
  - Reutilizar los búferes con un pequeño *pool* (WebRTC libera el fotograma al codificarlo).
- **Cómo medirlo:** `convert_ms_avg`/`busy_pct` antes y después, con la misma escena y perfil.
  También `perf top -p <motor>` (`memcpy`, `__memmove_avx`, `page_fault`).

#### T4 · medio · bajo · bajo · Comprobado — subida a la superficie VAAPI con entrelazado escalar
- **Dónde:**
  - `vendor/webrtc-sys/src/vaapi/h264_encoder_impl.cpp:226-266`: `ToI420()` y
    `Encode(VA_FOURCC_I420, …)`.
  - `vaapi_h264_encoder_wrapper.cpp:59-139`, en cada fotograma y por cada capa:
    `vaDeriveImage` → `vaMapBuffer` → copia de Y fila a fila → **bucle escalar byte a byte** que
    entrelaza U y V en NV12 → `vaUnmapBuffer` → `vaDestroyImage`.
  - En una GPU dedicada, esa memoria mapeada suele ser *write-combined*: las escrituras sueltas
    salen caras.
- **Pista en el log:** la capa `q` (360p) da `encode_ms=5.2-5.3` y la `h` (720p) da `3.4-3.7`. Una
  capa con un cuarto de píxeles tarda más, así que el tiempo no está en el bloque VCN. Sospecha:
  escalado de `SimulcastEncoderAdapter` más subida y sincronización. Pendiente de confirmar con
  `perf`.
- **Arreglo:**
  - Sustituir el bucle por `libyuv::I420ToNV12` sobre el puntero mapeado (SIMD y escrituras
    secuenciales). Es un parche pequeño (parche 13).
  - Siguiente paso: que la captura produzca NV12 (`ARGBToNV12`) y el codificador lo acepte sin
    `ToI420()`, ya con un solo `memcpy` por plano.
  - De paso, un **defecto latente:** si `vaDeriveImage` falla, se crea una `VAImage` pero nunca se
    hace `vaPutImage`, así que el codificador recibiría la superficie sin datos. Hoy no pasa ni en
    radeonsi ni en vaon12, pero conviene arreglarlo con `vaPutImage` o descartar el codificador.
- **Necesita:** reconstruir webrtc-sys (podman) y **CI de Windows** (vaon12 comparte este código).

### Impacto medio

#### T5 · medio · trivial · bajo-medio · Comprobado (código) — H.264 Main/High (CABAC) apagado
- **Dónde:** `vendor/webrtc-sys/src/vaapi/vaapi_encoder_factory.cpp:27-46`. Main (`4d001f`) solo se
  ofrece con `DISCORD2_H264_PROFILE=main`; por defecto se negocia Constrained Baseline (CAVLC).
- **Por qué ahora:** `vainfo` confirma Main y High en la RX 6600, y la Deck (VCN 3) también los
  tiene. Todos los navegadores actuales y Electron decodifican Main y High. LiveKit no transcodifica,
  solo reenvía.
- **Ganancia:** ~10-15 % menos bitrate a igual calidad. O, al mismo bitrate, menos bloques en
  escenas oscuras y en degradados. Coste de CPU y GPU: ninguno.
- **Qué comprobar antes de activarlo por defecto:**
  1. Con `DISCORD2_H264_PROFILE=main`, que el `codec=` de las estadísticas del emisor y el
     `fmtp` negociado digan `4d001f`.
  2. Que lo reciban Chrome, Firefox y la WebView de Electron (Windows y Deck), con
     `decoderImplementation` por hardware.
  3. Que el *wrapper* active de verdad CABAC con el perfil Main (`entropy_coding_mode_flag`):
     verificarlo con `ffprobe -show_streams` sobre una captura o con `DISCORD2_VAAPI_NAL_LOG`.
  4. Comparar `qp` a igual `kbps`, con la misma escena.
- Si todo va bien, invertir el valor por defecto (`DISCORD2_H264_PROFILE=baseline` como salida de
  emergencia). Probar también High (`640c1f`), que ayuda algo más con 8x8 transform.

#### T6 · medio · bajo · medio · Comprobado — periodo de salida de audio largo: +20-25 ms de latencia
- **Dónde:** `audio.rs:1738-1815` (`open_output_stream`) usa `BufferSize::Default`. El micro sí
  pide 10 ms (`audio.rs:1260-1275`, `mic_buffer_frames`).
- **Evidencia (log):**
  - `kind="output" … frames_min=1280 period_ms="26.7"`.
  - El mezclador fija su colchón en `request_ema + 20 ms` con un mínimo de 30 (`mixer.rs:44-46`),
    y queda en `buffer_avg_ms="48.0"` con `underruns=0`.
  - Más NetEq: `buffer_delay_ms="77"`.
- **Arreglo:** el mismo mecanismo que el micro para la salida: `BufferSize::Fixed` para ~10 ms en
  Linux, con `DISCORD2_OUT_PERIOD_MS` (0 = por defecto) y vuelta al valor por defecto si se rechaza.
  El colchón bajaría solo, a ~30 ms.
- **Riesgo:** más despertares (100/s frente a 37/s) y posibles *underruns* en la Deck o con
  Bluetooth (que impone su propio periodo). Por eso hay variable de entorno y medida.
- **Cómo medirlo:** `Audio I/O stats kind="output"` (`period_ms`, `underruns`, `xruns`) y
  `Received audio stats` (`buffer_avg_ms`) antes y después, en el PC y en la Deck.

#### T7 · medio · bajo · bajo · Comprobado — el audio de una transmisión se descarga aunque no se mire
- **Dónde:** `livekit_client.rs:1881-1898`. `should_subscribe_audio` suscribe todo el audio de los
  participantes no visores, `screen_share_audio` incluido, esté o no a la vista la transmisión.
- **Coste:** 128 kbps estéreo por transmisión y por oyente (sale del SFU por el túnel), más la
  decodificación y la mezcla. Con 3 oyentes y una transmisión son ~0,4 Mbps del túnel.
- **Decisión de producto (preguntar):** Discord solo reproduce el audio de una transmisión si la
  estás viendo. Opciones:
  1. igual que Discord: suscribir `screen_share_audio` solo si el vídeo de esa transmisión está
     suscrito en el visor (no oculto). El frontend ya sabe qué pantallas están ocultas
     (`hiddenTrackKeysRef`) y bastaría una orden IPC;
  2. dejarlo como está (se oye todo).
- **Relación:** la opción 1 encaja con S1 punto 4 (reproducir el audio de pantalla junto al vídeo).

#### T8 · alto (ancho de banda) · grande · alto · Sospechado — HEVC por hardware
- **Hardware:** RX 6600 (`VAProfileHEVCMain`/`Main10` `EncSlice`), Deck (VCN 3, igual) y NVIDIA
  desde Pascal. El código NVENC H.265 ya existe en `vendor/webrtc-sys/src/nvidia/h265_encoder_impl.cpp`;
  falta el de VAAPI.
- **Receptores:**
  - Chromium recibe H.265 por WebRTC desde la versión 136 cuando hay decodificación por hardware
    (Electron actual: sí en Windows; en Linux, con la decodificación VAAPI ya activada).
  - Firefox no lo recibe.
  - LiveKit lo reenvía desde la 1.8.
- **Ganancia:** ~30-40 % menos bitrate a igual calidad. En un túnel de ~12 Mbps de subida es lo que
  más espectadores a 1080p deja meter.
- **Coste:** un codificador VAAPI HEVC nuevo en webrtc-sys, o adaptar el *wrapper* a HEVC: VPS,
  SPS, PPS, *slices* y control de tasa. Además, un códec de respaldo H.264 (`backup_codec`) para
  quien no decodifique H.265, que con dynacast solo se codifica si alguien lo pide.
- **Recomendación:** no empezarlo hasta tener T1 y T5 medidos con 2-3 espectadores remotos (prueba
  R3 de `mediciones-pantalla-compartida.md`). Si el túnel ya no satura, no compensa.

### Impacto bajo

#### T9 · Evaluado y descartado por ahora — AV1 y SVC (L1T3/L3T3)
- **AV1:** ni la RX 6600 ni la Deck lo codifican. Por software (libaom/SVT) a 1080p60 cuesta
  varios núcleos: descartado. Revisarlo si alguien tiene RDNA3, Arc o RTX 40.
- **SVC:**
  - Con H.264, LiveKit no usa capas temporales para cambiar de calidad, y el *wrapper* VAAPI no
    genera capas temporales.
  - Con VP9/AV1 SVC haría falta un codificador por software.
  - Simulcast con dynacast (T1) da el mismo ahorro práctico (no se codifica lo que nadie mira).
- **Web:** la pantalla compartida desde el navegador ya tiene capas h360/h720 y dynacast. Con
  VP9 SVC se ahorraría subida, pero con más CPU; no compensa.

#### T10 · bajo · bajo · bajo · Comprobado — asignaciones y bloqueos en el camino de audio en tiempo real
- `audio.rs:1712`: un `Vec<i16>` nuevo cada 10 ms dentro del callback de cpal
  (`staged.drain(..).collect()`). Lo mismo en `system_audio.rs:271`.
- `mixer.rs:394-410`: `entry(participant_id.to_string())` crea un `String` en cada bloque recibido,
  con el `Mutex` del mezclador tomado. Ese `Mutex` lo comparte el callback de salida
  (`mix_into`), así que el nivelado de voz (`SpeechAgc`, `sqrt`) se hace con el cerrojo tomado:
  hay riesgo de inversión de prioridad y de *xrun*.
- `system_audio.rs:567`: `output_since` asigna un `Vec` cada 10 ms (`aec.rs` ya usa
  `output_since_into`).
- **Arreglo:** búferes reciclados, `get_mut(&str)` antes de insertar, y procesar fuera del cerrojo
  (copiar, soltar, nivelar, volver a tomar).
- **Cómo medirlo:** `xruns`/`underruns` en una llamada larga con 4 o más personas. Probablemente no
  se note en el PC; en la Deck quizá sí.

#### T11 · bajo · bajo · bajo · Comprobado — despertares periódicos evitables (batería: Deck y portátiles)
- `audio.rs:528-533,573`: el monitor de dispositivos duerme en bucles de 25 ms (40 despertares/s)
  para temporizadores de 300 ms a 30 s. Se puede usar `recv_timeout(250 ms)`.
- `system_audio.rs:1613-1620`: el *loopback* de Windows sin evento hace `sleep(10 ms)` (100/s).
  `WaitForSingleObject(…, 20)` en *process loopback*.
- `capture/linux.rs:642` y `system_audio_pipewire.rs:550,595`: `pw_loop.iterate(20-50 ms)`. Es
  aceptable.
- En reposo fuera de llamada la app está bien: medido hoy, ~0,8 % de CPU por *renderer* y 0 % el
  proceso GPU.

#### T12 · bajo · bajo · bajo · Comprobado — trabajo de más con el micro silenciado y en silencio
- `audio.rs:1683-1719`: con el micro silenciado siguen corriendo el remuestreo, el AEC (a
  propósito, para que no pierda la convergencia), la ganancia, el AGC sobre ceros y el envío de
  100 bloques/s. La publicación ya está silenciada (`publication.mute()`), así que se puede dejar
  el AEC y saltarse el AGC y el envío.
- `aec.rs:153-214`: el APM procesa la referencia y el micro aunque la referencia lleve segundos en
  silencio. Mantener `process_stream` (lo necesita el estimador de retardo) pero no copiar ni
  remuestrear la referencia cuando `ref_energy == 0`.
- `mixer.rs:540-633`: `mix_into` no tiene camino rápido cuando todo está en silencio o ensordecido,
  y estira (`read_stretched`) a participantes con ganancia 0.
- **Impacto:** de décimas a un par de puntos de un núcleo. Vale la pena solo junto con T10.

#### T13 · bajo · bajo · bajo · Comprobado — voces remotas decodificadas en estéreo
- `livekit_client.rs:1971-1975`: `NativeAudioStream::new(…, REMOTE_AUDIO_CHANNELS)`, con 2 canales
  para todo. Los micros remotos son mono: NetEq los duplica, el mezclador mezcla el doble y
  `aec.rs:110` vuelve a bajarlos a mono.
- **Arreglo:** pedir 1 canal para `TrackSource::Microphone` y 2 para `ScreenshareAudio`, con un
  mezclador que acepte los dos. Ahorro pequeño en CPU y RAM. Hacerlo solo si se toca el mezclador
  por T10.

#### T14 · bajo · bajo · bajo · Comprobado — vista previa propia por el SFU
- `VoiceStage.tsx:807-818`: quien emite desde el motor nativo ve su propia pantalla suscribiéndose a
  la capa `q` a través del SFU.
- Con T1, eso mantiene viva la capa `q` aunque nadie más mire, y si el emisor no usa el atajo local,
  gasta ~0,5 Mbps de bajada y de subida del túnel.
- **Arreglo opcional:** desuscribir la vista previa propia cuando la ventana está oculta o el
  mosaico no se ve (`adaptiveStream` ya pausa el mosaico; comprobar que con T1 la capa se apaga de
  verdad: `rid=q active=false`).

#### T15 · bajo · trivial · bajo · Comprobado — reproductor de la lista en segundo plano
- `App.tsx:253,270` y `styles.css:1914-1925`: `PlaylistPanel` se queda montado fuera de la pantalla
  (`left:-10000px`, 960x640) y su `<video>` sigue decodificando cuando se cambia de vista. Además
  hay un `setInterval` de 1 s.
- Es intencionado (para que la música siga), pero si el contenido es vídeo, se decodifica sin que
  nadie lo vea. Valorar un modo «solo audio» automático en segundo plano. Queda fuera del alcance
  de transmisión: solo se anota.

---

## Cambios en esta rama

- `feat(native): dynacast en el motor nativo (T1)`: `RoomOptions.dynacast = true`, con
  `DISCORD2_NO_DYNACAST=1` para desactivarlo, más un test. **No se ha compilado ni probado aquí**
  (no hay `cargo` en el host). Hay que construirlo con `scripts/build-linux-desktop.sh` y hacer la
  prueba de T1 antes de publicarlo.

## Bloques de trabajo propuestos

Cada bloque toca archivos distintos de los demás.

| Bloque | Hallazgos | Archivos | Esfuerzo | Necesita |
|---|---|---|---|---|
| **D: dynacast y reposo de captura** | T1 (probar lo hecho), T2, T14 | `livekit_client.rs` (*pump*), `capture/linux.rs`, `capture.rs` (WGC), `VoiceStage.tsx` (T14) | Medio | AppImage, prueba en el PC con 0 y 1 espectador y en la Deck; Windows para T2 en WGC |
| **K: copias de fotogramas** | T3 | `capture.rs`, `capture/linux.rs`, `livekit_client.rs` (`i420_buffer_from_frame`) | Medio | AppImage; medir `convert_ms`/`busy_pct` |
| **V: subida a VAAPI y perfil H.264** | T4, T5 | `vendor/webrtc-sys/src/vaapi/*`, `DISCORD2_PATCHES.md` | Bajo-medio | Build de webrtc-sys, **CI de Windows** (vaon12), prueba de receptores (Chrome, Firefox, Electron) |
| **L: latencia y tiempo real del audio** | T6, T10, T11, T12, T13 | `audio.rs`, `mixer.rs`, `system_audio.rs`, `aec.rs` | Medio | AppImage; prueba en la Deck y con Bluetooth |
| **S: audio de transmisiones a la vista** | T7 | `livekit_client.rs` (suscripción), `ipc.rs`, `VoiceStage.tsx`, `nativeBridge.ts` | Bajo | **Decisión del usuario** |
| **H: HEVC** | T8 | `vendor/webrtc-sys/src/vaapi/` (nuevo), `livekit_client.rs` (códec y respaldo), `voiceConfig.ts` | Grande | Solo tras medir D y V con 2-3 espectadores; CI de Windows |

Dependencias:
- T2 necesita T1, porque sin dynacast nunca hay «ninguna capa activa».
- D y K tocan los dos `livekit_client.rs` y `capture*.rs`: conviene hacerlos uno detrás del otro
  (D primero), o que K solo toque las funciones de conversión.
- V y K se complementan: el NV12 directo (T4, segundo paso) cambia el formato que produce K.
  Hacer primero el `I420ToNV12` de V, que es independiente.
- Los bloques que tocan `native-client/` necesitan AppImage (`publicar.sh`). Los que tocan
  webrtc-sys o el código de Windows necesitan además el CI de Windows: agruparlos para lanzarlo
  una sola vez.

## Cómo medir (resumen)

| Qué | Dónde mirar |
|---|---|
| Capas activas y bitrate por capa | `screen-share sender stats` (`rid`, `active`, `kbps`) y líneas `dynacast:` |
| Coste de la captura | `native capture stats` (`busy_pct`, `convert_ms_avg`, `bw_mbs`) |
| Coste del codificador | `encode_ms`, `enc_*` por capa; `radeontop` (VCN) |
| Latencia de recepción de voz | `Audio I/O stats kind="output"` (`period_ms`, `underruns`) y `Received audio stats` (`buffer_avg_ms`) más NetEq (`buffer_delay_ms`) |
| CPU del motor y de Electron | `top -b -d 5 -p <pids>` en reposo, en llamada, compartiendo sin espectadores y con uno |
| Perfil H.264 negociado | `codec=` del emisor, `decoderImplementation` del receptor (pastilla O4) |
