# Mediciones de la pantalla compartida nativa

Emisor: AppImage Electron en Fedora/KDE Wayland, RX 6600, H.264 VAAPI + libyuv.
Espectador: Chromium (navegador integrado, usuario "Alex", ensordecido), capa alta, tile grande.
Red: subida directa ~30 Mbps; a través del túnel gluetun/AirVPN (EE. UU.) ~12 Mbps, RTT ~170 ms.

## Cómo se mide

- **Emisor** (desde la rama `perf/screen-share-quality`, ampliado en el bloque O): el motor nativo
  escribe cada 5 s una línea `screen-share sender stats` por capa simulcast, con `capture_fps`,
  `encoded_fps`, `sent_fps`, `kbps`, `target_kbps`, `retrans_kbps`, `retrans_pkts`, `pacer_ms`,
  `bwe_kbps`, `rtt_ms`, `sfu_lost`, `sfu_loss_pct`, `sfu_jitter_ms`, `sfu_rtt_ms`, `transport`,
  `local_rtc`, `qp`, `encode_ms`, `limited_by` y `encoder`, además de una línea
  `screen-share publisher transport selected` cuando se elige o cambia el par ICE (`transport=udp|tcp`,
  `local_rtc=true|false`, `route=loopback|lan|remote|relay`). El log en archivo se escribe sin códigos
  ANSI cuando la salida no es una terminal.
  - `capture_fps` > `encoded_fps`: WebRTC descarta frames antes del codificador.
  - `kbps` muy por encima de `target_kbps`: el control de tasa del codificador se pasa del objetivo.
  - `pacer_ms` alto (decenas/cientos de ms) o `retrans_kbps` elevado: cola de envío o pérdidas en la
    subida (clave a través del túnel VPN).
  - `sfu_lost` / `sfu_loss_pct` / `sfu_jitter_ms`: pérdidas y jitter tal como los recibe el SFU
    (`remote-inbound-rtp`).
- **Espectador**: el frontend lee `track.getRTCStatsReport()` (`inbound-rtp` + `codec`), muestra en
  la pastilla resolución, fps, bitrate, códec/decodificador (`HW`/`SW`) y congelones, y escribe cada
  10 s una línea `[pantalla-stats]` en la consola de DevTools con `drop`, `freeze`, `total_freeze`,
  `jb` (`jitterBufferDelay / jitterBufferEmittedCount`), `lost`, `nack`, `pli`, `codec`, `dec` y
  `hw` (`powerEfficientDecoder`).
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

### Prueba de audio aislado por aplicación

En el selector de fuentes de Windows, elige la ventana y **Solo audio de esta
aplicación**. Este modo de WASAPI requiere Windows con compilación 20348 o
posterior. El motor captura el proceso dueño de la ventana
y sus hijos. Dos ventanas del mismo proceso pueden emitir por la misma pista.
Un reproductor externo al árbol de procesos queda fuera de la captura.

Con dos participantes, reproduce el juego y música en otro programa mientras
alguien habla. En la pista de la transmisión se debe oír el juego. La música
de la otra aplicación y las voces de la llamada deben quedar fuera. Repite con
el juego silenciado para comprobar que los otros sonidos siguen fuera.

Para verificar el fallo sin convertir la prueba en una captura general, elige
la ventana de Discord 2 con audio de aplicación. El motor debe avisar y
seguir con solo video. Si se pierde el proceso de otra aplicación mientras
su video sigue disponible, la pista aislada se retira y aparece el mismo aviso.
En el registro, `WindowsApplicationLoopback` identifica la captura aislada.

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

### Windows: descarte antes de la lectura de GPU y textura reutilizable

La captura de Windows usa ahora directamente el callback de Windows Graphics
Capture (`native-client/src/capture/windows.rs`). `FramePacer` admite los
fotogramas a la frecuencia seleccionada antes de `CopyResource` y `Map`.
Cada sesión reutiliza una textura auxiliar D3D11 de lectura hasta que cambian
las dimensiones, el formato o el dispositivo. El fotograma admitido se copia
a RAM en BGRA, sin relleno de filas, y se entrega al conversor libyuv mediante
`LatestSlot`. Se sigue leyendo a la frecuencia seleccionada durante el reposo
del conversor para disponer del último fotograma al volver un espectador.

Ejemplo teórico con una pantalla que entrega 144 fps a 1080p y una transmisión
a 60 fps: la primera fase reduce la lectura a aproximadamente 475 MiB/s de
píxeles BGRA en lugar de 1.139 MiB/s (un 58 % menos). El ahorro real depende
de los fotogramas que entregue WGC.

Para verificarlo en Windows 10 y 11, compartir primero un monitor y luego una
ventana en movimiento a 30 y 60 fps, redimensionar la ventana, minimizarla y
restaurarla. Comparar con la versión anterior usando el mismo equipo, resolución,
codificador, contenido y espectador.

- `readback_fps` debe acercarse como máximo a `target_fps`; en una pantalla de
  alta frecuencia, `paced_out` indica las lecturas evitadas.
- `readback_mib_s` contabiliza los píxeles BGRA empaquetados que llegaron a RAM;
  `readback_ms_avg` mide el tiempo medio de lectura, incluida la espera de GPU.
- `staging_allocations` cuenta las texturas auxiliares creadas en cada intervalo
  de 5 s. En una sesión estable debería ser 0 tras la primera asignación.
  Un cambio de tamaño puede provocar nuevas asignaciones.
- Contrastar los fps enviados, la latencia, el CPU y la RAM del motor y comprobar
  que la imagen, el encuadre, el cursor y el control autorizado del borde se
  conservan. El test `staging_texture_is_reused_and_remapped_after_resize` de la
  biblioteca vendorizada comprueba textura, contenido y redimensionado en un
  equipo con D3D11, y requiere ejecución explícita de los tests ignorados.

### Windows: conversión y escalado mediante el procesador de vídeo D3D11

La segunda fase comprueba en el dispositivo de captura WGC si el controlador
admite la conversión de BGRA a NV12 BT.601 de rango limitado. Se escala a la
resolución seleccionada (incluido el límite dinámico por ancho de banda) antes
de leer los píxeles en RAM. Intel, AMD y NVIDIA usan la misma API y la elección
depende de las capacidades del dispositivo, sin listas de modelos.

Se reutilizan el procesador, la textura NV12 de salida y su textura de lectura.
Se vuelven a crear cuando cambia la resolución de entrada o salida. Si la
superficie de captura no admite una vista de vídeo, se usa una copia auxiliar
dentro del mismo dispositivo D3D11. La CPU solo separa los canales U y V de
NV12 y copia el plano Y para entregar I420 a WebRTC. El codificador se elige
como hasta ahora. Durante el reposo se conserva el fotograma más reciente
convertido por GPU y se detiene su paso al codificador.

Si falla cualquiera de las operaciones de vídeo D3D11, el mismo fotograma se
procesa por la ruta BGRA/libyuv de la primera fase y esta se conserva durante
esa transmisión. `DISCORD2_WGC_GPU_CONVERSION=0` permite forzar la ruta CPU
para comparar el rendimiento.

Una lectura 1080p60 NV12 supone unos 178 MiB/s de píxeles empaquetados frente
a 475 MiB/s BGRA, una reducción teórica del 62,5 %. Al transmitir 1080p desde
un monitor 1440p, el escalado previo reduce además la resolución leída. El
paso entre RAM y el codificador todavía existe.

En Windows 10 y 11 probar monitor y ventana, perfiles de 30/60 fps, cambio
de tamaño y adaptación de resolución. Comparar colores de barras, texto y
vídeo, fps y CPU/RAM con el modo CPU forzado. En `native capture stats`:

- `gpu_readback_fps` próximo a `readback_fps` confirma la ruta NV12 de GPU.
- `readback_mib_s` debe bajar según la resolución NV12 de salida. La medida
  `readback_ms_avg` incluye el procesamiento de vídeo y la espera de GPU.
- `staging_allocations` incluye la creación de la textura de lectura NV12;
  debe estabilizarse a cero si se mantienen las resoluciones.
- `WGC GPU conversion unavailable` indica una caída a CPU. El test ignorado
  `gpu_conversion_preserves_color_scales_and_reuses_textures` utiliza texturas
  sintéticas y comprueba colores, escalado y reutilización en hardware real.

Prueba local independiente de las llamadas D3D11 (Windows 10, Intel HD 630
y NVIDIA GTX 1050): ambas GPU anunciaron la conversión exacta y procesaron
negro, rojo, verde y blanco a tres combinaciones de tamaño de entrada y salida.
Se comprobó la lectura NV12 con paso de fila alineado (64 bytes en Intel,
128 en NVIDIA). El blanco resultó Y=237 en Intel y Y=235 en NVIDIA, dentro
del margen de cuatro niveles de la prueba sintética respecto de libyuv.
Queda pendiente la ejecución del test Rust en el entorno MSVC completo y una
llamada real para medir CPU, RAM y fps.

### Windows: superficies NV12 directamente a Media Foundation (fase 3.1)

Cuando el codificador que se seleccionó es Media Foundation, WGC puede conservar
la salida NV12 de la fase anterior en D3D11. Se entrega mediante `kNative` de
WebRTC y se usa `IMFDXGIDeviceManager` con el mismo dispositivo de captura.
La búsqueda del MFT DXGI se restringe al LUID de ese adaptador y exige
`MF_SA_D3D11_AWARE`. Cada muestra se crea con `MFCreateDXGISurfaceBuffer` e
`IMFTrackedSample`. La textura permanece ocupada hasta que el MFT libera la
muestra. El pool se limita a 16 superficies por tamaño y descarta fotogramas
si todas están en uso. El fotograma de repetición estático conserva su
referencia, y los cambios de resolución no destruyen superficies todavía usadas.

El escalado NV12 de las capas simulcast se efectúa en D3D11 si el controlador
admite la transformación. El adaptador de WebRTC también puede escalar una
superficie completa en GPU. Los recortes reales y la vista previa BMP pueden
requerir lectura a CPU, igual que cualquier codificador que pida I420. Si el
MFT rechaza las superficies, se reabre el codificador de memoria con un
fotograma clave y se continúa la transmisión. En la fase 3.1, NVENC y vaon12
conservaron sus rutas anteriores.

`DISCORD2_WGC_GPU_DIRECT=0` desactiva el transporte directo, dejando activa la segunda
fase salvo que se desactive también la conversión GPU. Para probarla en un
equipo que selecciona NVENC o vaon12 por prioridad, iniciar el motor con
`DISCORD2_VIDEO_ENCODER=media-foundation`. El selector conserva la prioridad
automática habitual si no se solicita este modo o no hay un MFT utilizable.
En una llamada real:

- `dxgi_fps` en `native capture stats` indica fotogramas enviados desde la
  captura mediante texturas nativas. `dxgi_pool_full` cuenta descartes por
  contrapresión y las métricas de readback de la captura deberían acercarse
  a cero en la ruta directa. Estas métricas no incluyen lecturas solicitadas
  después por WebRTC, vistas previas o fallbacks del codificador.
