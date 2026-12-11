# Propuesta: que el AppImage publique a LiveKit en local

Estado: **opción A implementada** (rama `feat/publicar-local`, OK del usuario el 2026-12-05).

## Implementación (resumen)

- Verificación del prerrequisito: tal cual **no** se cumplía. LiveKit ata su UDP solo a la IP de
  `tun0`, así que lo que entra por `eth0` recibe *port unreachable*; por TCP la conexión se abre pero el
  mux de pion (por ufrag + IP local) nunca responde al STUN. Con un DNAT `eth0:<puerto>` →
  `<IP tun0>:<puerto>` dentro del namespace de gluetun funcionan UDP y TCP (probado con un LiveKit
  aislado y un cliente que añade el candidato `127.0.0.1`: par elegido en loopback, RTT 0).
- `infra/gluetun/local-rtc-rules.sh`: entrypoint de gluetun que escribe `/iptables/post-rules.txt`
  (DNAT + ACCEPT en INPUT para `eth0`) a partir de `WIREGUARD_ADDRESSES` y `AIRVPN_PORT_LIVEKIT`, y
  arranca gluetun. `DISCORD2_LOCAL_RTC=0` en `.env` lo desactiva.
- `docker-compose.yml`: el puerto RTC de LiveKit se publica solo en `127.0.0.1` del host (desde
  internet entra por `tun0`, no por ahí).
- `native-client/vendor/livekit` (livekit 0.7.53 vendorizado, `DISCORD2_PATCHES.md`): por cada
  candidato UDP del servidor, si `127.0.0.1:<puerto>` acepta TCP, añade los candidatos remotos
  `127.0.0.1:<puerto>` (UDP y TCP pasivo). En el PC de un amigo no hay nada escuchando, así que no
  cambia nada. `DISCORD2_LOCAL_RTC=0` en el entorno del AppImage lo desactiva.
- El SDK usa un único PeerConnection (`single_peer_connection`), así que tu audio y pantalla
  publicados y lo que recibes por el motor nativo van todos por loopback.
- El renderer de Electron (`frontend/src/utils/localRtcShortcut.ts`, con la comprobación del puerto en
  `desktop/src/localRtc.js`) hace lo mismo para las pantallas remotas que ves.
- Ruta de vuelta: añadir el candidato loopback junto al de la VPN no bastaba. El cliente comprueba los
  dos caminos desde el mismo socket, LiveKit (pion, rol controlled) ve dos pares con la misma prioridad
  y, al confirmarse una nominación con prioridad `>=`, cambia al último: el de la VPN (~180 ms). El
  cliente enviaba por loopback pero LiveKit le contestaba por la VPN. Arreglo, en el motor y en el
  frontend: cuando el servidor es local se **sustituyen** sus candidatos UDP (trickle y SDP) por los de
  loopback, se mantiene su TCP como respaldo y el cliente **no envía** sus propios candidatos (los
  retiene hasta 2 s mientras decide). Verificado en producción: 0 cambios de par.

### HTTP y WebSocket del cliente de escritorio (2026-12-11)

El atajo anterior solo cubre el RTC. Todo lo demás iba por el dominio, que resuelve a la IP pública de
AirVPN: el navegador del AppImage salía por la conexión de casa, entraba en AirVPN y bajaba por el
túnel, y las respuestas subían por él. Medido con los contadores de `tun0` de gluetun:

| Prueba | Por el dominio (antes) | Por 127.0.0.1 |
|---|---|---|
| `curl` 20 MB de `/download/` | 58,6 s, `tun0` tx +38 MB | 0,07 s, +0 |
| Electron `net.fetch` 10 MB, sin caché | 19–28 s, `tun0` tx +17–21 MB | 0,18 s, ~0 (ruido de fondo) |

Eso afecta a la página, el chat, la señalización de LiveKit del visor y, sobre todo, a lo pesado: el
proxy de audio de la lista, el Cine (HLS de Jellyfin) y los ficheros.

- Arreglo: `desktop/src/localServer.js`. Antes de `ready`, si el servidor guardado es un dominio
  `https`, un proceso hijo (Electron como Node, ~130 ms) abre TLS contra `127.0.0.1:<puerto>` con ese
  nombre y exige un **certificado válido para el dominio**. Solo si lo es se añade
  `--host-resolver-rules=MAP <dominio> 127.0.0.1`. En el PC de un amigo no hay nada en ese puerto (o el
  certificado no coincide) y no cambia nada. `DISCORD2_LOCAL_SERVER=0` lo desactiva.
