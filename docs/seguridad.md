# Seguridad del despliegue

Qué protege a Discord 2 en el borde (Caddy) y en el backend, y qué variables lo ajustan. Todos los servicios
comparten la red de `gluetun` (o del contenedor `discord2-red` en autoalojado): cualquier contenedor que se
añada a esa red ve el `127.0.0.1` de los demás. Por eso nada sensible escucha en un puerto de loopback sin
autenticación.

## Caddy

### API de administración: solo socket unix

El bloque global de los dos Caddyfile (`infra/caddy/` e `infra/autoalojado/caddy/`) pone
`admin unix//run/caddy/admin.sock`. Así la API no está en `127.0.0.1:2019`, donde cualquier proceso de la red
compartida podía leer la configuración (con los `{$…}` ya sustituidos, tokens incluidos) o cargar otra con una
cabecera `Origin` falsa. El socket vive en un `tmpfs` del servicio `caddy` (`/run/caddy`, modo 0700,
`docker-compose.yml`): solo lo ve ese contenedor. Caddy no crea la carpeta del socket por su cuenta.

Recargar la configuración sin cortar conexiones:

```
docker exec discord2-caddy caddy reload --config /etc/caddy/Caddyfile --address unix//run/caddy/admin.sock
```

**Ojo al cambiar el propio `Caddyfile`:** se monta como archivo suelto (solo lectura). Copiarlo con `git archive | tar`
o `cp` crea un archivo nuevo y el contenedor sigue viendo el antiguo, así que la recarga no cambia nada. Tras
actualizar el `Caddyfile`, usar `docker restart discord2-caddy` (vuelve a montar por la ruta; corta unos segundos
todos los sitios). La recarga sin corte sirve para lo que va en carpetas montadas (`sitios/`, `extra-discord2/`).
Para recargar sin corte, escribir el contenido dentro del archivo existente, que conserva el mismo inodo
(`git archive main infra/caddy/Caddyfile | tar -xO > /srv/discord2/infra/caddy/Caddyfile`), y luego `caddy reload`.

Las rutas que solo piden los escáneres (cualquier tramo que empiece por punto, como `/.env` o `/.git/config`, y
`*.php`) responden 404 (`@sondeos`). Sin esa regla la web devolvía su `index.html` con 200 y los registros y
CrowdSec las veían como aciertos. `/.well-known/` queda fuera de la regla.
Lo mismo pasa con `infra/livekit/livekit.yaml`: tras cambiarlo, `docker restart discord2-livekit`.

Un anfitrión que use su propia imagen de Caddy hereda el `tmpfs` del compose; si lo sustituye, debe crear
`/run/caddy` de otra forma.

### Punto de extensión `extra-discord2/`

El snippet `(discord2)` hace `import extra-discord2/*.caddy`, así que cada archivo de esa carpeta
(`/etc/caddy/extra-discord2/` dentro del contenedor) entra en todos los sitios de Discord 2. Sirve para que
el anfitrión añada, por ejemplo, un registro de accesos y un bouncer de CrowdSec sin tocar el repo. Sin
archivos, Caddy solo avisa (`No files matching import glob pattern`). Los archivos deben llevar directivas
literales, no `import` de snippets definidos más abajo en el Caddyfile.

### Cabeceras

En el snippet `(discord2)`:

- `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy:
  strict-origin-when-cross-origin`.
- `Content-Security-Policy: frame-ancestors 'self'; object-src 'none'; base-uri 'self'; form-action 'self'`:
  evita que otro sitio meta la app en un marco (clickjacking) y no limita scripts ni conexiones.
- `Content-Security-Policy-Report-Only` con la política completa (scripts propios y de YouTube, WebAssembly
  del supresor de ruido, `wss:` para LiveKit, imágenes y medios `https:`/`data:`/`blob:`, marcos propios y de
  YouTube). No se aplica todavía: la app Android (Capacitor) y Electron inyectan código en la página y la
  playlist carga medios de cualquier sitio público, y una CSP mal ajustada deja la app en blanco solo en
  algunos clientes. Para pasarla a obligatoria: abrir la consola en web, Electron y Android con llamadas,
  pantalla compartida, pizarrón, stickers, cine y playlist; si no sale ningún aviso «Report Only», cambiar el
  nombre de la cabecera a `Content-Security-Policy` (sustituyendo la mínima).