- `Media Foundation H264 DXGI (...) accepted a GPU NV12 surface` confirma que
  el MFT aceptó una muestra DXGI. Comparar `encoded_fps`, bitrate, capas activas,
  CPU, memoria y vídeo recibido con la segunda fase forzada.
- `Media Foundation DXGI unavailable` indica que el MFT volvió a NV12 en
  memoria. `WGC DXGI transport unavailable` indica la vuelta a la fase 2 en
  la captura. El nombre del codificador en las estadísticas distingue DXGI
  de Media Foundation con memoria. Probar además iniciar/detener, reanudar
  espectadores, cambios de tamaño y bitrate y clientes en Windows 10 y 11.

La prueba local independiente de las API en Windows 10 verificó un MFT
Intel HD 630 con superficies NV12 DXGI de 640×360: 64 muestras enviadas,
60 fotogramas H.264 recibidos y 64 muestras liberadas tras cerrar el flujo.
También se verificó el escalado NV12 en ese dispositivo con tres combinaciones
de tamaño y cuatro colores, sin diferencias respecto a los valores de entrada.
El adaptador NVIDIA GTX 1050 no ofreció un MFT D3D11-aware utilizable en esa
prueba. Se conserva la ruta alternativa para dicho caso. Estas comprobaciones
no sustituyen una llamada real con el motor completo.

### Windows: superficies NV12 para NVENC Direct3D 11 (fase 3.2.1)

El codificador H.264 NVIDIA acepta ahora los fotogramas `kNative` producidos
por WGC. Si pertenecen a un dispositivo NVIDIA, abre una sesión NVENC DirectX
sobre **ese mismo dispositivo D3D11**. Las texturas NV12 de entrada son recursos
GPU-only registrados y reutilizados por NVENC. La copia entre la superficie de
captura y la ranura de entrada se realiza con `CopyResource` en la GPU. NVENC
recupera la ranura después de codificar y desmapearla; no hay descarga de
píxeles a RAM. Las capas de simulcast pueden escalar mediante `DxgiScaler`.

Se mantienen la configuración de H.264, la petición de fotogramas clave y el
control dinámico de bitrate/fps. La sesión D3D11 se inicializa sin lookahead ni
fotogramas B para que cada paquete corresponda al fotograma entregado. Si la
creación del dispositivo, el escalado, la entrada GPU o una actualización de
bitrate falla, se conserva o reabre la sesión NVENC CUDA, se fuerza un IDR al
reabrir y se usa la ruta de memoria anterior. La captura también vuelve a la
lectura NV12 cuando el dispositivo de origen no es NVIDIA. Si el escalado falla
solo para una capa, las otras pueden conservar las texturas nativas.

`DISCORD2_VIDEO_ENCODER=nvenc` permite elegir explícitamente NVENC si está
disponible para comparar con la ruta automática habitual. Con
`DISCORD2_WGC_GPU_DIRECT=0` se fuerza el transporte anterior. En el registro:

- `NVIDIA H264 NVENC D3D11 encoded a GPU NV12 surface` confirma la codificación
  directa y `NVIDIA H264 NVENC D3D11` identifica la implementación.
- `dxgi_fps` en `native capture stats` refleja la entrega de texturas de captura.
  `readback_mib_s` debe acercarse a 0 si funciona la ruta GPU. La vista previa
  BMP y las conversiones solicitadas por WebRTC pueden generar lecturas aparte.
- `NVENC D3D11 capture adapter is not NVIDIA; using CUDA upload` indica que
  la captura está en otro adaptador. `NVENC D3D11 unavailable` indica un fallo
  al activar o utilizar la sesión DirectX y el respaldo CUDA.

En la fase 3.2.1 se utilizaba el adaptador predeterminado de Windows Graphics
Capture y, si no era NVIDIA, se mantenía la ruta CUDA.
La prueba aislada `nvenc_d3d11_test.cc` crea expresamente un dispositivo
NVIDIA y verifica la codificación, el escalado de capa y la reconfiguración de
bitrate.

Prueba local en Windows 10 con GTX 1050: se codificaron los 120 fotogramas
NV12 a 720p60 y los 60 escalados a 360p60, sin paquetes pendientes al finalizar.
Se rechazó una textura de otro dispositivo D3D11 antes de copiarla. FFprobe
confirmó los 120 fotogramas H.264 (2 I y 118 P). El respaldo CUDA también
produjo y permitió decodificar los 180 fotogramas esperados. Queda pendiente
comprobar una llamada real con el motor completo en Windows 10 y 11.

### Windows: selección coordinada de GPU (fase 3.2.2)

En equipos híbridos, el motor intenta crear el dispositivo WGC en el mismo
adaptador que superó la prueba de H.264 de NVENC o Media Foundation (si su MFT
admite D3D11). NVENC ordena los dispositivos CUDA por su LUID de DXGI, siguiendo
`DISCORD2_ENCODER_GPU` y `DISCORD2_VAAPI_ADAPTER_LUIDS`, y prueba H.264 en cada
candidato hasta encontrar uno compatible. Su contexto CUDA de respaldo utiliza
el mismo dispositivo que superó la prueba. La enumeración DXGI también funciona
en sistemas sin `IDXGIFactory6` mediante `IDXGIFactory1`.

Si falla el inicio en el adaptador preferido o en tres segundos no llega una
primera textura GPU válida, se cierra esa sesión y se reintenta la misma fuente
con el adaptador predeterminado. Las rutas NV12/BGRA de lectura y CUDA/MF de
respaldo siguen disponibles. Windows puede realizar una copia interna entre
adaptadores según el compositor y la conexión física del monitor. Las texturas
D3D11 normales no se comparten directamente entre distintas GPU.

Para comparar, `DISCORD2_WGC_GPU_ADAPTER=default` mantiene la selección de WGC
anterior, incluso con el transporte GPU activado. Las variables
`DISCORD2_WGC_GPU_DIRECT=0` y `DISCORD2_WGC_GPU_CONVERSION=0` también desactivan
la selección coordinada. Los LUID se obtienen por arranque y no deben guardarse
como preferencias permanentes. En los logs, comparar:

- `NVENC H.264 selected CUDA ordinal` y `WGC preferred encoder adapter` con
  el LUID de `WGC capture GPU selected`.
- `Preferred WGC adapter ... retrying on the default adapter` indica recuperación
  automática. Revisar el último LUID de captura y las estadísticas de codificación.
- `dxgi_fps`, `readback_mib_s`, `encoded_fps`, CPU y RAM durante la misma captura
  con y sin selección coordinada.

Validación pendiente con el motor completo: Windows 10 y 11 con Intel+NVIDIA,
AMD+NVIDIA, Intel+AMD, dos NVIDIA y una sola GPU. Compartir pantalla en cada
monitor y una ventana en movimiento; comprobar cambios de tamaño, cerrar y
reiniciar la captura, y comparar los logs y el rendimiento durante una llamada.

### Windows: reutilización de memoria de respaldo (fase 3.3)

Cuando WebRTC solicita `ToI420()` de una textura NV12 nativa (por ejemplo, por
un codificador de respaldo), se reutiliza una textura D3D11 de lectura por
pool, dispositivo y tamaño. Se crea bajo demanda y se desmapea tras cada
lectura. Las llamadas concurrentes se serializan en esa caché. Se reutilizan
hasta cuatro búferes I420 mediante `VideoFrameBufferPool` de WebRTC cuando
ningún consumidor conserva una referencia. Si están ocupados, se usa un
búfer temporal para preservar el fotograma. Al cambiar de tamaño/dispositivo,
los fotogramas antiguos conservan sus recursos hasta que dejan de usarlos.
NVENC y Media Foundation también reutilizan el búfer de escalado I420 de cada
codificador mientras dure su configuración.

En WGC, las lecturas NV12 y BGRA mantienen hasta dos asignaciones de RAM
libres para reutilizar; cada una se devuelve al terminar de convertir, descartar
o reemplazar su fotograma en el buzón. Al cambiar las dimensiones o el formato,
las asignaciones antiguas se liberan cuando termina el último usuario. La
ruta directa GPU no requiere estas asignaciones de píxeles.

El bloqueo de `Map` sigue siendo necesario cuando un consumidor necesita los
píxeles en RAM. La mejora evita creación recurrente de texturas y asignaciones,
sin cambiar resolución, calidad ni ritmo de captura. En el log del motor:

- `DXGI fallback staging allocated` debe aparecer una vez por caché activa
  cuando empieza la lectura de respaldo, salvo fallos o cambio de tamaño/GPU.
- `DXGI fallback readback totals` aparece al liberar la caché, con `readbacks`,
  `staging_allocations` y `uncached_i420` (asignaciones temporales si los cuatro
  buffers estaban ocupados).
- `native capture stats` continúa contando las lecturas WGC y el ritmo de vídeo.
  Las lecturas bajo demanda de WebRTC quedan reflejadas en el total DXGI anterior.

Comparar una llamada real en Windows 10/11 con resolución y fuente idénticas,
incluyendo una transmisión con respaldo CPU/NV12, cambios de tamaño de ventana
y varios niveles simulcast. Medir CPU, memoria y fps del codificador sin asumir
un porcentaje de mejora antes de medir. Las pruebas de regresión cubren
reutilización de las asignaciones WGC y liberación al cambiar el tamaño. La
prueba `native-client/vendor/webrtc-sys/test/dxgi_readback_test.cc` comprueba
los píxeles de varias texturas, lectores simultáneos, saturación de búferes y
el ciclo de vida al cambiar de tamaño/dispositivo.

Comprobaciones locales de la fase 3.3: las dos pruebas aisladas de reutilización
de búferes WGC pasaron. Una prueba D3D11 independiente confirmó que las
texturas del mismo dispositivo/tamaño comparten caché, que se crea otra al
redimensionar o cambiar de dispositivo y que la anterior se libera al entregar
su última superficie. Quedan pendientes la prueba que enlaza WebRTC y las
mediciones de una llamada real con el motor completo.

### Windows: miniatura local con escalado GPU (fase 3.4)

La miniatura BMP es el respaldo para la interfaz si no puede recibir el vídeo
mediante su sesión espectadora WebRTC. Se mantiene el evento
`screen_preview_frame`, el ancho máximo de 360 px y el intervalo de solicitud
de 250 ms. El vídeo principal conserva su resolución, fps y codificadores.

En Windows, `native-screen-preview` recibe las imágenes solicitadas mediante
un buzón de un solo fotograma (se reemplaza la anterior si sigue pendiente).
El envío de vídeo a LiveKit continúa mientras se prepara la miniatura. El
`DxgiPreviewReader` tiene su propio escalador D3D11 y caché de lectura/I420.
Si el fotograma está en GPU, reduce primero la textura NV12 a dimensiones
pares y lee solo la miniatura. Conserva las dimensiones BMP originales incluso
con relaciones de aspecto que producen una altura impar. El BMP lee los
planos directamente con sus strides reales sin repaquetar los planos completos.