- Límites:
  - Se decide al arrancar. Si la app arranca antes que el stack de Docker, esa sesión sigue por el
    túnel hasta reiniciar la app.
  - El motor nativo resuelve el dominio por su cuenta para la **señalización** (WebSocket de la
    crate `livekit-api`, no vendorizada): pocos kbps por el túnel. Sus medios (voz y pantalla) ya van
    por loopback (`local_rtc=true` en `screen-share sender stats`).
  - Un **navegador** normal en el PC del servidor no puede usar esto. Para su HTTP bastaría
    `127.0.0.1 <dominio>` en `/etc/hosts` (cambio del sistema), pero sus medios WebRTC seguirían por
    el túnel: `localRtcShortcut.ts` solo se activa en el escritorio.

### Windows (Docker Desktop), 2026-12-09

En Windows el atajo se decidía (`local RTC shortcut: LiveKit is on this PC`) pero nunca se usaba:
LiveKit elegía `tcp prflx <IP pública de casa>` → `198.44.159.43`, es decir, internet + AirVPN
(RTT 160–470 ms, BWE 0,3–4 Mbps, bajada a 540p).

- Causa: Windows aplica el modelo de **host estricto**. libwebrtc liga un socket por interfaz
  (p. ej. `192.168.1.184`) y Windows no deja enviar desde ese socket a `127.0.0.1`: `sendto` y
  `connect` fallan con WSAEADDRNOTAVAIL (`La dirección solicitada no es válida en este contexto`),
  en UDP y en TCP. Probado con sockets ligados a cada IP del PC. El contador del DNAT UDP de gluetun
  seguía a 0 tras 49 minutos de llamada: no llegaba ni un paquete. Linux sí lo permite, por eso
  en Fedora funcionaba. (La vista previa del renderer llegó a usar `tcp prflx 172.18.0.1` porque
  Chromium abre sus sockets TCP cliente sin ligarlos a una IP, pero ese par empata con el de la VPN
  y LiveKit cambiaba a la VPN.)
- Lo que sí funciona: un socket ligado a `192.168.1.184` puede enviar a `192.168.1.184`. Con el
  puerto publicado en todas las interfaces, Docker Desktop lo entrega a gluetun por `eth0` con
  origen `172.18.0.1` (el DNAT `-i eth0` coincide y la respuesta vuelve por `eth0`). Probado
  con un contenedor desechable con eco UDP/TCP.
- Arreglo:
  - `docker-compose.windows.yml` publica el puerto RTC en `0.0.0.0` (solo Windows; queda
    accesible desde la red de casa, como HTTPS y Neko; desde internet sigue entrando por `tun0`).
  - El motor (`local_rtc.rs`) y el frontend (`localRtcShortcut.ts`, con
    `discord2Desktop.localRtcHosts` de `desktop/src/localRtc.js`) añaden, además de `127.0.0.1`,
    el candidato `<IP propia en la ruta al servidor>:<puerto>` (UDP y TCP pasivo, prioridad un poco
    menor que loopback). En Linux ese candidato simplemente falla.
  - Las ofertas de renegociación llevan los candidatos ya recogidos (libwebrtc y Chromium los
    copian en cada oferta nueva): por eso LiveKit veía todos los candidatos del cliente aunque no
    se enviaran por trickle. Ahora, con servidor local, se quitan las líneas `a=candidate` de las
    ofertas/respuestas que se envían.
  - `resolution_adapt.rs`: no baja de resolución durante los primeros 20 s (arranque del BWE).

### Vídeo en negro con la ruta local (2026-12-09, mismo día)

Al probar el atajo, el envío iba perfecto (RTT 0–2 ms) pero la pantalla compartida salía en negro para todos.
No era la ruta: en un laboratorio (LiveKit desechable en Docker Desktop + motor + suscriptor web)
VP8 por software se veía por la misma ruta y H.264 por VAAPI no, con o sin atajo. LiveKit registraba
`sending PLI for layer lock` cada 200 ms: vaon12 solo escribe SPS/PPS antes del primer IDR, los IDR
forzados por PLI salen sin ellos y LiveKit no reconoce un fotograma clave H.264 sin SPS. Con la VPN el
ajuste de resolución reiniciaba el codificador a los ~10 s (SPS nuevo) y la imagen acababa apareciendo;
con la ruta local no bajaba nunca. Arreglo: parche 10 de `native-client/vendor/webrtc-sys` (SPS/PPS delante de cada fotograma clave).

