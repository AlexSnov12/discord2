# App Android: avisos y actualizaciones

La app Android (`mobile/`) se llama **Concord** (internamente sigue siendo Discord 2: `applicationId`
`com.yoylosx.discord2`, la firma y el feed no cambian, así que la app instalada se actualiza sola). Carga la web del
servidor elegido (ver [ARQUITECTURA.md](ARQUITECTURA.md)). Aquí van las piezas que necesitan algo en el servidor: los
avisos push, la auto-actualización y la mudanza de dirección.

**Mudanza de dirección:** si el servidor declara `PUBLIC_ORIGIN` y la app tiene guardada otra de sus direcciones,
la web llama a `Shell.setServer({url, next})`: la app comprueba la dirección nueva, la guarda y se recrea. Desde la
2.13, `next` (solo la ruta exacta `/api/auth/handoff?token=…`) se abre una vez para conservar la sesión; las
versiones anteriores ignoran `next` y piden entrar otra vez. El backend ata el código a la WebView con una
cookie y solo da el código en JSON (`POST /api/server/handoff`) al cascarón (marca `Discord2Android/` del
User-Agent); desde la 2.14 la carga lleva además la cabecera `X-Discord2-Client: android/<versión>` (ver
[seguridad.md](seguridad.md#mudanza-de-dirección-public_origin)).

## Avisos push por ntfy (sin Google)

Qué avisa: te mencionan (`@nombre`), te responden, alguien escribe `@todos`/`@everyone`, o «Llamar a todos» desde
una sala de voz. No avisa al autor, ni a quien no puede ver un canal NSFW (y en esos canales el aviso no lleva el
texto), ni a quien ya está mirando la app (tiene la web abierta y visible). Discord 2 no tiene mensajes directos.

Cómo funciona:

1. Al entrar (o al volver la app al frente), la web llama a `POST /api/push/devices`. El backend crea, una vez por
   sesión, un tópico aleatorio `<NTFY_TOPIC_PREFIX><24 bytes base64url>` (tabla `push_devices`, se borra con la
   sesión al cerrar sesión o caducar) y devuelve `{server: NTFY_PUBLIC_URL, topic}`.
2. La web se lo pasa al plugin nativo `Push`. `PushService` (servicio en primer plano, tipo `remoteMessaging` en
   Android 14+) mantiene abierta la suscripción `GET <server>/<topic>/json?since=<último id>` y muestra cada
   mensaje como notificación (canales «Menciones y respuestas» y «Llamadas»). Reconecta con espera creciente y al
   cambiar de red; `PushPollJob` cada 15 min lo reabre o sondea (`poll=1`) si Android no deja arrancarlo, y
   `BootReceiver` lo arranca al encender el teléfono. Con la app delante no se muestran avisos.
3. El backend publica en ntfy (`POST <NTFY_URL>/` con JSON y `Authorization: Bearer <NTFY_TOKEN>`) solo a los
   destinatarios que no están mirando: cada cliente (navegador, escritorio y la propia app) dice por el
   WebSocket si su pantalla está a la vista (`client:visibility`); el que no lo dice, o una pestaña oculta, una
   ventana minimizada o en la bandeja, no cuenta. «Llamar a todos» avisa al móvil como mucho una vez cada 45 s
   por usuario (dentro de la app sigue sonando cada vez). Al cerrar sesión la app borra su tópico
   (`DELETE /api/push/devices/current`).

Cómo se ven (cascarón 2.12+, `push/PushNotifications.java`):

- **Menciones y respuestas:** icono propio monocromo (`res/drawable/ic_stat_d2.xml`, el casete de la app) y
  agrupadas por canal bajo un aviso resumen con las últimas líneas (suena una vez por grupo, no por mensaje).
  Tocar uno abre la app **en ese canal**: el intent lleva el id (`ch-<id>` de las etiquetas) y el plugin `Push` se
  lo pasa a la web con el evento `open` (guardado hasta que la web se suscribe, para el arranque en frío;
  `useAndroidNotices` en `frontend/src/utils/androidShell.ts`). Al leer un canal con la app delante, la web pide
  `Push.clearChannel` y sus avisos desaparecen.
- **«Llamar a todos»:** suena con el tono de llamada (canal «Llamadas», id `llamadas2`; el antiguo `llamadas`, que
  sonaba como un mensaje, se borra: un canal creado no cambia de sonido), trae **Unirme** (abre la app y entra en la
  sala de voz) e **Ignorar**, y caduca sola a los 45 s. Sin `fullScreenIntent` (desde Android 14 es un permiso
  especial). El sonido que el admin sube en Configuración → «Servidor» suena dentro de la app (el aviso de la web, que
  la WebView descarga del servidor en cada llamada); el aviso push en segundo plano sigue con el tono del sistema.
- **Llamada en curso** (`CallService`): notificación con estilo de llamada (`CallStyle`: en Android 12+ la pastilla
  de la barra de estado con el tiempo y Colgar en rojo), con cronómetro desde que se entró y un solo botón más,
  Silenciar / Activar micro. Si el sistema rechaza el estilo, queda una notificación normal con los dos botones.
- El icono adaptativo tiene capa `<monochrome>` para los iconos temáticos de Android 13+.

El APK no lleva ningún secreto: el token de publicación solo lo tiene el backend, y el tópico (lo único que
conoce el móvil) es imposible de adivinar y solo sirve para leer los avisos de esa sesión.

### Qué configurar en el servidor ntfy

- Un usuario para el backend con escritura en `d2_*` (o el prefijo elegido) y su token → `NTFY_TOKEN`.
- Lectura anónima en `d2_*` (los móviles no tienen cuenta): `ntfy access everyone 'd2_*' read-only` y
  `ntfy access <usuario-backend> 'd2_*' write-only`. Con `auth-default-access: deny-all` no se puede listar
  ni leer ningún otro tópico.
- En el `.env` de Discord 2: `NTFY_URL` (y `NTFY_PUBLIC_URL` si el móvil lo alcanza por otra dirección) y
  `NTFY_TOKEN`; luego `scripts/rearmar.sh`. Sin `NTFY_URL` todo sigue igual y `/api/push/config` dice
  `{enabled: false}`.

En el móvil conviene quitar la optimización de batería para la app (la app lo pide una vez); en Xiaomi además
«Inicio automático» y «Sin restricciones» en el ahorro de batería de la app.

## WebView robusta

- Fondo oscuro (`mx_asfalto`) en la WebView desde el arranque (`ShellConfig`): sin destello blanco entre el splash
  y la web.
- Si Android mata el renderizador de la WebView (memoria con la pantalla apagada) o falla, `MainActivity` lo atiende
  (`onRenderProcessGone` → `true`): para el servicio de llamada de esa página y recrea la actividad con una WebView
  nueva. Antes Android cerraba la app entera.
- Durante una llamada el renderizador tiene prioridad «importante» también sin verse
  (`RendererPriority.java`, `setRendererPriorityPolicy`); al colgar vuelve a la de siempre.

## Auto-actualización del APK

Igual que la app de escritorio: la app lee `<servidor>/download/latest-android.yml` como mucho cada 6 h y, si hay
una versión más nueva **con firma válida**, ofrece «Actualizar / Ahora no». Descarga el APK del mismo servidor,
comprueba su sha512, y lo instala con `PackageInstaller` (la primera vez Android pide permitir «instalar apps»).
Durante una llamada no consulta ni ofrece nada (instalar cierra la app y cortaría la voz): lo hace al volver después.

- El feed tiene `version`, `path`, `sha512`, `size` y `discord2Signature`: la misma firma Ed25519 que escritorio
  (`discord2-update-v1\n<versión>\n<sha512>\n`, claves de `desktop/src/updateKeys.js`, ver
  [actualizaciones-firmadas.md](actualizaciones-firmadas.md)). El verificador está en Java puro
  (`update/Ed25519.java`) porque Android solo trae Ed25519 desde la API 33.
- El `versionCode` sale de la versión firmada: mayor·10000 + menor·100 + parche (2.11.0 → 21100). La app no se fía
  de ningún campo sin firmar.
- Además, Android exige que el APK nuevo venga firmado con **el mismo certificado** que el instalado.

### Publicar el APK

```
scripts/publicar-android.sh [--sin-publicar]
```

Compila el APK de publicación con la versión de `desktop/package.json`, lo firma con el keystore de Android
(variables `DISCORD2_ANDROID_KEYSTORE`, `DISCORD2_ANDROID_KEYSTORE_PASSWORD`, `DISCORD2_ANDROID_KEY_ALIAS`,
`DISCORD2_ANDROID_KEY_PASSWORD`, o el archivo `~/.config/discord2/android-firma.env` con permisos 600), escribe
y firma `latest-android.yml`, y copia a `$RELEASES_DIR` `Discord2-<versión>.apk`, `discord2.apk` (enlace estable
para la primera instalación: `<servidor>/download/discord2.apk`) y el feed, en ese orden. Caddy sirve
`/download/*.apk` y `/download/latest-android.yml`.

Antes de compilar instala las dependencias exactas de `mobile/` (`npm ci --prefer-offline`) y pasa sus pruebas Java
(`npm --prefix mobile test`; `scripts/lanzar-version.sh` también las pasa antes de subir la versión). Después
compara la huella SHA-256 del certificado del APK con la de siempre y, si no coincide, no publica (con otro keystore
ningún móvil podría actualizar). La de referencia es `DISCORD2_ANDROID_CERT_SHA256`, o la guardada en
`~/.config/discord2/android-cert.sha256`, o la del `discord2.apk` ya publicado; la primera vez se guarda. Es una
huella pública (la lleva cualquier APK), no un secreto. Ver la de un APK:
`apksigner verify --print-certs Discord2-X.Y.Z.apk`.

Se ejecuta después de `scripts/lanzar-version.sh` (que sube la versión), cuando cambie `mobile/` o se quiera que el
número de la app acompañe al del servidor. El keystore se crea una sola vez y no se pierde nunca:

```
keytool -genkeypair -v -keystore ~/.config/discord2/android-release.jks -alias discord2 \
  -keyalg RSA -keysize 4096 -validity 36500
```

Probar el actualizador sin la clave real: las compilaciones de depuración aceptan una clave Ed25519 de pruebas
extra con `./gradlew assembleDebug -Pd2TestUpdateKey=<SPKI base64>`; las de publicación nunca.