Si el escalador o la lectura de la miniatura GPU falla, se lee la textura
original con una caché independiente y se reduce por CPU. El fotograma del
codificador sigue disponible y su transporte directo sigue activo. Las
capturas que ya están en RAM generan la miniatura desde sus planos I420. Si
la lectura de respaldo falla también, se omite esa miniatura. Al parar la
transmisión se cierra el buzón y desaparece el receptor de resultados, junto
con la tarea activa que publica los eventos.

Diagnóstico y comparación A/B:

- `DISCORD2_WGC_GPU_PREVIEW=0` fuerza la lectura de la imagen original para
  la miniatura CPU sin cambiar la ruta del codificador.
- `DXGI preview GPU scaled 1920x1080 to 360x202` confirma la reducción en GPU.
  `DXGI preview staging allocated` registra las dimensiones de lectura.
- `DXGI preview GPU unavailable; using CPU preview readback` indica uso del
  respaldo. Los totales de lectura incluyen `packed_bytes` (NV12 empaquetado,
  sin el posible relleno del stride D3D11).
- En 1080p, una lectura NV12 empaquetada pasa teóricamente de 3.110.400 a
  109.080 bytes por miniatura de 360×202. Comparar CPU/RAM, fps del juego y
  vídeo recibido en condiciones iguales con la miniatura de respaldo activa.

Comprobaciones locales: pasaron tres pruebas BMP aisladas en Rust (dimensiones,
relación de aspecto, strides y datos truncados). El escalador D3D11 real produjo
una textura NV12 de 360×202 desde 1920×1080 y conservó los valores Y/U/V y la
reutilización de la textura. Queda pendiente ejecutar el lector integrado con
WebRTC y comprobar una llamada completa en Windows 10 y 11. La prueba
`dxgi_readback_test.cc` cubre también la miniatura GPU/CPU, su caché separada y
los cambios de dimensiones/dispositivo.

Dos pruebas adicionales del *worker* y del envío de resultados pasaron con
fotogramas CPU en un programa aislado con Tokio local (1.54.2) y un emisor
de prueba, sin WebRTC. Comprueban que se entrega la imagen aunque no lleguen
más fotogramas y que el *worker* se cierra al cancelar el envío de vídeo.

### Windows: conservar NV12 hasta VAOn12 (fase 3.5.1)

Cuando el codificador de pantalla seleccionado es VAAPI/VAOn12 y WGC convierte
el fotograma a NV12 en la GPU, la lectura empaquetada se copia una sola vez a
un `NV12Buffer` de WebRTC. El búfer de lectura de WGC vuelve a su pool tras la
copia. La captura, el envío y las repeticiones de imágenes estáticas comparten
el búfer inmutable de WebRTC; no se separan los canales U/V en tres planos I420.
La adaptación de tamaño y las capas simulcast pueden escalar NV12 mediante
el `Scale` del propio búfer de WebRTC.

El codificador VAAPI de Windows acepta ambos formatos, anunciando NV12 como
preferente. Pasa los planos Y y UV y sus strides reales a `Encode` con
`VA_FOURCC_NV12`. Si la imagen de superficie del driver también es NV12, se
copian los dos planos sin intercalar el croma otra vez. Cuando el driver
expone una imagen planar I420/YV12, `CopyToImage` hace solo la conversión
necesaria para esa imagen. La ruta BGRA/I420 y la conversión `ToI420()` para
cualquier otro formato siguen disponibles. Los demás codificadores conservan
sus rutas de captura y pueden convertir NV12 a I420 si WebRTC recurre a ellos.
La miniatura local de la fase 3.4 lee Y/UV intercalados con sus strides, sin
desempaquetar el fotograma completo cuando ya está en RAM.

Esta fase mantiene la transferencia de lectura D3D11→RAM y la carga a VAOn12;
elimina la separación UV de Rust, la copia intermedia a I420 y la intercalación
redundante al cargar una imagen NV12. El volumen de transferencia de la GPU
depende de la ruta del driver y la resolución; la interoperabilidad D3D12
directa pertenece a la fase 3.5.2.

Diagnóstico:

- `DISCORD2_VAON12_NV12=0` fuerza la ruta anterior I420 para comparar con
  la misma fuente, resolución, fps, bitrate y adaptador.
- `WGC preserving NV12 for VAOn12` confirma la entrega NV12 desde captura.
- `VAOn12 NV12 input` y `VAOn12 I420 input` identifican el formato recibido
  por cada capa. `VAOn12 NV12 upload into NV12` confirma la copia de dos planos,
  mientras que `I420`/`YV12` en esa línea indica conversión para el driver.
- `VAOn12 input totals` registra los fotogramas codificados por formato al
  cerrar o reiniciar un codificador. Comparar los totales de todas las capas,
  las líneas de estadísticas, CPU, RAM, fps y vídeo recibido en Windows 10 y
  11, idealmente con Intel, AMD y NVIDIA. Revisar también una fuente que usa
  la lectura BGRA de respaldo y la vista previa sin una sesión espectadora.

Comprobaciones locales: pasaron tres pruebas independientes de distribución
NV12/I420 y miniatura con UV intercalados y strides distintos, incluyendo
datos inválidos. La captura y la ruta Rust de publicación/miniatura superaron
un `cargo check --tests` aislado en Windows con las declaraciones Rust reales
de libwebrtc y webrtc-sys, sin enlazar WebRTC ni VAOn12. Se amplió la prueba
`surface_upload_test.cpp` para verificar NV12 con pitches distintos, salida
planar I420/YV12 y tamaños pequeños o impares. Queda pendiente ejecutar esa
prueba con libva/libyuv y medir una transmisión con el motor completo.

### Windows: prueba aislada de interoperabilidad VAOn12 (fase 3.5.2.1)

`native-client/vendor/webrtc-sys/test/vaon12_d3d11_interop_test.cc` prueba el
contrato de la futura ruta directa con el paquete NuGet fijado en
`.github/workflows/build-native-client.yml` (1.0.2). Recorre los adaptadores
físicos de DXGI y crea D3D11, D3D12 y el display VA con el mismo LUID. El
programa usa una textura NV12 D3D12 en un heap compartido de tipo `DEFAULT`,
abierta en D3D11 con `OpenSharedResource1` e importada en VAOn12 con
`VA_SURFACE_ATTRIB_MEM_TYPE_NTHANDLE`.

El procesador de vídeo D3D11 genera ocho fotogramas alternando dos colores
y convierte BGRA a NV12 en la GPU. `CopyResource` copia NV12 a la textura
compartida. Una fence D3D12 abierta en D3D11 confirma que la escritura terminó
antes de `vaBeginPicture`; `vaSyncSurface` (o `vaSyncSurface2` cuando está
disponible) y la lectura del bitstream permiten reutilizar la textura después
de cada codificación. La prueba no usa texturas staging, `vaPutImage` ni
`vaMapBuffer` sobre una imagen sin comprimir. Solo lee el H.264 comprimido.
Comprueba también las dimensiones y el formato de la textura abierta.
Si el driver no anuncia un perfil H.264 con CQP, prueba la misma superficie
como entrada del procesador de vídeo VA y sincroniza la superficie de salida
antes de reutilizarla. Este recorrido confirma la aceptación y el uso de la
textura compartida por las API de VAOn12; se marca como `PARTIAL` porque no
produce H.264 ni permite comprobar los colores decodificados.

Para reproducirla en Windows 10 u 11, desde PowerShell con las herramientas
de Visual Studio x64 y el SDK de Windows disponibles, usar los encabezados,
bibliotecas y DLL del mismo paquete NuGet del workflow:

```powershell
$va = $env:DISCORD2_LIBVA_WIN32_DIR
$src = (Resolve-Path 'native-client/vendor/webrtc-sys/test/vaon12_d3d11_interop_test.cc').Path
$shared = (Resolve-Path 'native-client/vendor/webrtc-sys/src/vaapi/vaon12_shared_input.cpp').Path
$out = Join-Path $env:TEMP 'd2-vaon12-interop'
New-Item -ItemType Directory -Force $out | Out-Null
Push-Location $out
try {
    & cl /nologo /EHsc /std:c++20 /DNOMINMAX "/I$va\include" $src $shared /link "/LIBPATH:$va\lib" d3d11.lib d3d12.lib dxgi.lib va.lib va_win32.lib /OUT:vaon12-interop.exe
    if ($LASTEXITCODE -ne 0) { throw 'Error al compilar la prueba' }
    Copy-Item "$va\bin\*.dll" .
    .\vaon12-interop.exe interop
    $result = $LASTEXITCODE
} finally { Pop-Location }
```

La prueba escribe `interop-<índice-adaptador>.h264`. El código 0 indica que
se obtuvo un bitstream de ocho fotogramas en al menos un adaptador sin fallos
en los demás; 77 indica que ninguno pudo probar H.264 CQP (aunque los
procesadores de vídeo VA disponibles aceptaron y procesaron las texturas);
1 identifica un fallo de interoperabilidad o codificación. La salida incluye el LUID y el
paso exacto si una API devuelve error. Para confirmar que las dos imágenes
llegaron completas al codificador, decodificar cada archivo con FFmpeg:

```powershell
ffmpeg -v info -xerror -i "$out\interop-0.h264" -vf 'signalstats,metadata=print' -f null NUL
```

Debe haber ocho fotogramas a 1280×720, con YAVG alternando aproximadamente
63 y 184, UAVG alto/bajo y VAVG bajo/alto. Los valores pueden variar con
la conversión de espacio de color y la cuantización H.264. Un bitstream
válido con fotogramas repetidos o croma incorrecto sigue siendo un fallo.

Comprobación local en Windows 10 22H2 (compilación 19045.6466) con los
encabezados, las bibliotecas y las DLL reales de NuGet 1.0.2 (SHA256
verificado) y Zig 0.13.0:

| Adaptador | NV12 compartido D3D11/D3D12 y fence | Importación en VAOn12 | Procesamiento VA | H.264 VA |
|---|---|---|---|---|
| Intel HD Graphics 630 | Correcto | Correcto | 8 fotogramas | Sin entrypoint de codificación |
| NVIDIA GeForce GTX 1050 | Correcto | Correcto | 8 fotogramas | Sin entrypoint de codificación |

Ambos adaptadores anunciaron `ExtendedNV12SharedTextureSupported=1` y el
driver de VA fue Mesa Gallium 23.3.0-devel, VA-API 1.19. La prueba terminó
con código 77, dos resultados parciales y cero errores de API. Queda por
validar el bitstream y los colores con una GPU que anuncie H.264 por VAOn12,
además de repetir las pruebas en Windows 11 y en AMD. Estos resultados no
constituyen una medición del ahorro de CPU/RAM en una llamada real.

