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
`PUBLIC_ORIGIN/api/auth/handoff?token=<código>`; el código es aleatorio (24 bytes), de un solo uso, caduca a los
60 s y vive en memoria (máximo 500 pendientes). Al canjearlo se pone en el host nuevo la misma cookie de la misma
sesión (misma caducidad, sigue revocable). La dirección de destino sale solo de la configuración, nunca de la
petición. Un enlace de mudanza que llegue desde otro sitio (`Sec-Fetch-Site: cross-site`) se ignora, para que nadie
meta a otro en su cuenta con un enlace. Android solo acepta como `next` esa ruta exacta. El log de accesos de
HomeServer tapa `token` y la cabecera `Location`.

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

### WebSocket

- Máximo `WS_MAX_CONNECTIONS_PER_USER` sockets abiertos por usuario (16); el siguiente se cierra con 4008.
- Solo se autentica con la cookie: `/ws?token=` ya no se acepta (el token acabaría en los registros de acceso).

### Playlist común

Lo que se añade a la playlist lo carga el navegador de todos los oyentes. Solo se aceptan enlaces `https:` a
hosts públicos (ni IPs privadas, ni `localhost`, ni nombres de una sola palabra de la red local); `http:` solo
para los sitios de medios conocidos (YouTube, SoundCloud…), cuyo enlace no carga el navegador directamente.
Las miniaturas de las listas guardadas siguen la misma regla.

## Escritorio (Electron)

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

- **Carpeta de descargas separada de la de archivos del chat.** Hoy `RELEASES_DIR` (lo que Caddy sirve en
  `/download`) y `FILES_HOST_DIR` (donde escribe el backend) tienen el mismo valor por defecto. Hoy no es
  explotable (las subidas van siempre a una subcarpeta y `/download` no sirve subcarpetas, y las actualizaciones
  van firmadas), pero conviene separarlas: crear la carpeta nueva, copiar a ella los instaladores, los
  `latest*.yml` y `old-releases/`, poner `RELEASES_DIR` en `.env` **y** exportarlo al publicar (los scripts de
  `scripts/` lo leen del entorno), y recrear `discord2-caddy`.
- **CSP obligatoria:** ver «Cabeceras».