Estado original de la propuesta:

## Problema

LiveKit corre en el mismo PC que el AppImage, dentro de la red de `gluetun`, y solo anuncia
candidatos ICE en `tun0`, es decir, la IP pública de AirVPN (`infra/livekit/livekit.yaml`,
`rtc.interfaces.includes: [tun0]`). Por eso, cuando compartes pantalla desde el AppImage, el vídeo hace:

```
AppImage ──(subida ISP)──▶ servidor AirVPN (Florida) ──(túnel)──▶ LiveKit (tu PC)
LiveKit ──(túnel, subida ISP)──▶ Florida ──▶ cada espectador
```

Tu subida carga **1 + N** copias del stream (N = espectadores), y la del emisor es pura vuelta
inútil, con ~170 ms de RTT añadidos. Con 1080p60 a 10 Mbps y un espectador son ~20 Mbps sobre un
túnel que medimos en ~12 Mbps: de ahí las ráfagas de pérdidas y los congelones que quedan.

## Objetivo

Que **solo la publicación del AppImage** vaya directa a LiveKit por la máquina local (localhost o
red de Docker), sin pasar por la VPN. Los espectadores remotos siguen entrando por AirVPN, así que tu
IP sigue oculta: nada nuevo se expone a internet.

## Opciones

### A. Candidato local añadido por el motor nativo (recomendada)

1. `gluetun` ya publica el puerto RTC de LiveKit en el host (`ports: AIRVPN_PORT_LIVEKIT/udp+tcp`).
   Habría que limitarlo a `127.0.0.1` si no se usa desde fuera del host (hoy escucha en todas las
   interfaces del host, aunque solo AirVPN lo reenvía desde internet).
2. Cuando el motor nativo se conecta a una sala y detecta que el servidor está en el mismo PC
   (por ejemplo, un endpoint del backend `GET /api/livekit/local-hint` que solo responde a peticiones
   desde loopback, o una variable `DISCORD2_LOCAL_LIVEKIT=127.0.0.1:<puerto>`), añade al
   PeerConnection **publicador** un candidato ICE remoto `127.0.0.1:<puerto>` (UDP y TCP) con el
   mismo ufrag/pwd que anunció LiveKit.
3. ICE prueba ese candidato. Si responde (RTT < 1 ms), WebRTC lo elige automáticamente; si no,
   sigue usando el de la VPN como hoy. Sin cambios para nadie más.

**Prerrequisito a verificar primero (1 h):** que el socket UDP/TCP multiplexado de LiveKit acepte
paquetes que llegan por la interfaz `eth0` del contenedor (vía el reenvío de puertos de Docker),
aunque solo *anuncie* candidatos de `tun0`. Si no los acepta, habría que añadir `eth0` a
`rtc.interfaces` solo para escuchar, que es justo lo que el comentario actual dice que dio problemas
de deduplicación de candidatos: habría que probarlo con cuidado.

- Coste: medio (Rust en `native-client/src/livekit_client.rs`, hay que ver si el SDK `livekit 0.7`
  permite añadir candidatos remotos o si hace falta parchear también ese crate).
- Riesgo: bajo para los espectadores (no cambia lo que ven); el peor caso es que el candidato no
  conecte y todo siga como hoy.

### B. Un segundo puerto RTC de LiveKit solo para loopback

Configurar LiveKit con un listener adicional en la red de Docker y que el backend entregue al
AppImage local un token/URL distintos. LiveKit no tiene listeners por cliente, así que en la práctica
supone un segundo nodo o cambiar `rtc.interfaces` globalmente. Más invasivo que A.

### C. Sacar el UDP de LiveKit fuera de la VPN (descartada)

La mayor ganancia (también para los espectadores), pero expone tu IP real. Lo descartaste.

## Ganancia esperada

- Subida: de (1 + N) × bitrate a N × bitrate. Con un espectador, la mitad.
- La estimación de ancho de banda del emisor dejaría de caer a ~3 Mbps por la congestión del túnel,
  así que la calidad (QP) sería estable.
- Medición de referencia: ver `docs/mediciones-pantalla-compartida.md`.

## Siguiente paso propuesto

Hacer la verificación del prerrequisito de la opción A sin tocar la configuración en producción
(contenedor de prueba). Con el resultado, implementar A en su propia rama.