Esta prueba valida el intercambio dentro de un mismo adaptador y la
codificación secuencial cuando está disponible. La selección de ruta de producción, las capas
simulcast y la reutilización en paralelo pertenecen a la fase 3.5.2.2.

### Windows: entrada directa experimental de VAOn12 (fase 3.5.2.2)

La ruta VAOn12 habitual sigue siendo NV12 por RAM (fase 3.5.1). Para probar
la entrada nativa, arrancar la aplicación de escritorio desde un entorno con
`DISCORD2_VAON12_DIRECT=1`. El selector existente prioriza VAAPI cuando está
disponible; confirmar `backend=Vaapi` en `Screen-share encoder selected`. Esta opción
solo actúa cuando se encuentra un codificador H.264 por VAOn12 con LUID
conocido. Se respetan también `DISCORD2_VAON12_NV12=0`,
`DISCORD2_WGC_GPU_DIRECT=0` y `DISCORD2_WGC_GPU_CONVERSION=0`, que desactivan
la ruta experimental. Quitar la variable o ponerla en `0` vuelve al modo
normal al reiniciar la aplicación.

Cada codificador de capa mantiene una textura NV12 compartida D3D12 e
importada en el contexto VA. El dispositivo D3D11 de captura debe pertenecer
al mismo LUID; si hay dos GPU, WGC intenta usar la GPU elegida por el
codificador. El escalador DXGI prepara las dimensiones de cada capa antes
de copiar en GPU. Si la superficie H.264 requiere relleno hasta múltiplos de
16, se inicializa el margen en NV12 y se copia el rectángulo visible, también
en GPU. La fence confirma la escritura antes de que VA lea la textura y la
sincronización VA confirma la codificación antes de reutilizarla. No se
mapean los píxeles del fotograma en esta ruta, aunque la miniatura opcional
puede efectuar su propia lectura reducida.

Si el LUID difiere, falla la importación, la copia o el escalado, se abandona
la ruta directa y la captura vuelve a entregar NV12 por RAM. El fotograma
nativo que ya estaba en vuelo puede leerse como NV12 usando el staging
reutilizable. Si falla una codificación directa, se libera el contexto antes
de intentar de nuevo con el contexto de memoria, usando las tasas actuales
y un IDR nuevo. Si tampoco se puede inicializar VA, se permite a WebRTC
recurrir a su codificador de respaldo. No se permite compartir texturas
entre adaptadores distintos por esta ruta.

Diagnóstico en `native-client.log`:

- `VAOn12 direct GPU NV12 encoded` confirma la primera codificación de cada capa.
- `VAOn12 input totals` incluye `dxgi_frames`, `nv12_frames` e `i420_frames`.
- `VAOn12 direct import unavailable`, `VAOn12 direct copy unavailable`,
  `VAOn12 direct encode failed` y `VAOn12 direct unavailable; reverting to NV12 readback`
  permiten localizar las transiciones al respaldo. Comparar con la misma
  transmisión sin la variable, revisando `native capture stats`, CPU, RAM, GPU,
  bitrate, resolución y vídeo recibido.

La prueba aislada de la fase 3.5.2.1 utiliza ahora el mismo código
`Vaon12SharedInput` que el motor. Compilar también con `/DD2_TEST_360P` para
probar 640×360 sobre una superficie de 640×368; comprueba además que el
adaptador externo se rechaza antes de copiar cuando hay dos GPU. En Windows
10 22H2 con el paquete VAOn12 1.0.2, Intel HD 630 y GTX 1050 procesaron ocho
fotogramas por adaptador en 720p y ocho en 360p (32 en total); se rechazó
correctamente el adaptador ajeno en ambas resoluciones. Los dos ensayos
devolvieron 77 porque ninguna GPU ofreció la codificación H.264 VA.
La comprobación de tipos Rust de captura y selección de GPU pasó en un
proyecto temporal con los enlaces Rust reales, sin enlazar el motor. El
envoltorio VA y la selección del display se comprobaron con los encabezados
VA reales y declaraciones auxiliares para logging y libyuv, sin WebRTC C++.
La codificación H.264 y la recuperación real en una llamada siguen pendientes
de una prueba del motor completo con una GPU VAOn12 compatible, así como las
mediciones en Windows 11 y AMD. Por eso la opción está desactivada por defecto.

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
   `Nvenc` = GPU NVIDIA (NVENC directo). En Windows, `Hardware` sin los dos
   anteriores = codificador H.264 de hardware de Media Foundation.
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
5. Desde 2.5.1 (GPU del codificador, prioridad y resolución adaptativa):
   - `GPU adapter (high-performance order)`: una línea por GPU al arrancar el motor (`index`, `name`,
     `vendor`, `luid`). En el portátil híbrido se espera la GTX 1050 con `index=0` y la Intel con `index=1`.
   - `H.264 encoder GPU candidates`: orden en que vaon12 prueba los adaptadores.
   - `Screen-share encoder GPU selected` (al empezar a compartir): `gpu`, `vendor`, `luid`. Si dice la
     Intel, la NVIDIA no ofrece codificación H.264 por D3D12 con ese controlador (Pascal puede no tenerla):
     probar a actualizar el controlador de NVIDIA. `none` = sin vaon12; con NVENC disponible se elige
     H.264 por NVIDIA y, si tampoco está disponible, VP8 por software.
     Para comparar: `DISCORD2_ENCODER_GPU=intel` / `nvidia` / `default` en el entorno del motor.
   - `Process priority class set (screen share active)` con `priority="below_normal"` al empezar y
     `normal` al parar. `DISCORD2_SHARE_PRIORITY=normal` lo desactiva para pruebas A/B.
   - `Screen-share resolution adapted to the available upload`: `from_height` → `to_height` con
     `budget_kbps` y `bwe_kbps`. Sin estas líneas la subida aguantó la resolución elegida.
   - En el Administrador de tareas (pestaña Rendimiento / Detalles con la columna «Motor de GPU»): el
     motor debería aparecer en la GPU 1 (`GPU 1 - Video Encode`) y no en la GPU 0 (Intel).
   - Overlay: con PresentMon (`PresentMon.exe -process_name DarkSoulsRemastered.exe`), la columna
     `PresentMode` debería decir `Hardware: Independent Flip` cuando el overlay no muestra nada; con el
     overlay visible encima pasa a `Composed: Flip` (DWM compone el juego: más latencia y menos fps).

### Por qué el juego bajaba de 60 a 30 fps (2.5.0) y qué cambió en 2.5.1

En el HP Pavilion Power 15 (Intel HD 630 = GPU 0, que maneja la pantalla; GTX 1050 = GPU 1, que
renderiza el juego) el motor usaba un 17 % de CPU y un 12 % de la GPU 0. La captura (WGC, `scap`) copia
cada fotograma a memoria del sistema y lo convertimos a I420 en CPU, así que no hay copias directas
entre GPU; pero vaon12 abría el **adaptador por defecto** (`vaGetDisplayWin32(nullptr)`), la Intel,
que además compone y presenta cada fotograma que la NVIDIA le pasa. Con el juego sincronizado a 60 Hz,
cualquier fotograma que se retrasa en la Intel cae al siguiente intervalo (60 → 30 fps).

- El codificador va ahora a la GPU de alto rendimiento (la del juego) si su controlador D3D12 ofrece
  H.264 (NVENC/AMF/Quick Sync por debajo); si no, a la siguiente, y al final a la de por defecto
  (`native-client/src/gpu.rs`, parche 8 de `vendor/webrtc-sys/DISCORD2_PATCHES.md`).
- Mientras se comparte, el proceso baja a prioridad «por debajo de lo normal» y los hilos de audio
  se registran en MMCSS «Pro Audio» (la voz no se resiente).
- Lo que no se puede evitar con `scap`: la captura WGC y su copia a CPU siguen en la GPU que compone
  el escritorio (la Intel), a la tasa de refresco del monitor (el ritmo de fps descarta el resto).

### H.264 por NVENC directo en Windows

El instalador de Windows compila también el codificador NVENC del motor. Se usa cuando
vaon12 no ofrece H.264 y el controlador de NVIDIA admite una sesión NVENC con H.264.
El SDK de CUDA solo se necesita al compilar. El instalador usa las DLL del controlador
de NVIDIA que ya están en Windows. Si el controlador no ofrece ninguna de las dos rutas
de hardware, el motor selecciona VP8 por CPU.

Desde la carpeta `resources/bin` de la app, comprueba la selección sin abrir una llamada:

```powershell
.\discord2-native-client.exe --probe-video-encoder
```

`codec=H264 backend=Nvenc` confirma disponibilidad y selección. Para comprobar la
codificación efectiva, comparte un juego o vídeo con un espectador y busca `NVIDIA H264
NVENC initialized` y `encoded_fps` mayor que cero con la implementación `NVIDIA H264 Encoder`
en `screen-share sender stats`. El campo `hardware=true` del resumen indica lo que se
solicitó, incluso si WebRTC acaba usando su respaldo por software.

### Media Foundation en Windows 10 y 11

Si vaon12 y NVENC no están disponibles, el motor busca transformaciones (MFT)
de codificación H.264 por hardware registradas por los controladores Intel, AMD
o NVIDIA. Se consulta cada adaptador según el orden de DXGI existente
(`DISCORD2_ENCODER_GPU`), con una búsqueda general al final. Se abre una sesión
NV12 → H.264 de 640×360 y se exige una muestra codificada para anunciar el
backend. Si faltan Media Foundation o controladores compatibles, se usa VP8
por CPU. Si falla un codificador de hardware después de negociar H.264, WebRTC
puede continuar con su respaldo H.264 por software.

Con el binario de Windows recién compilado, `--probe-video-encoder` puede
devolver `codec=H264 backend=Hardware`. Durante una transmisión real,
`screen-share sender stats` debe mostrar `Media Foundation H264 (<nombre del
MFT>)` y fotogramas codificados. Probar 720p30 y 1080p60, cambios de bitrate
por congestión, petición de fotograma clave al entrar otro espectador,
inicio/parada repetidos y equipos sin hardware de codificación. La primera
implementación mantiene la captura I420 de WebRTC y convierte a NV12 en RAM.
El SDK de Windows proporciona las interfaces de Media Foundation. En Windows N,
la disponibilidad de este backend depende de los componentes multimedia instalados.

Prueba local aislada en Windows 10 con Intel HD 630 + GTX 1050: el MFT de
NVIDIA rechazó la activación y se seleccionó Intel Quick Sync. El código
`mf_session.cpp` entregó 600 de 600 fotogramas NV12 a 1280×720, con frecuencia
configurada de 60 fps. El Intel HD 630 aceptaba actualizaciones de bitrate
sin aplicarlas. Se conserva la actualización directa para cambios pequeños y
se reabre el MFT para cambios sustanciales respecto a su bitrate de arranque
(−25 % o +50 %) o cuando el controlador rechaza la actualización. Se descartan
los metadatos pendientes de la sesión anterior y se fuerza un fotograma clave.
La prueba de 4 a 2 Mbps verificó que el caudal codificado se estabilizó cerca
del objetivo nuevo. FFmpeg decodificó los 600 fotogramas sin errores.
Falta validar el motor completo con
MSVC y una llamada real, además de probar AMD y Windows 11.