- Las cabeceras con `?` solo se ponen si el backend no puso la suya (las descargas llevan su propia CSP
  `sandbox`).
- Se quitan `Server` y `X-Powered-By`; nginx además tiene `server_tokens off`.
- `Strict-Transport-Security: max-age=31536000` solo en sitios con certificado público (en
  `infra/caddy/Caddyfile` y en `infra/autoalojado/caddy/tls/{cloudflare,duckdns,http}.caddy`). Con
  `tls internal` no: el navegador no dejaría aceptar el aviso del certificado.

## Red: todo en loopback

| Servicio | Escucha | Variable |
| --- | --- | --- |
| backend | `127.0.0.1:3000` | `BACKEND_HOST` (por defecto `127.0.0.1`; la imagen también) |
| frontend (nginx) | `127.0.0.1:80` | `FRONTEND_LISTEN` → `NGINX_LISTEN` (plantilla `frontend/nginx.conf.template`) |
| LiveKit | `:7880` (señalización), RTC por el túnel | sin cambio: su API exige claves y fijar `bind_addresses` puede romper RTC |

Caddy está en la misma red y los alcanza por `127.0.0.1`. Ningún otro contenedor de la red llega al backend
sin pasar por Caddy.

## Backend

### IP del cliente (`TRUST_PROXY`)

