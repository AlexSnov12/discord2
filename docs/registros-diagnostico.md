# Registros de diagnóstico de las apps

Las apps (web, escritorio y Android) envían a **su propio servidor** datos técnicos de lo que pasa en llamadas,
pantalla compartida, conexión y actualizaciones, para poder ver después por qué algo falló y mejorar el sistema.
No se envían a ningún otro sitio: cada servidor guarda solo los de sus usuarios.

## Qué se guarda y qué no

| Se guarda | No se guarda nunca |
| --- | --- |
| Estados y tiempos (entrar en la sala, reconexiones, cuánto tardó) | Mensajes del chat ni ningún texto escrito |
| Errores (nombre, texto saneado, pila corta con solo nombres de archivo) | Audio, vídeo o capturas |
| Calidad de red cada 30 s en llamada: retardo, pérdidas, jitter, audio ocultado, bitrate | Contraseñas, tokens, cookies |
| Ruta ICE (host/srflx/relay, UDP/TCP), sin direcciones | Direcciones IP ni correos |
| Pantalla compartida: calidad, resolución, fps, códec, por qué se limita | Nombres de archivo, de ventanas o de dispositivos |
| Actualizaciones: versión, si fue por diferencias, por qué cayó a la descarga completa | Rutas de la carpeta personal (se cambian por `[usuario]`) |
| Plataforma (web, escritorio, Android), versión de la app y sistema | |

Cada línea lleva el id del usuario: el admin ya sabe quién usa su servidor y hace falta para seguir los fallos de
una persona. Los usuarios lo ven en **Ajustes › Perfil › Registros de diagnóstico**, solo si el servidor los tiene
activados.

El saneado se hace dos veces: en la app (`frontend/src/utils/diagLog.ts`, `scrubText`) y en el servidor
(`backend/src/clientLogs.ts`, `sanitizeText`). El servidor además solo acepta áreas conocidas, nombres de evento
cortos y como mucho 24 campos simples por evento, y descarta los campos cuyo nombre parece un dato sensible
(`token`, `password`, `email`, `ip`, `message`, `fileName`…).

## Qué se apunta

| Área | Eventos |
| --- | --- |
| `voz` | `join_start`, `joined` (modo nativo/navegador, ms), `join_failed`, `room_state`, `room_disconnected` (motivo), `local_quality`, `ice_route`, `call_stats`, `leave`, `user_report` (botón «Reportar problema»); del motor nativo: `native_state`, `native_error`, `native_engine_lost`, `native_wait`, `native_resync`, `native_session_ended`, `native_audio_in`, `native_transport` |
| `pantalla` | `share_started`, `share_failed`, `share_cancelled`, `share_stopped`, `stop_failed`, `encoder_fallback`, `app_audio_unavailable`, `native_share_state`, `native_share_stats`, `watch_stats` |
| `audio` | `mic_start_failed`, `native_device`, `mic_level`, `native_audio_io` |
| `camara` | `camera_on`, `camera_off`, `camera_failed` |
| `conexion` | `ws_connected`, `ws_reconnected` (intentos, tiempo sin conexión), `ws_closed` (código), `browser_online`, `browser_offline` |
| `actualizacion` | (escritorio) `update_available`, `update_downloaded` (segundos, `differential`), `differential_failed`, `update_error`, `update_blocked` |
| `app` | `session_start`, `js_error`, `unhandled_rejection`, `diag_dropped` |

### Calidad de la llamada y la transmisión

Cada 30 s, mientras se está en una llamada:

| Evento | Dónde | Qué mide |
| --- | --- | --- |
| `call_stats` | web, Android | pérdida y jitter de lo que llega, audio ocultado, retardo, bitrate de entrada y salida, códecs, vídeo enviado y recibido |
| `mic_level` | web, Android | nivel medio del micrófono (dBFS) y el procesado que de verdad aplica el navegador (supresión de ruido, eco, ganancia), y si va en estéreo (`stereo`), con el limpiador con IA (`aiCleaner`) o con la supresión del navegador pedida (`nsWanted`) |
| `mic_level` | escritorio | pico y saturación del micrófono, ganancia y suelo de ruido del AGC, supresión de ruido (y modelo IA), cancelación de eco (retardo, reducción) |
| `native_exit` | escritorio | cómo terminó el motor nativo: `code` (y `codeHex` para los códigos de fallo de Windows, p. ej. `0xC0000005`), `signal`, `uptimeS`, `restarts` y si se reinicia (`restart`). Lo envía el cascarón, que es quien lo arranca |
| `native_wait` | escritorio | tras perder el motor a mitad de llamada, el reintento le espera hasta 20 s a que el cascarón lo reinicie (`ok`, `ms`); si no vuelve, sigue por el navegador y avisa |
| `native_audio_in` | escritorio | por cada persona que se oye (`peer` = `user-N`): pérdida, jitter, audio ocultado, búfer y estiramientos de NetEq |
| `native_transport` | escritorio | retardo, ruta ICE, ancho de subida estimado, bitrate del micrófono y la pérdida que el servidor ve en él |
| `native_audio_io` | escritorio | huecos del micrófono y del altavoz (xruns, ms perdidos) |
| `native_share_stats` | escritorio | quien comparte: resolución, fps capturados/codificados/enviados, bitrate y objetivo, qué lo limita (CPU, red), codificador, pérdida en el servidor |
| `watch_stats` | escritorio | quien mira: fps, resolución, bitrate, pérdida y congelones del vídeo recibido |