### Windows: consumo en segundo plano (etapa 5.2)

La ventana de Electron comunica tanto su visibilidad inicial como los cambios al
minimizar, ocultar en la bandeja y restaurar. En Windows, el frontend suspende
la recepción de vídeo de LiveKit y las vistas previas propias mientras la ventana
está oculta o la llamada está reducida a la barra compacta. Al regresar a la sala,
reanuda las suscripciones de vídeo que estaban activas y respeta las transmisiones
cerradas manualmente. El audio recibido, las publicaciones salientes, el overlay
y la sincronización de la playlist conservan su funcionamiento.

El RPC opcional `set_screen_preview_visible` controla las miniaturas de respaldo
del motor, sin modificar el ritmo de captura ni del codificador. Se suspenden
también el sondeo del medidor del micrófono y los temporizadores visuales de
reacciones mientras la ventana está oculta. El chat usa la visibilidad real para
conservar sus marcas de lectura y los contadores de mensajes pendientes.

Para medir la mejora en Windows 10 y 11, usar una llamada con otra persona que
comparta pantalla y audio. Comparar 60 s con la sala visible, 60 s minimizada y
60 s restaurada, tomando CPU, RAM, GPU Video Decode y tráfico recibido de Electron.
Repetir con la propia pantalla compartida y un espectador. Comprobar continuidad
de audio y vídeo desde el equipo espectador, así como la recuperación de las vistas
previas y los mensajes no leídos al restaurar. No hay aún mediciones de ahorro
obtenidas con el instalador de esta etapa.

### Windows: carga inicial de módulos (etapa 5.3)

El cliente web carga la sala de voz (incluido LiveKit), la playlist, el cine,
el navegador compartido y la configuración al abrir cada panel. Cada módulo
tiene su propio límite de carga y error de React. La sala y la playlist
conservan su posición en el árbol mientras la sesión o reproducción sigue
activa, también al navegar a otro panel que aún está cargando.

El punto de entrada del overlay carga solo su interfaz y componentes
compartidos. La inicialización de RTC local, audio y estado de la aplicación
queda en `AppEntry.tsx`, exclusivo de la ventana principal. Vite deja la
agrupación de LiveKit al import dinámico de la sala para evitar que una
dependencia compartida arrastre ese paquete al arranque.

En la compilación web local de esta etapa, el manifiesto de Vite confirma
343 KB de JavaScript minificado en la ruta inicial de la aplicación y 177 KB
en la del overlay (sin contar CSS ni fuentes). El módulo de voz, que ocupa
691 KB minificados, se descarga al entrar en la sala. Los tamaños del
bundle no equivalen a la memoria en ejecución. Para medir el arranque y la
RAM reales, comparar las mismas sesiones en Windows 10 y 11 con caché fría,
sin llamada activa y con una llamada y playlist en reproducción.

### Windows: recursos multimedia del selector de stickers (etapa 5.4)

El selector conserva los botones y la paginación de todas sus pestañas. Un
`IntersectionObserver` compartido monta las imágenes y los canvas de las
miniaturas únicamente cuando son visibles en la cuadrícula vertical o la
franja horizontal. Al salir de la vista, se desmontan y dejan de conservar
su propia superficie de dibujo. En Windows también se suspenden cuando la
ventana principal se minimiza u oculta. Las animaciones se reproducen durante
el hover o el foco de teclado y vuelven al mismo fotograma estático al salir.
Se conserva el respaldo mediante imagen visible cuando falla el dibujo del
fotograma estático. Al iniciar sesión se precargan solo los metadatos de los
paquetes y favoritos.

Los sonidos usan una caché LRU de hasta 30 búferes decodificados y 16 MiB de
PCM (longitud en muestras × canales × 4 bytes). Las descargas pendientes se
deduplican. Los sonidos demasiado grandes para la caché se reproducen sin
retenerse para reutilización. La expulsión de la caché nunca detiene un
sonido en reproducción ni cambia el mezclador de voces o transmisiones.

Para medir la mejora, abrir un catálogo con varios cientos de stickers,
desplazarse por él, pasar el cursor sobre varias animaciones y minimizar la
ventana mientras se participa en una llamada. Observar CPU, memoria y GPU
del renderer de Electron. Repetir al reproducir numerosos sonidos distintos.
El límite de 16 MiB corresponde solo a la caché de PCM, sin incluir sonidos
en curso, descargas pendientes ni cachés internas del navegador.

### Windows: procesamiento de la sala de voz (etapa 5.5)

`VoiceStage` guarda instantáneas de los campos visibles de los participantes y
de las pistas. Las filas equivalentes conservan sus referencias y las listas
idénticas no se sustituyen. Los objetos de LiveKit son mutables, por lo que se
copian los campos de estado (nombre, micrófono, publicación) y se comparan las
referencias reales de las pistas y publicaciones para detectar un reemplazo.

El indicador de voz conserva el conjunto completo de identidades que recibe
del motor nativo. Un evento idéntico, incluso si cambia el orden de los
hablantes, no crea otro estado. Cada cambio real se aplica al recibirlo,
incluida la entrada o salida de uno de varios hablantes simultáneos. En el
modo web se aplica la misma deduplicación sobre los eventos de LiveKit.

Las tarjetas, mosaicos de vídeo y renderizadores de audio se memoizan con
propiedades y manejadores estables. Un cambio del indicador de una persona
actualiza su tarjeta y su vídeo, mientras los demás conservan sus componentes.
El cálculo de la cuadrícula se reutiliza hasta cambiar su tamaño o número de
tarjetas. El overlay sigue publicando cambios reales con sus reglas de envío
existentes y evita preparar otra instantánea ante eventos equivalentes.

Las pruebas simulan dos hablantes simultáneos, eventos repetidos, cambios de
micrófono y silencio local, y el reemplazo de una pista con el mismo SID.
Para cuantificar la mejora en Windows 10 y 11, medir los renderizados de React
y el CPU del renderer con varios participantes y transmisiones activos. El
procesamiento de captura, calidad de vídeo y transporte de voz siguen las
mismas rutas de WebRTC y del motor nativo.

### Calidad de imagen (2.5.1)

A 1080p60 y 5 Mbps se veía fluido pero con bloques, sobre todo en escenas oscuras: el codificador por
GPU usa H.264 **Constrained Baseline** (sin CABAC ni transformada 8×8; es lo que negocia el SDK por
compatibilidad), con control CBR y un IDR cada 5 s. 5 Mbps a 1080p60 son 0,04 bits por píxel; hacen
falta ~0,07–0,1. Cambios:

- Perfiles (`SCREEN_SHARE_PROFILES`): 720p60 6 Mbps, 1080p30 5 Mbps, 1080p60 8 Mbps, 1080p60 alta
  12 Mbps (720p30 sigue en 2,5). Ojo con el túnel VPN (~12 Mbps de subida del servidor en total):
  cada espectador remoto recibe la capa completa.
- Resolución adaptativa en el motor (`native-client/src/resolution_adapt.rs`, solo contenido en
  movimiento): baja a 720p y luego a 540p si la estimación de ancho de banda no alcanza (10 s), y
  vuelve con histéresis (15 s por encima y 30 s desde el último cambio). El escalador de calidad de
  WebRTC no actúa con simulcast de dos capas.
- Nivel H.264 correcto para 1080p60 (4.2; antes siempre 4.1).
- Pendiente (decisión de compatibilidad): pasar a perfil High (CABAC + 8×8) daría ~15–20 % menos
  bitrate a igual calidad, pero hay que negociarlo en el SDP con LiveKit y comprobar los
  decodificadores de los espectadores (Firefox usa OpenH264).


## Caídas a bajo bitrate a ratos (2.6.0, 2026-12-09)

Síntoma: la pantalla compartida se ve bien y de repente unos segundos (a veces minutos) parece de
muy poco bitrate, borrosa, y luego se recupera sola.

### Qué se midió

`docker logs discord2-livekit` del 05/12 18:52Z al 09/12 21:22Z (LiveKit 1.13.11, nivel `info`).
Todas las líneas `remote bwe: channel congestion detected` (96) y `stream allocator: state change`
(10) son **del lado de los espectadores** (el SFU enviando a alguien), y siempre a espectadores
**remotos a través del túnel AirVPN** (`user-2` Chrome/Windows, `user-5` Opera/Windows). Los
espectadores locales (`user-1-viewer`, candidato `172.18.0.1`) no tienen ni una.

Ejemplo (09/12, `user-1` comparte 1080p H.264 6 Mbps + capa 360p; `user-5` mira desde fuera):

| Hora (Z) | Motivo | Capacidad antes → después | REMB del espectador | NACK repetidos |
|---|---|---|---|---|
| 04:18:14 | LOSS | 100 Mbps → 4,1 Mbps | 4,1 Mbps | 8 % |
| 04:18:25 | LOSS | 100 Mbps → 1,5 Mbps → **121 kbps** | 4,9 Mbps | 46 % |
| 04:19:15 | LOSS | 100 Mbps → 4,3 Mbps → **341 kbps** | 9,6 Mbps (subiendo) | 20 % |

El 05/12 de 21:33 a 21:42Z (`user-2` mirando a `user-5`, una sola capa 2,5 Mbps) la capacidad
estuvo **ocho minutos** entre 0 y 2 Mbps, con el REMB del espectador en 5–10 Mbps todo el rato.

### Causa

El control de congestión de LiveKit hacia cada espectador (`remotebwe`, el que usa por defecto)
declara congestión **por pérdidas** cuando más del **8 %** de los paquetes de una ventana de 2–3 s
reciben NACK repetidos, y fija la capacidad a `uso esperado × (1 − 0,4 × ratio)`. Con dos capas
(1080p a 6–12 Mbps y 360p a 500 kbps) cualquier recorte por debajo de la capa alta manda al
espectador a **360p/500 kbps**; y como la misma ventana de NACK sigue activa, el siguiente REMB
recorta otra vez sobre el uso de la capa baja (de 4,3 Mbps a 341 kbps en 40 ms). Para volver,
LiveKit sondea, pero el sondeo se aborta con solo un **4 %** de NACK repetidos en 0,5–1 s, así que
con pérdidas sueltas el espectador se queda abajo mucho más.

Las pérdidas del túnel (RTT ~170 ms, pérdidas sueltas o en ráfagas) no son congestión: el REMB del
propio espectador (que mira el retardo) dice 5–10 Mbps y sube. Con RTT alto, además, Chrome repite
NACK de paquetes cuya retransmisión llega un poco tarde, lo que infla el ratio.