Por defecto `loopback`: el backend solo lee `X-Forwarded-For` cuando la conexión viene de `127.0.0.1`/`::1`
(Caddy), y entonces toma lo último que añadió Caddy. Caddy lo fija a `{client_ip}` (`header_up`), nunca a lo que
mande el cliente: es la IP de la conexión, o la de `Cf-Connecting-Ip` solo si la conexión llega desde un proxy de
confianza que declare el anfitrión (los rangos de Cloudflare, ver [autoalojar.md](autoalojar.md#detrás-de-cloudflare-dirección-sin-puerto)). Valores posibles: `loopback` (o una lista de IPs/CIDR),
un número de saltos, `false` (usar la IP del socket) o `true` (fiarse de cualquiera; **no usar**: cualquier
cliente elegiría su IP y se saltaría los límites de intentos por IP).

### CSRF entre subdominios

`SameSite=Lax` trata como mismo sitio a todos los subdominios del dominio padre. `backend/src/csrf.ts`
rechaza con 403 las peticiones que cambian estado (todo salvo GET/HEAD/OPTIONS) cuyo `Origin` no sea el
propio host de la petición ni uno de `ALLOWED_ORIGINS`, o que lleguen sin `Origin` con
`Sec-Fetch-Site: same-site/cross-site`. La web, Electron y la WebView de Android cargan la página desde el
propio servidor, así que sus peticiones son del mismo origen. Las peticiones nativas sin `Origin` (el aviso de
salida de llamada de Android, scripts con `Authorization: Bearer`) siguen funcionando: ninguna página puede
hacerlas en nombre del usuario. El WebSocket ya comprobaba `Origin` contra `ALLOWED_ORIGINS`.

### Cookie de sesión `__Host-d2_session`

Con cookies `Secure` (producción) la sesión va en `__Host-d2_session`: el navegador solo la acepta del origen
exacto, sin `Domain`, así que un subdominio hermano no puede plantarla ni pisarla. En desarrollo (sin HTTPS)
se sigue llamando `d2_session`.

Migración sin cerrar sesiones: mientras `SESSION_COOKIE_LEGACY=true` (por defecto), una petición que solo
trae la cookie antigua con un token válido recibe la nueva con el mismo token y la misma caducidad, y la
antigua se borra. Cuando todos los clientes hayan entrado una vez tras actualizar, poner
`SESSION_COOKIE_LEGACY=false`: desde entonces una `d2_session` plantada desde otro subdominio se ignora.

### Mudanza de dirección (`PUBLIC_ORIGIN`)

`backend/src/routes/server.ts`. `GET /api/server/move`, con sesión, redirige a
`PUBLIC_ORIGIN/api/auth/handoff?token=<código>`. El código:

- es aleatorio (24 bytes), de un solo uso y caduca a los 60 s;
- vive en memoria: como mucho 500 pendientes y **3 por usuario** (uno nuevo expulsa el más viejo de ese usuario,
  así que nadie vacía la tabla de los demás pidiendo códigos en bucle);
- **va atado al navegador que lo pidió** cuando las dos direcciones comparten dominio padre (`yo.example.com` →
  `concord.example.com`): ese navegador recibe un valor aleatorio en la cookie HttpOnly `__Secure-d2_handoff`
  (`Domain` = el padre común, `Path=/api/auth/handoff`, 60 s), y el código solo vale con ella. Un enlace pegado en
  el chat o un código leído por un script no sirven en otro navegador. Si el padre común es un sufijo público
  (dos subdominios de un DNS dinámico) el navegador rechaza esa cookie: entonces hay que poner
  `HANDOFF_BIND_COOKIE=false` y la mudanza queda solo con las reglas siguientes.

Al canjearlo se pone en el host nuevo la misma cookie de la misma sesión (misma caducidad, sigue revocable) y
también la marca de dispositivo conocido `__Host-d2_known` (ver «Intentos de entrar»), porque el código prueba que
ese navegador tenía la sesión. La dirección de destino sale solo de la configuración, nunca de la petición.

El canje se ignora (redirige a `/`, al login, sin gastar el código salvo en el último caso):

- si la navegación no parece una mudanza (Fetch Metadata): nunca vale `cross-site` (enlace en otro sitio),
  `same-origin` (enlace dentro de la propia app) ni la falta de cabecera. Los flujos reales mandan:
  - navegador y escritorio: la página de la dirección antigua navega por script a `/api/server/move`, que redirige:
    `Sec-Fetch-Site: same-site` y sin `Sec-Fetch-User` (no hay clic);
  - Android: el cascarón abre el enlace con `WebView.loadUrl`: `Sec-Fetch-Site: none`. Desde la 2.14 añade
    `X-Discord2-Client: android/<versión>`; los cascarones anteriores no mandan `Sec-Fetch-User`.

  Sin atadura (direcciones sin padre común o `HANDOFF_BIND_COOKIE=false`) se exige además eso: `same-site` sin
  clic, o `none` sin clic o con la cabecera del cascarón. Un enlace pulsado, escrito o pegado lleva
  `Sec-Fetch-User: ?1`;
- si ese navegador ya tiene en el host nuevo una sesión válida de **otra** cuenta: un código nunca cambia la
  cuenta por debajo (login CSRF / fijación de sesión);
- si el código es desconocido, está usado, ha caducado o le falta la cookie de atadura correcta.

`POST /api/server/handoff` (el código en JSON) solo responde al cascarón Android, que lo reconoce por la marca
`Discord2Android/` de su User-Agent (un script no puede cambiar el User-Agent en un navegador). Navegador y
escritorio se mudan con el `GET`, cuya redirección un script no puede leer. Así, un XSS en la dirección antigua no
convierte la cookie HttpOnly en un código canjeable desde otro navegador.

Límites que quedan: Fetch Metadata solo protege a la víctima (quien tiene un código puede falsear las cabeceras
desde su propio cliente), así que sin atadura un XSS dentro del cascarón Android aún podría sacar un código; con la
atadura no, porque la cookie es HttpOnly. Android solo acepta como `next` la ruta exacta de la mudanza. El log de
accesos de HomeServer tapa `token` y la cabecera `Location`.

### Intentos de entrar

- Por IP: `LOGIN_MAX_FAILURES_PER_IP` en `LOGIN_FAILURE_WINDOW_SEC`.
- Por cuenta: `LOGIN_MAX_FAILURES_PER_USER`, pero **no afecta a dispositivos donde ya se entró en esa
  cuenta**. Al entrar o registrarse, el navegador recibe la cookie `__Host-d2_known` (`d2_known` sin HTTPS):
  hasta 5 cuentas, cada una con un HMAC del `JWT_SECRET`. No es una credencial (no abre sesión ni sustituye
  la contraseña) y sobrevive a cerrar sesión. Así, quien conozca un nombre de usuario puede frenar intentos
  desde dispositivos nuevos, pero no dejar fuera a su dueño. Los fallos desde un dispositivo conocido solo
  cuentan para el límite por IP.

### LiveKit

- Los tokens duran `LIVEKIT_TOKEN_TTL_SEC` (15 min por defecto): solo tienen que servir para conectar; con la
  conexión abierta, LiveKit renueva el token al cliente.
- Cerrar una sesión (salir, «Sesiones») saca al usuario de las salas de LiveKit salvo de las que sigue desde
  otra sesión; cambiar la contraseña lo saca de todas menos de las de la sesión que la cambió. Un token robado
  deja de servir aunque no haya caducado.
- `POST /api/voice/leave`: como mucho uno cada 5 s por sesión (429 con `Retry-After`).
- El token de voz no da `canPublishData`: el chat, la playlist, el pizarrón y los stickers van por el
  WebSocket, y nada usa los canales de datos de LiveKit.
- `GET /api/server` anuncia `livekitUrl` (público, no es secreto) para que el cascarón de escritorio sepa a qué
  LiveKit puede conectar el motor (ver «Escritorio»).

### WebSocket

- Máximo `WS_MAX_CONNECTIONS_PER_USER` sockets abiertos por usuario (16); el siguiente se cierra con 4008.
- Solo se autentica con la cookie: `/ws?token=` ya no se acepta (el token acabaría en los registros de acceso).
- El control de errores de cada socket se pone antes de decidir si se acepta: una conexión rechazada también puede
  recibir datos no válidos.

### Playlist común

Lo que se añade a la playlist lo carga el navegador de todos los oyentes. Solo se aceptan enlaces `https:` a
hosts públicos (ni IPs privadas, ni `localhost`, ni nombres de una sola palabra de la red local); `http:` solo
para los sitios de medios conocidos (YouTube, SoundCloud…), cuyo enlace no carga el navegador directamente.
Las miniaturas de las listas guardadas siguen la misma regla.

Además, al añadir un enlace (`playlist:add` y `playlist:addMany`) el backend **resuelve el nombre** y lo rechaza si
apunta a una IP privada, de loopback, link-local, CGNAT… o si no resuelve (`192-168-1-1.nip.io`, `localtest.me`, un
dominio propio con un registro A a la LAN). El veredicto de cada host se guarda 60 s y cada consulta espera como
mucho 3 s; los sitios de medios conocidos y las IPs literales no la necesitan (`checkSharedMediaUrls` en
`backend/src/urls.ts`). Límite: es la resolución del servidor en ese momento. Un nombre cuyo DNS cambie después
(*DNS rebinding*) o que un oyente resuelva distinto aún puede llevar su navegador a otra parte; exigir `https:` hace
que un equipo de la LAN sin certificado válido corte en el TLS. Cerrarlo del todo exigiría que el servidor hiciera
de intermediario de todo el audio.

### Archivos del chat

- `USER_FILES_QUOTA_MB` (0 = sin cuota, por defecto): lo que un usuario puede guardar en total, contando lo ya
  subido y sus subidas en curso (413).
- `FILES_MIN_FREE_MB` (1024 por defecto): una subida se rechaza (507) si, contando lo que aún falta por escribir de
  todas las subidas en curso, dejaría el disco de archivos por debajo de ese margen. Una subida en una sola
  petición sin `Content-Length` se corta donde se acaba el sitio.
- Los `.part` viven en `FILES_DIR/.uploads` (no aparece en la lista de carpetas) y la carpeta de destino se crea
  al completar: una subida cancelada o abandonada no deja carpetas.
- Los `.part` que nadie va a terminar (caída, `kill -9`, corte de luz) se borran al arrancar (en toda la carpeta
  de archivos, también los de versiones anteriores) y cada 5 min en `.uploads`, si llevan 30 min sin escribirse.
- `/api/uploads/:id` sirve las imágenes con `nosniff` y `Content-Security-Policy: default-src 'none'; sandbox`:
  aunque los bytes no fueran una imagen, nunca se ejecutan como página.

### Sonido de «Llamar a todos»

- Solo el admin lo sube o lo quita (`/api/ring-sound`, 401/403 al resto).
- El tipo se decide por los bytes (`backend/src/ringAudio.ts`), no por la extensión ni el `Content-Type`: un
  `.mp3` que es HTML o PHP se rechaza (400). Como mucho 5 MB (413) y 60 s (400); el MP4 debe traer pista de
  audio. WebM se mide con `ffprobe` y la lista blanca de entradas de siempre (`SAFE_INPUT_ARGS`).
- Se guarda en el volumen de datos (`RING_CACHE_DIR`), nunca en la imagen, y solo el último: el anterior se borra.
  `/api/media/ring` lo sirve con sesión, `nosniff` y el tipo detectado.

## Escritorio (Electron)

- **Compartir pantalla sin clic.** Con clic (el gesto lo lee el preload en su mundo aislado) la orden pasa tal
  cual. Sin clic, en Windows y macOS el cascarón pregunta con un diálogo nativo que nombra la fuente; en Linux la
  orden se manda con `choose_source: true`, que hace que el motor olvide el `restore_token` del portal y abra su
  selector: una sola confirmación. Antes Linux se daba por «siempre con portal», pero desde la 2.12 el motor
  reutiliza el token y comparte la pantalla recordada sin diálogo (`desktop/src/screenShareConsent.js`).
- **`join_room`** solo conecta el motor a `wss://` del host del servidor configurado o del `livekitUrl` que ese
  servidor anuncia en `GET /api/server` (lo pide el proceso principal, no la página; `ws:` solo a loopback, para
  desarrollo). Con un servidor anterior que no lo anuncia, solo el host del propio servidor
  (`desktop/src/livekitHosts.js`, `policy.js`).
- **Redirecciones:** el puente nativo y los permisos solo valen para el servidor configurado. Si una redirección
  lleva la ventana a otro origen, la página carga sin funciones nativas; la única forma de cambiar de servidor
  sin pasar por el selector es la mudanza deliberada (`/api/server/move`).
- **Atajos globales:** necesitan Ctrl, Alt o Super, o una tecla F. `Shift+letra` ya no vale: quitaría una
  mayúscula al resto del sistema durante la llamada y dejaría a la página saber cuándo se pulsa.

Fusibles de Electron (`electronFuses` en `desktop/electron-builder.yml`, se aplican al empaquetar): el binario
no se puede usar como un Node cualquiera (`ELECTRON_RUN_AS_NODE`, `--inspect`) ni acepta `NODE_OPTIONS`, y solo
carga la app desde su `app.asar` (en Windows, además, con la integridad comprobada). Comprobar en un paquete:
`node -e "require('@electron/fuses').getCurrentFuseWire('dist/linux-unpacked/discord2').then(console.log)"`
desde `desktop/`. `enableCookieEncryption` sigue apagado: en Linux depende de KWallet/libsecret y podría cerrar
sesiones o pedir la contraseña del monedero; probarlo aparte antes de activarlo.

## Android

`allowBackup="false"` y `dataExtractionRules` que lo excluyen todo: las cookies de sesión de la WebView no van
a la copia de Google ni pasan a otro teléfono. Cambia con una versión nueva del APK.

## Pendiente

- **`tar` en la cadena de electron-builder** (aviso alto, solo al empaquetar en la máquina de Alex):
  `app-builder-lib` y `node-gyp` piden `tar@^7` y el arreglo está en `tar@8`, un salto de versión mayor que habría
  que forzar con `overrides` y probar con un empaquetado completo de Linux y de Windows. Los avisos moderados de
  `minimatch` y `semver` en esa cadena solo se quitan bajando a electron-builder 25 o esperando a la 27. No llegan
  al paquete instalado.
- **`cargo audit`** del motor nativo: no hay `cargo` en el host; se haría dentro del contenedor de
  `scripts/build-linux-desktop.sh`.

- **Carpeta de descargas separada de la de archivos del chat.** Hoy `RELEASES_DIR` (lo que Caddy sirve en
  `/download`) y `FILES_HOST_DIR` (donde escribe el backend) tienen el mismo valor por defecto. Hoy no es
  explotable (las subidas van siempre a una subcarpeta y `/download` no sirve subcarpetas, y las actualizaciones
  van firmadas), pero conviene separarlas: crear la carpeta nueva, copiar a ella los instaladores, los
  `latest*.yml` y `old-releases/`, poner `RELEASES_DIR` en `.env` **y** exportarlo al publicar (los scripts de
  `scripts/` lo leen del entorno), y recrear `discord2-caddy`.
- **CSP obligatoria:** ver «Cabeceras».