Los valores malos (pérdida ≥ 5 %, retardo ≥ 400 ms, audio ocultado ≥ 10 %, transmisión limitada por CPU o
red…) se guardan como `warn`. El motor nativo calcula sus cifras en sus bucles de estadísticas y las manda a
la interfaz con el evento `diagnostics` (`native-client/src/diag_events.rs`); también siguen en su archivo
local (`~/.config/discord2-desktop/logs/native-client.log`).

### «Reportar problema»

En la barra de la llamada, un botón con bandera deja marcar qué falló (voz cortada, robótica, eco, no me oyen,
no oigo, retraso, ruido; pantalla congelada, borrosa o en negro; otra cosa). Solo categorías, sin texto libre.
Se guarda como `user_report` junto con las últimas cifras de la llamada (de web o del motor nativo, la persona
que peor se oía) y se envía al momento. Así un «se escuchaba mal» queda unido a lo que medía la app en ese
instante.

Lo que apunta el cascarón (actualizaciones) pasa a la página por `desktop/src/diagEvents.js` y sale con la
sesión de la página.

## Eventos del servidor (LiveKit)

Además de lo que envían las apps, LiveKit puede notificar al backend (`POST /api/livekit/webhook`, firmado con
`LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET`) lo que ve la SFU en las salas de voz. Se guardan en el mismo archivo diario
con `area: "servidor"` y `cli.platform: "servidor"`, sin IPs ni nombres visibles (`u` sale de `user-<id>`, o `0` en
eventos de sala; si es la conexión `-viewer`, `d.viewer: true`):

| Evento (`ev`) | Nivel | Campos en `d` |
| --- | --- | --- |
| `room_started` | `info` | `room` |
| `room_finished` | `info` | `room`, `secs` (duración, si consta la creación) |
| `participant_joined` | `info` | `room`, `viewer` (si aplica) |
| `participant_left` | `info` (`CLIENT_INITIATED`) / `warn` (otro motivo) | `room`, `viewer`, `reason` (`DisconnectReason`), `secs` conectado |
| `participant_connection_aborted` | `warn` | `room`, `viewer` |
| `track_published`, `track_unpublished` | `info` | `room`, `viewer`, `source` (`MICROPHONE`, `CAMERA`, `SCREEN_SHARE`…), `type`, `mime`, `simulcast`, `width`, `height` |

El resto de eventos (`egress`, `ingress`…) se ignoran. Con `CLIENT_LOGS_ENABLED=false` la ruta responde 404 y no guarda
nada.

LiveKit los envía porque `infra/livekit/arrancar.sh` (el arranque del contenedor) añade el bloque `webhook` a una
copia de su configuración con `LIVEKIT_WEBHOOK_KEY` (el nombre de la clave) y `LIVEKIT_WEBHOOK_URL` (por defecto
`http://127.0.0.1:3000/api/livekit/webhook`, porque LiveKit y el backend comparten la red de gluetun). LiveKit no
sustituye variables en su YAML, por eso no van en `livekit.yaml`. `LIVEKIT_WEBHOOK_URL=` (vacía) los desactiva; si
algo no cuadra, LiveKit arranca igual, sin webhooks.

## Cómo se envían

- La app guarda los eventos en una cola (500 como mucho) y los envía cada 30 s (`flushSec` de
  `/api/client-logs/config`), a los 2 s tras un error y al ocultar o cerrar la página.
- Sin sesión (401) o con el servidor desactivado (404) se vacía la cola y no se envía nada más.
- `POST /api/client-logs`: hasta 200 eventos y 64 KB por envío; cada usuario como mucho 1200 eventos cada 10 min.

## Dónde quedan

En el volumen de datos del backend, junto a la base de datos: `/data/client-logs/AAAA-MM-DD.jsonl` (UTC), una
línea JSON por evento:

```json
{"t":1766750400000,"lvl":"warn","area":"voz","ev":"call_stats","d":{"inLossPct":6.2,"rttMs":180,"peers":2},"rt":1766750401000,"u":5,"cli":{"platform":"desktop-windows","version":"2.15.0","os":"Windows 10/11"}}
```

Se borran los días de más de `CLIENT_LOGS_RETENTION_DAYS` (14) y un día deja de aceptar más al llegar a
`CLIENT_LOGS_MAX_MB_PER_DAY` (50 MB). `CLIENT_LOGS_ENABLED=false` lo desactiva (las apps dejan de enviar).

Para leerlos en el servidor:

```bash
docker exec discord2-backend sh -c 'cat /data/client-logs/$(date -u +%F).jsonl' | jq -c 'select(.lvl != "info")'
docker exec discord2-backend sh -c 'cat /data/client-logs/*.jsonl' | jq -c 'select(.area == "voz" and .u == 5)'
```

## Resumen rápido

`scripts/resumen-diagnostico.js` resume los archivos `.jsonl` (o la entrada estándar) por usuario, calidad de
llamada, audio del equipo, pantalla compartida, actualizaciones, reportes de usuarios, eventos del servidor,
peores momentos y errores de la app:

```bash
ssh servidor 'docker exec discord2-backend sh -c "cat /data/client-logs/*.jsonl"' | node scripts/resumen-diagnostico.js --desde 2026-12-26
```

Opciones disponibles: `--desde AAAA-MM-DD[THH:MM]`, `--hasta AAAA-MM-DD[THH:MM]`, `--usuario N`, `--area X` y
`--json` (salida estructurada). También acepta rutas locales:

```bash
node scripts/resumen-diagnostico.js --usuario 5 --area voz /ruta/a/2026-12-26.jsonl
```