Hipótesis descartadas o no confirmadas con estos datos:

- **Límite del túnel / MTU**: gluetun fija `tun0` a MTU 1440 (los paquetes RTP son ~1200 B) y el REMB
  del espectador no baja; no hay recortes por `ESTIMATE` salvo dos (19:48 del 05/12 y 04:18:58 del
  09/12, REMB ~4,7 Mbps frente a una capa de 6–10 Mbps: ahí bajar sí es correcto).
- **Emisor en Windows con la app nativa**: en estos logs el motor nativo de Windows («HP Pavilion»)
  solo publicó en **VP8 por software** (antes de 2.5.1); no hay ninguna sesión con H.264 por GPU desde
  Windows en este servidor, así que el lado emisor (estimación de subida, capa alta que se apaga,
  QP del codificador) **no se pudo medir aquí**. Ver «Prueba en Windows» abajo.
- **Keyframes grandes que provocan ráfagas**: el codificador vaon12 usa CBR con ventana de 1 s, sin
  búfer HRD explícito, e IDR cada 5 s (`fps × 5`). Es plausible que un IDR a 6–12 Mbps se pierda en
  parte en el túnel, pero los logs `info` de LiveKit no tienen los keyframes; las líneas
  `screen-share sender stats` (`keyframes`, `nacks`, `plis`) del emisor permiten comprobarlo.
- **Adaptación de resolución del motor** (`resolution_adapt.rs`): mira la estimación de subida del
  **emisor** cada 5 s, con 20 s de arranque, 10 s para bajar y 15–30 s para subir; no puede producir
  caídas de pocos segundos y deja su propia línea en el log.

### Cambio (`infra/livekit/livekit.yaml`)

`rtc.congestion_control.remote_bwe`:

- `channel_observer_non_probe.nack.ratio_threshold`: 0,08 → **0,2** (ventanas iguales, 2–3 s). Las
  pérdidas sueltas del túnel ya no bajan de capa; una ráfaga grande (46 %, 72 %) sí, y la caída del
  REMB (congestión de verdad) sigue funcionando igual.
- `channel_observer_probe.nack.ratio_threshold`: 0,04 → **0,1**, para que el sondeo de vuelta a la
  capa alta no se aborte con cualquier pérdida.

No sube el bitrate que se envía (lo siguen limitando el REMB de cada espectador y el máximo de la
capa); lo que cambia es que se mantiene la capa alta con pérdidas moderadas en vez de bajar a 360p.
Riesgo: con pérdidas reales del 10–20 % sostenidas el espectador verá algún artefacto o congelón en
1080p en lugar de 360p limpio. Para volver atrás basta con borrar el bloque `congestion_control`.

Validado con el binario de la misma imagen (`livekit-server --config`, en un contenedor con
`--network none`): la configuración se analiza en modo estricto (una clave mal escrita da
`field ... not found`) y el servidor arranca. Se aplica al recrear el contenedor de LiveKit
(`./rearmar.sh`).

Pendiente de decidir (más subida para el emisor): la capa de reserva es 360p a 500 kbps, que en
pantalla se ve muy borrosa. Una capa baja de 540p a ~1 Mbps (+0,5 Mbps de subida) o una capa media
de 720p (+2,5 Mbps) haría que, cuando sí hay que bajar, la caída se note mucho menos.

### Qué mirar en los logs

- Servidor: `docker logs discord2-livekit 2>&1 | grep -E "channel congestion detected|stream allocator: state change"`.
  Por línea: `participant` (el **espectador** afectado), `reason` (`LOSS` = pérdidas, `ESTIMATE` =
  bajó el REMB), `old(bps)` → `new(bps)`, `lastReceived(bps)` (REMB del espectador) y en
  `channel.nack` `nackRatio`. `STABLE -> DEFICIENT` = el espectador pasa a una capa inferior;
  `DEFICIENT -> STABLE` = vuelve. Con el cambio deberían quedar solo `LOSS` con `nackRatio` > 0,2 y
  los `ESTIMATE`.
- Espectador en el navegador (o la vista de la app, que es el SDK JS): en `getStats()` del
  `inbound-rtp` de vídeo, `frameHeight` (1080 → 360 = cambio de capa), `packetsLost`, `nackCount`,
  `keyFramesDecoded`.
- Emisor nativo: `screen-share sender stats` (abajo).

### Prueba en Windows con dos personas

Emisor: la app nativa en Windows compartiendo un juego o vídeo a 1080p60 (8 Mbps). Espectador: la
otra persona, **fuera de la casa del servidor** (pasa por el túnel), en la app o en el navegador,
con la pantalla en grande. 10 minutos.

1. Anotar la hora (UTC) de cada caída que se vea y cuánto dura.
2. Servidor: el `grep` de arriba en ese intervalo. Si hay `reason: LOSS` con el `participant` del
   espectador justo a esas horas, es el lado de bajada (este arreglo); si no hay nada, la caída viene
   del emisor.
3. Emisor: `%APPDATA%\discord2-desktop\logs\native-client.log`, líneas `screen-share sender stats`
   de esos minutos, capa alta (`res=1920x1080`):
   - `active=false` o `kbps` cerca de 0 en la capa alta mientras la de 360p sigue: libwebrtc apagó la
     capa alta por falta de subida (mirar `bwe_kbps` y `limited_by=bandwidth`).
   - `target_kbps` que cae de golpe (p. ej. 8000 → 1500) con `rtt_ms` estable: la estimación de
     subida del emisor bajó por pérdidas en su conexión.
   - `kbps` normal pero `qp` muy alto (> 40) en escenas con movimiento: el control de tasa del
     codificador; `keyframes` > 1 por intervalo junto a `plis` altos = keyframes pedidos por pérdidas.
   - `Screen-share resolution adapted to the available upload`: la adaptación de resolución del motor.
4. Repetir 5 minutos con el espectador en la misma red que el servidor: si ahí no hay caídas, se
   confirma que es el tramo del túnel.

## Steam Deck: ~25 fps y sin `screen-share sender stats` (2.6.1, 2026-12-09)

Emisor: Steam Deck (LiveKit `deviceModel: "Jupiter"`, SDK Rust 0.7.53) con la AppImage 2.6.1.
El log tenía `screen capture frame content ... frames=125-130` cada 5 s (≈25 fps llegando al
codificador, `same=0`: imágenes distintas) y **ninguna** línea `screen-share sender stats`.

### Los ~25 fps: el ritmo de fotogramas de Linux (corregido)

La captura de Linux (`capture/linux.rs`) descartaba un fotograma si no habían pasado
`0,9 / fps` segundos desde el último **aceptado**. Con una fuente entre 1× y 2× el objetivo eso
se queda con uno de cada dos:

| Fuente (juego / pantalla) | Objetivo | Antes | Ahora (`FramePacer`) |
|---|---|---|---|
| 40 fps | 30 | 20 | 30 |
| 50 fps | 30 | **25** | 30 |
| 55 fps | 30 | 27,5 | 30 |
| 90 Hz (Deck OLED) | 60 | 45 | 60 |
| 60 Hz con ±3 ms de variación | 60 | ~46 | 60 |

En un PC con el escritorio a 60 Hz fijos y objetivo 60 no se nota (Fedora: ~57 fps). En la Deck
KWin solo entrega un fotograma cuando la pantalla cambia, o sea al ritmo del juego (30–60 fps,
irregular), así que un perfil de 30 fps (720p30, el de por defecto, o 1080p30) daba ~20–27 fps.
Ahora Linux usa el mismo `FramePacer` que Windows (`capture/pacing.rs`, calendario en vez de
intervalo mínimo), con tests para estos casos.

Además se pide `maxFramerate <= fps` en el formato de PipeWire (con un segundo formato sin él de
reserva): KWin y Mutter dejan de componer y copiar a memoria fotogramas que luego tiramos. A
30 fps son la mitad de lecturas de GPU, que en la Deck comparte con el juego.

### Sin `screen-share sender stats`

`screen_stats.rs` no dependía del codificador (VAAPI, NVENC o VP8 por software) ni de ningún
flag: la tarea arranca siempre tras publicar. Pero callaba en tres casos:

1. `get_stats` fallaba: se registraba con `debug!`, invisible con el nivel `info`.
2. `get_stats` no contestaba nunca: la tarea se quedaba esperando sin escribir nada.
3. WebRTC no devolvía ninguna capa `outbound-rtp` de vídeo (libwebrtc solo la crea cuando el
   codificador ya ha enviado paquetes): sin capas no había línea.

En la versión siguiente a 2.6.1: aviso (`WARN`) en 1 y 2 (con 4 s de tiempo máximo, limitado a ~1 por minuto),
línea `screen-share sender stats (no outbound video layer yet...)` con `layers=0` y
`capture_fps` en 3, una línea `screen-share sender stats started` al empezar, y en cada línea
`codec`, `backend` y `hardware=true/false` (lo que pidió el motor; `encoder` sigue siendo lo que
dice WebRTC, p. ej. `libvpx` o el de VAAPI).

Qué codificador debería usar la Deck: la AppImage **no empaqueta libva**; el motor abre la del
sistema (`libva.so.2`, `libva-drm.so.2`) y `/dev/dri/renderD128`, y solo da VAAPI por bueno si
el controlador (radeonsi en la APU Van Gogh) ofrece codificación H.264 (`VAEntrypointEncSlice`).
Si no, VP8 por software limitado a 1080p30 (`DISCORD2_SOFTWARE_SHARE_MAX`). Sin el log no se
puede saber cuál usó.

### Interfaz

En una Steam Deck (o con una pantalla de menos de 1080p de alto) el menú de compartir propone
720p30 (60 fps a elegir) con un aviso breve; si no hay nada guardado lo preselecciona, y si el
usuario ya eligió 1080p lo respeta y ofrece «Usar 720p 30fps». La Deck se detecta por DMI
(`/sys/class/dmi/id`, `desktop/src/deviceInfo.js`).

### Qué pedir en la Deck para confirmarlo (con una versión posterior a 2.6.1)

En Modo Escritorio, abrir Konsole. Compartir pantalla con el juego abierto ~1 minuto y luego:

```bash
grep -E "Host device|Screen-cast session environment|Screen-cast video format negotiated|Screen-share encoder selected|Software VP8|Published native screen-share|sender stats|get_stats|native capture stats|channel full" ~/.config/discord2-desktop/logs/native-client.log | tail -n 120
```

```bash
cat /sys/class/dmi/id/sys_vendor /sys/class/dmi/id/product_name; echo "$XDG_CURRENT_DESKTOP $XDG_SESSION_TYPE"; ls /usr/lib/dri/ | grep -i drv_video
```

Qué mirar:

- `Host device`: `steam_deck=lcd|oled`, `render_nodes`, `appimage=true`.
- `Screen-cast session environment`: `desktop=KDE`, `session_type=wayland|x11`, `gamescope`.
- `Screen-cast video format negotiated`: `framerate`/`max_framerate` (`0/1` = variable) y tamaño.
- `Screen-share encoder selected`: `available=[...Vaapi...]`, `codec=H264`, `hardware=true`. Si
  dice `VP8`/`hardware=false`, no hay H.264 por VAAPI (mirar que exista `radeonsi_drv_video.so`).
- `native capture stats`: `source_fps` (lo que da PipeWire) frente a `sent_fps` (lo que llega al
  codificador), `paced_out` (descartes por ritmo, normales), `channel_full` (el codificador no da
  abasto), `unreadable`, `buffer=MemFd|DmaBuf`, `convert_ms_avg`.
  - `source_fps` ≈ 25 → la limita KWin o el juego (probar con el juego a 60 fps, o 30 fps fijos).
  - `source_fps` alto y `channel_full` alto → el codificador; probar 720p.
- `screen-share sender stats`: `encoded_fps`, `kbps`/`target_kbps`, `limited_by=cpu|bandwidth`.
  Con `layers=0` todo el rato, el codificador no está enviando nada.

Para comparar con VP8 por software o ver más detalle, lanzar la AppImage desde Konsole:

```bash
DISCORD2_VIDEO_ENCODER=software ~/Applications/Discord2-*.AppImage
```

```bash
RUST_LOG=discord2_native_client=debug,livekit=info ~/Applications/Discord2-*.AppImage
```

(La ruta de la AppImage puede variar; en Modo Juego no hay portal de captura de KDE, así que la
captura se prueba en Modo Escritorio.)

## Steam Deck: `encoded_fps` 37–39 con 50 capturados (2.6.2/2.6.3, 2026-12-09)

Emisor: Steam Deck (Van Gogh, VAAPI radeonsi), 720p60 (`content_hint=motion`), juego 2D.

```
capture::linux ... source_fps=49.5 sent_fps=49.5 channel_full=0
rid=h capture_fps=50.6 encoded_fps=37.6 kbps=6005 target_kbps=5978 bwe_kbps=16773 qp=12.8 encode_ms=4.6
rid=h capture_fps=49.8 encoded_fps=39.0 kbps=6224 target_kbps=5594 qp=11.6
rid=h capture_fps=41.0 encoded_fps=39.6 kbps=6517 target_kbps=5193 qp=9.8
rid=q encoded_fps 23-30, kbps 360-690 frente a 355-497 de objetivo, qp 14-24
```

Descartados: la captura (`channel_full=0`), la GPU (`encode_ms=4.6`, cabe en 16 ms), la red
(`bwe` 16–19 Mbps para 6) y la adaptación (`limited_by=none`; `degradationPreference` ya era
`MAINTAIN_FRAMERATE` para `motion`). Lo que queda es el **frame dropper de WebRTC**
(`VideoStreamEncoder`/`FrameDropper`): tira fotogramas antes del codificador cuando lo que sale
de él supera el objetivo. Y salía por encima porque el control de tasa VAAPI estaba mal
configurado (parche 11 de `native-client/vendor/webrtc-sys/DISCORD2_PATCHES.md`):

- **CBR con `min_qp=0`, sin `max_qp` ni HRD, y con relleno de bits.** Las imágenes fáciles se
  codificaban a QP 5–12 (el `qp` del log) y se rellenaban con *filler data* hasta el
  presupuesto, así que el flujo nunca quedaba por debajo del objetivo para compensar.
- La siguiente imagen difícil partía de ese QP bajísimo y salía varias veces mayor que su
  presupuesto; Mesa deja pasar hasta 1 s de búfer (VBV) por encima de 2 Mbps.
- Resultado: `kbps > target_kbps` y el *frame dropper* quitaba ~¼ de los fotogramas. El
  `target_kbps` bajando de 6000 a 4535 con 16 Mbps de red es el ajustador de WebRTC
  compensando ese exceso.

Corrección: VBR con pico = objetivo de WebRTC y media al 90 %, QP mínimo 20 (18 para texto),
QP máximo 51, búfer HRD de 500 ms, sin relleno y sin que el driver salte fotogramas; se
reenvía en cada IDR y en cuanto WebRTC cambia el objetivo. Si el driver no tiene VBR usa CBR
(antes caía a CQP, que ignora el bitrate). El mismo código va en Windows por vaon12; NVENC no
cambia.

`screen-share sender stats` lleva ahora, con VAAPI, los contadores del propio codificador:

| Campo | Qué es |
|---|---|
| `enc_in_fps` | fotogramas que llegan al codificador |
| `drop_pre_enc_fps` | `capture_fps − enc_in_fps`: los tira WebRTC antes del codificador (frame dropper). En `q` incluye además el tope de 30 fps |
| `drop_enc_fps` | entran pero no salen del codificador (debería ser 0) |
| `enc_kbps` / `enc_target_kbps` | lo que produce el codificador frente al objetivo que recibe |
| `enc_qp`, `enc_max_frame_kb` | QP medio y el fotograma más grande desde que arrancó |
| `rc` | modo y rango de QP, p. ej. `vbr/qp20-51` |
| `enc_failed` | errores del driver |

### Qué repetir en la Deck

Mismo juego, 720p60, ~2 minutos compartiendo, y luego:

```bash
grep -E "sender stats|native capture stats|VAAPI H264 encoder|RateControl mode" ~/.config/discord2-desktop/logs/native-client.log | tail -n 80
```

Qué debería verse en `rid=h`:

- `rc=vbr/qp20-51` (o `cbr/...` si el driver no tiene VBR).
- `encoded_fps` ≈ `capture_fps` (±1–2) y `drop_pre_enc_fps` < 2 casi siempre. Si sigue en
  10–13 con `enc_kbps` por debajo de `enc_target_kbps`, el descarte no es por tamaño: avisar.
- `kbps` ≤ `target_kbps` (media ~90 %) y `target_kbps` estable cerca de 6000 con la red sobrada.
- `qp` ≥ 20 (subirá con escenas complejas: es lo esperado, se cambia nitidez por fluidez).
- `drop_enc_fps=0.0` y `enc_failed=0`.

Si aún hay descartes, A/B lanzando la AppImage desde Konsole con una variable cada vez:

```bash
DISCORD2_VAAPI_TRUSTED_RC=1 ~/Applications/Discord2-*.AppImage
```

```bash
DISCORD2_VAAPI_RC=cbr ~/Applications/Discord2-*.AppImage
```

```bash
DISCORD2_VAAPI_MIN_QP=24 ~/Applications/Discord2-*.AppImage
```

`TRUSTED_RC=1` apaga el frame dropper de WebRTC (si así va fluido y `kbps` no se dispara, el
control de tasa ya basta y se puede activar por defecto para `motion`).


## Decodificación de vídeo por VAAPI en Linux (receptor, R4)

`desktop/src/main.js` activa en Linux, en una única `enable-features` (Chromium solo respeta la
última), `WaylandWindowDecorations` + `AcceleratedVideoDecodeLinuxGL`,
`AcceleratedVideoDecodeLinuxZeroCopyGL` y `VaapiVideoDecoder`, para no decodificar 1080p60 por
software en la Deck. Para desactivarla (A/B o si el driver da problemas):

```bash
DISCORD2_NO_VAAPI_DECODE=1 ~/Applications/Discord2-*.AppImage
```

Comprobar: `chrome://gpu` (Video Decode: «Hardware accelerated») y `getStats()` → `inbound-rtp`
`decoderImplementation` / `powerEfficientDecoder`.

## Medición de latencia de extremo a extremo y sincronía audio/vídeo (claqueta)

Las estadísticas de WebRTC muestran partes del recorrido (`latency_ms_avg`, `encode_ms`, `pacer_ms`,
`rtt_ms`, `jb`), pero no miden juntas la cadena completa ni el desfase real entre la imagen y el
sonido que percibe el espectador (ver hallazgos S1 y A3 en `docs/auditoria-transmision.md`). Para
medirlo de forma repetible se usa una **claqueta** (destello visual + pitido sincronizados en el
mismo milisegundo).

### 1. Generar o abrir el vídeo de claqueta

Se puede usar cualquier vídeo «Audio/Video Sync Test 60 fps» en YouTube (con destello y pitido cada
segundo), o generar un clip local limpio de 30 s a 60 fps con `ffmpeg` (sin anuncios ni reescalado,
con destello blanco de 1 fotograma y pitido de 1 kHz de 20 ms exactamente en cada segundo entero):

```bash
ffmpeg -y \
  -f lavfi -i "color=c=black:s=1920x1080:r=60:d=30,geq=r='if(eq(mod(N,60),0),255,0)':g='if(eq(mod(N,60),0),255,0)':b='if(eq(mod(N,60),0),255,0)',drawtext=text='%{pts\:hms}  frame=%{frame_num}':fontcolor=white:fontsize=64:x=80:y=80:box=1:boxcolor=black@0.7" \
  -f lavfi -i "aevalsrc='if(lt(mod(t,1),0.02),0.5*sin(2*PI*1000*t),0)':s=48000:d=30" \
  -c:v libx264 -pix_fmt yuv420p -crf 18 -c:a aac -b:a 192k \
  claqueta-60fps.mp4
```

(Si `ffmpeg` no tiene `drawtext`/libfreetype, quitar la parte `,drawtext=...`: el destello de 1
fotograma y el pitido siguen sirviendo igual para el desfase A/V.)

Comprobación rápida del clip antes de compartirlo: reproducirlo en local y comprobar que el destello
y el pitido caen a la vez (desfase local = 0 ms).

### 2. Medir el desfase audio/vídeo (sincronía labial)

Sirve tanto en local como con un espectador remoto (no hace falta ver las dos pantallas a la vez).

1. **Emisor:** compartir la ventana del reproductor (o la pantalla completa) en bucle con el **audio
   del sistema** activado, usando el perfil que interese (p. ej. 1080p60 o 720p60, contenido en
   movimiento).
2. **Espectador:** poner la transmisión en grande, subir el volumen del stream para que el pitido
   destaque bien y **grabar 10–15 s de vídeo + audio** de lo que recibe:
   - **Grabación local (preferida, sin artefactos de cámara):** OBS o `ffmpeg` grabando la ventana
     del espectador a 60 fps junto a la salida de audio del sistema.
   - **Con el móvil:** grabar la pantalla del espectador a 60, 120 o 240 fps con el micrófono cerca
     de los altavoces o cascos (a 120 fps la resolución temporal es de 8,3 ms; a 60 fps, 16,7 ms).
3. **Repetir tras 5–10 minutos** de la misma sesión de pantalla compartida sin reiniciar, para
   detectar si el desfase crece con el tiempo (deriva de cola A3 o deriva de reloj del mezclador A4).
4. **Leer el desfase en la grabación:**
   - Abrir la grabación en Kdenlive, Shotcut o Audacity + reproductor fotograma a fotograma (o
     inspeccionar los picos de audio y fotogramas blancos con `ffmpeg`).
   - En cada pulso, anotar:
     - `t_video`: instante (ms) del primer fotograma donde aparece el destello blanco.
     - `t_audio`: instante (ms) del flanco de subida del pitido de 1 kHz en la pista de audio.
   - Calcular **`desfase_ms = t_audio − t_video`**:
     - **Positivo (`+`):** el audio llega **tarde** respecto a la imagen (p. ej. cola de
       `NativeAudioSource` A3 o colchón alto en el mezclador).
     - **Negativo (`−`):** el audio llega **antes** que la imagen (típico si el vídeo lleva 400 ms
       de `playoutDelay` / `jitterBufferDelay` en Chromium mientras el audio entra por el mezclador
       nativo sin esperar al vídeo).
   - Medir al menos **5 destellos** seguidos y anotar mediana y rango (`min..max`).

Umbrales orientativos de percepción (ITU-R BT.1359):
- `|desfase| ≤ 45 ms`: imperceptible.
- `45–100 ms`: aceptable en juegos y contenido general.
- Audio adelantado `> 125 ms` o atrasado `> 185 ms`: molesto en diálogos.

### 3. Medir la latencia de extremo a extremo (*glass-to-glass*)

Requiere tener **emisor y espectador a la vista a la vez** (dos monitores, PC + Steam Deck, o PC +
portátil en la misma habitación):

1. Abrir en el emisor un cronómetro con milisegundos (o el clip `claqueta-60fps.mp4` con
   `drawtext`, que ya pinta `hh:mm:ss` y número de fotograma a 60 fps).
2. Compartir esa ventana y verla en el espectador al lado.
3. Hacer 5 fotos (o grabar 5 s) encuadrando **ambas pantallas en la misma imagen** (con buena luz
   para evitar velocidad de obturación lenta).
4. En cada foto, restar los relojes: `latencia_video_ms = t_emisor − t_espectador`.
5. Cruzar esa cifra con los logs de esa misma ventana de tiempo para ver dónde se va cada milisegundo:
   - **Emisor (`native-client.log`):** `native capture stats` (`latency_ms_avg`, `convert_ms_avg`),
     `screen-share publisher transport selected` (`transport`, `local_rtc`, `route`) y
     `screen-share sender stats` (`encode_ms`, `pacer_ms`, `rtt_ms`, `sfu_rtt_ms`).
   - **Espectador (consola DevTools):** líneas `[pantalla-stats]` (`jb` en ms, `dec`, `hw`, `drop`,
     `freeze`).

### 4. Plantilla de resultados

| Fecha / versión | Escenario (emisor → espectador) | Ruta (`transport`/`local_rtc`) | Perfil | Latencia vídeo (mediana ms) | Desfase A/V inicio (`t_audio − t_video`) | Desfase A/V tras 10 min | `jb` espectador (ms) | `dec` / `hw` |
|---|---|---|---|---|---|---|---|---|
| — | Nativo → Navegador web | — | 1080p60 | — | — | — | — | — |
| — | Nativo → App escritorio (mezclador nativo) | — | 1080p60 | — | — | — | — | — |
| — | Navegador web → Navegador web (referencia) | — | 1080p60 | — | — | — | — | — |

## Infraestructura LiveKit y túnel (Bloque I: R2, O6, R5, R3)

### Qué comprobar al actualizar LiveKit (R2)

La imagen de LiveKit en `docker-compose.yml` está fijada a `livekit/livekit-server:v1.13.11` porque
`infra/livekit/livekit.yaml` ajusta claves internas de `rtc.congestion_control.remote_bwe`
(`channel_observer_non_probe` y `channel_observer_probe`). Un `docker compose pull` sobre `:latest`
podría cambiar su comportamiento o dejar claves obsoletas sin aviso evidente.

Antes de subir a una versión nueva de `livekit/livekit-server`:

1. **Validar `infra/livekit/livekit.yaml` en modo estricto** con el binario de la imagen nueva (sin
   tocar el stack en vivo):
   ```bash
   docker run --rm --network none \
     -v ./infra/livekit/livekit.yaml:/etc/livekit.yaml:ro \
     -e LIVEKIT_KEYS="testkey: testsecret" \
     livekit/livekit-server:<nueva-version> --config /etc/livekit.yaml --version
   ```
   y arrancar en seco (`--network none`, interrumpiendo con Ctrl+C tras ver el arranque) para
   comprobar que no aparece `field ... not found` ni avisos de deprecación en
   `rtc.congestion_control.remote_bwe` o `prometheus_port`.
2. **Revisar las notas de la versión** de LiveKit por cambios en `remotebwe`, `streamallocator` o
   `prometheus_port` (en versiones más recientes también existe el bloque `prometheus: { port: 6789 }`).
3. **Tras actualizar y rearmar (`./rearmar.sh`):**
   - Comprobar que `http://127.0.0.1:6789/metrics` responde.
   - Hacer una prueba breve con un espectador remoto a través del túnel y comprobar en
     `docker logs discord2-livekit 2>&1 | grep -E "channel congestion detected|stream allocator: state change"`
     que siguen sin producirse falsas caídas por `LOSS` con `nackRatio` < 0,2.
   - Si se quiere inmunidad total ante re-etiquetados, fijar además el digest (`@sha256:...`), igual
     que con `gluetun`.

### Métricas Prometheus de LiveKit en loopback (O6)

`infra/livekit/livekit.yaml` activa `prometheus_port: 6789` y `docker-compose.yml` lo publica
únicamente en `127.0.0.1:6789` dentro de `gluetun` (sin incluirlo en `FIREWALL_VPN_INPUT_PORTS`, por
lo que no es accesible ni desde internet/VPN ni desde la red local).

Consulta rápida desde el servidor:

```bash
curl -s http://127.0.0.1:6789/metrics | grep -E "^livekit_(packet|nack|pli|rtp|room|participant)"
```

Para inspeccionar contadores concretos de pérdidas, NACK y PLI en una prueba, tomar una captura
antes y otra después de la ventana medida y restar los acumulados. Si hace falta detalle por
suscriptor que no salga en Prometheus, subir temporalmente `logging.level: debug` en
`infra/livekit/livekit.yaml`, rearmar, recoger el log y devolverlo a `info`.

### Comprobación de la MTU del túnel `tun0` (R5)

`docker-compose.yml` no fija `WIREGUARD_MTU`: los paquetes RTP de Pion y libwebrtc llevan ≤ ~1200 B
de carga (~1240 B con cabeceras IP/UDP), por debajo de cualquier MTU habitual de WireGuard
(1280–1440 B), así que no debería haber fragmentación. **No cambiar la MTU sin evidencia.**

Para comprobar el valor real en el servidor:

```bash
docker exec discord2-gluetun ip link show tun0
```

Qué mirar y qué valor usar solo si hay problemas:

- **Valor esperado:** entre `1280` y `1440` (en pruebas anteriores gluetun dejó `tun0` en `1440`).
- **Comprobación de PMTUD (opcional):** desde dentro de gluetun, probar pings sin fragmentar
  (`ping -M do -s 1392 <destino>` para comprobar un techo de ~1420 B, bajando si falla) y revisar
  si `ip -s link show tun0` acumula errores o descartes durante una transmisión.
- **Cuándo tocar `WIREGUARD_MTU`:** únicamente si `tun0` aparece con una MTU > 1440 o si hay
  evidencia de fragmentación/fallo de PMTUD (p. ej. conexión sobre PPPoE o encapsulación adicional).
  En ese caso, fijar `WIREGUARD_MTU=1420` (PPPoE) o `1380` (conservador; mínimo seguro `1280`) en
  `gluetun.environment` de `docker-compose.yml` y verificar de nuevo con `ip link show tun0`.

### Prueba con dos espectadores remotos (R3)

Objetivo: comprobar si el umbral `ratio_threshold: 0.2` (y `0.1` en sondeo) de `livekit.yaml`
oculta congestión real cuando **dos espectadores remotos** comparten los ~12 Mbps de subida del
túnel AirVPN (2 × 8 Mbps > 12 Mbps).

#### Preparación

- **Emisor:** pantalla compartida con movimiento (vídeo o juego) a **1080p60 (8 Mbps)**. Anotar si
  publica por el atajo local (`rtt_ms=0`) o a través del túnel.
- **Espectadores:** **dos personas fuera de la red del servidor** (ambas pasan por el túnel AirVPN),
  cada una con la transmisión en mosaico grande (≥ 200 px de ancho para pedir la capa alta).
- **Secuencia (~8–10 minutos):**
  1. **Minutos 0–2 (línea base):** solo el espectador 1 conectado viendo la pantalla.
  2. **Minutos 2–7 (carga doble):** entra el espectador 2 y ambos ven la capa alta a la vez.
  3. **Minutos 7–9 (recuperación):** sale el espectador 2 y se comprueba si el espectador 1 vuelve a
     estabilizarse.

#### Qué recoger

1. **Logs del SFU** (al terminar):
   ```bash
   docker logs --since 15m discord2-livekit 2>&1 | grep -E "channel congestion detected|stream allocator: state change"
   ```
2. **Métricas Prometheus en loopback (O6):** guardar una instantánea al minuto 2 (1 espectador),
   al minuto 7 (tras 5 min con 2 espectadores) y al minuto 9:
   ```bash
   curl -s http://127.0.0.1:6789/metrics | grep -E "^livekit_(packet|nack|pli|rtp|room|participant)"
   ```
3. **Lado espectador (ambos):** anotar la hora UTC de congelones, artefactos o bajadas de
   resolución, y registrar `inbound-rtp` de vídeo (`frameHeight`, `packetsLost`, `nackCount`,
   `freezeCount`, `totalFreezesDuration`).
4. **Lado emisor:** líneas `screen-share sender stats` del mismo intervalo para confirmar que el
   emisor mantuvo la capa alta y no fue un límite de su propia subida.

#### Cómo interpretar el resultado

- **Sin problema:** el SFU baja de capa por `ESTIMATE` (caída de REMB) o `LOSS` cuando el túnel se
  satura, y ninguno de los dos espectadores sufre congelones prolongados.
- **R3 confirmado:** al entrar el segundo espectador ambos acumulan pérdidas sostenidas (NACK en
  ráfagas entre 10 % y 20 %) y congelones visibles, mientras LiveKit tarda decenas de segundos en
  pasar a `DEFICIENT` o no baja de capa.
- **Acción recomendada si se confirma:** combinarlo con **R1** (capa media 720p a ~2,5 Mbps) en
  lugar de bajar de golpe `ratio_threshold` a 0,08, para no reintroducir las falsas caídas a 360p
  con un solo espectador. Solo si con capa media el túnel sigue saturándose, probar un valor
  intermedio (p. ej. `0.15`) o reducir el perfil por defecto cuando haya varios espectadores.
