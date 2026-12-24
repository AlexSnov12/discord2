# Montar tu propio servidor

Esta guía es para quien quiere su propio servidor de chat, voz, vídeo, playlist, pizarrón, navegador compartido y cine, en su PC o en un VPS. El instalador hace las preguntas en una ventana del navegador, escribe la configuración (`.env`), comprueba lo básico y arranca todo con Docker. No hace falta editar archivos a mano.

## Qué necesitas

| | Linux (o un VPS) | Windows 10/11 |
| --- | --- | --- |
| Docker | Docker Engine con el plugin Compose ([instrucciones](https://docs.docker.com/engine/install/)), Compose 2.24 o más reciente | [Docker Desktop](https://www.docker.com/products/docker-desktop/) (incluye Compose) |
| Lanzar el instalador | `./instalar.sh` | doble clic en `instalar.cmd` |
| Memoria | 2 GB; 4 GB con el navegador compartido | igual |

Además necesitas **una forma de que te lleguen las conexiones**. Elige una:

- **Puertos abiertos:** abres 2 o 3 puertos en el router hacia el equipo del servidor. En un VPS, en su cortafuegos.
- **AirVPN:** para cuando no puedes abrir puertos, por ejemplo con CG-NAT. Hace falta una cuenta con puertos reenviados.
- **Solo red local:** para probar o usarlo en casa.

Y **una dirección**. Elige una:

- **Un dominio en Cloudflare:** recomendado. Necesitas un token de API con permiso *Zone › DNS › Edit*.
- **Un subdominio gratis de [DuckDNS](https://www.duckdns.org).**
- **Otro dominio que ya apunte a tu IP:** el certificado se valida por el puerto 80, que también hay que abrir.
- **Solo una IP:** el certificado es propio y los navegadores avisan la primera vez.

## Instalación

1. Descarga el proyecto:
   ```bash
   git clone https://github.com/AlexSnov12/discord2.git
   ```
   También puedes bajar el ZIP desde GitHub y descomprimirlo.
2. Entra en la carpeta y lanza el instalador:
   - **Linux / macOS / WSL:**
     ```bash
     ./instalar.sh
     ```
   - **Windows:** doble clic en `instalar.cmd`, o desde PowerShell:
     ```powershell
     .\instalar.ps1
     ```
3. Se abre el navegador con el asistente, en `http://127.0.0.1:8099/?t=…`. Si no se abre, copia en el navegador la dirección que muestra la terminal.
4. Rellena las secciones y pulsa **Comprobar**. Corrige lo que salga como ERROR; un AVISO no impide seguir.
5. Pulsa **Guardar y arrancar**. La terminal crea las carpetas, comprueba que los puertos están libres, descarga las imágenes y arranca los contenedores.
6. Entra en la dirección que te indica y regístrate con el **código de invitación** y el **nombre de administrador** que muestra al final. Comparte el código con tu gente.

### En un servidor sin pantalla (VPS)

El asistente solo escucha en `127.0.0.1` del servidor. Ábrelo desde tu PC con un túnel SSH:

```bash
ssh -L 8099:127.0.0.1:8099 usuario@tu-servidor
```

Con el túnel abierto, lanza `./instalar.sh` en el servidor y abre en tu PC la dirección que muestra la terminal.

## Qué pregunta el asistente

| Sección | Qué pide |
| --- | --- |
| 1. Red | Puertos abiertos, AirVPN o solo red local. |
| 2. Dirección y certificado | Cloudflare, DuckDNS, otro dominio o solo IP; el dominio (o la IP) y los datos de Cloudflare o DuckDNS. |
| 3. Puertos | Web (HTTPS), voz y vídeo (LiveKit) y navegador compartido (Neko). Con AirVPN, los que te asignó. |
| 4. AirVPN | `PrivateKey`, `PresharedKey` y `Address` del archivo WireGuard que genera AirVPN, país y servidor fijo opcional. |
| 5. Actividades y ajustes | Navegador compartido (y GPU en Linux), relé de audio, Jellyfin, usuario administrador, zona horaria y carpetas de datos. |

**Secretos que genera solo** (y conserva si vuelves a ejecutar el asistente): `JWT_SECRET`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `SERVER_INVITE_CODE` y `NEKO_ADMIN_PASSWORD`.

**Secretos que te pide:**
- token de Cloudflare;
- token de DuckDNS;
- claves de WireGuard;
- clave de API de Jellyfin.

Cuando vuelves a ejecutar el asistente, un secreto que ya está guardado aparece como «guardado». Si dejas su campo en blanco, se conserva. El navegador nunca recibe los secretos guardados.

El `.env` se guarda con permisos `600`. Si ya existía, antes se copia a `.env.antes-<fecha>`.

## Puertos que hay que abrir

Con valores por defecto (sin VPN):

| Puerto | Protocolo | Para qué | ¿Cuándo? |
| --- | --- | --- | --- |
| 443 | TCP | Web, API y voz por TCP (todo por HTTPS) | Siempre |
| 7881 | UDP y TCP | Voz, vídeo y pantalla compartida (LiveKit) | Siempre |
| 7882 | UDP y TCP | Navegador compartido (Neko) | Si activas Neko |
| 80 | TCP | Validación del certificado | Solo con «Otro dominio» |

Con **AirVPN** se usan los tres puertos que te reenvía AirVPN, que son mayores de 1024, y no hay que abrir nada en el router. Con **Solo red local** no hay que abrir nada.

## Cómo funciona por dentro

El `docker-compose.yml` original no cambia. Es la instalación del autor, con AirVPN y Cloudflare. El asistente añade **capas** desde `infra/autoalojado/compose/` y escribe en el `.env` `COMPOSE_FILE` y `COMPOSE_PROFILES`. Así, `docker compose ps`, `logs`, `up -d`, etc. funcionan sin parámetros.

| Capa | Cuándo | Qué hace |
| --- | --- | --- |
| `base.yml` | Siempre | Caddyfile del modo autoalojado (`TLS_MODE`), ddns como perfil opcional, Neko sin GPU |
| `red-directa.yml` | Sin VPN | Cambia gluetun por un contenedor mínimo (`discord2-red`) que comparte la red y publica los puertos; LiveKit descubre la IP pública por STUN |
| `red-lan.yml` | Solo red local | LiveKit anuncia la IP de la LAN (`NODE_IP`) |
| `puerto-80.yml` | «Otro dominio» | Publica el 80 para el reto HTTP-01 de Let's Encrypt |
| `tls-cloudflare.yml` / `tls-duckdns.yml` | Con actualización de DNS | El contenedor `ddns` mantiene el registro con tu IP pública |
| `gpu.yml` | Neko con GPU (Linux) | Monta `/dev/dri` y elige el controlador VA-API |
| `docker-compose.windows.yml` | AirVPN en Windows/macOS | Ajustes de Docker Desktop |

### Neko opcional, Caddy y red compartidos

Neko es un perfil de Compose (`profiles: ["neko"]`): solo arranca con `COMPOSE_PROFILES=neko`, que el asistente escribe si lo activas. Junto al perfil van dos variables del `.env` que deben coincidir con él:

- `NEKO_ENABLED` (`true` por defecto): con `false` el frontend oculta el botón y el panel, el backend no intenta crear usuarios en Neko y Caddy responde 404 a `/neko/` **sin hacer proxy a nada**. Hay que ponerla a `false` si quitas el perfil: en la red de gluetun puede escuchar otro servicio en el puerto de Neko y no debe quedar expuesto por esa ruta.
- `NEKO_PUERTO_INTERNO` (`8080`): puerto HTTP de Neko dentro de la red compartida; lo usan Neko, Caddy y el backend. Cámbialo si otro servicio ya escucha ahí.

Con AirVPN, `NEKO_FIREWALL` (vacía) evita que gluetun abra `AIRVPN_PORT_NEKO` cuando no usas Neko.

Para que otro proyecto reutilice el `gluetun` y el Caddy de este compose (por ejemplo con `include:`), el `.env` ofrece mecanismos genéricos, todos vacíos por defecto:

| Variable | Qué hace |
| --- | --- |
| `VPN_PUERTOS_EXTRA` | Lista separada por comas que se añade a `FIREWALL_VPN_INPUT_PORTS` de gluetun (puertos que entran por el túnel) |
| `VPN_PUERTOS_INTERNOS_EXTRA` | Se añade a `FIREWALL_INPUT_PORTS`: abiertos solo hacia la red Docker, no hacia el túnel |
| `CADDY_SITIOS_DIR` | Carpeta con los `*.caddy` extra (`./infra/caddy/sitios` por defecto; ver su README) |
| `CADDY_HTTP3` | `false` = Caddy sirve solo HTTP/1.1 y HTTP/2 y deja libre en UDP el número de `AIRVPN_PORT_HTTPS` |
| `AIRVPN_PORT_LIVEKIT` | Puerto de LiveKit (UDP y TCP, el mismo número); cámbialo si choca |

Aplican a la instalación con AirVPN (gluetun real); en los modos sin VPN los puertos se publican con `red-directa.yml`.

El asistente es Node sin dependencias (`infra/autoalojado/asistente/`). Corre dentro de un contenedor `node:22-alpine` que se borra al terminar, así que en el equipo solo hace falta Docker.

## Sin navegador

Puedes pasar las respuestas en un JSON con los mismos nombres que los campos del formulario:

```bash
./instalar.sh --respuestas mis-respuestas.json
```

En Windows:

```powershell
.\instalar.ps1 -Respuestas mis-respuestas.json
```

Ejemplo de JSON:

```json
{
  "red": "directa",
  "tls": "cloudflare",
  "dominio": "chat.midominio.com",
  "cloudflareToken": "…",
  "cloudflareZona": "0123456789abcdef0123456789abcdef",
  "ddns": true,
  "puertoHttps": "443", "puertoLivekit": "7881", "puertoNeko": "7882",
  "neko": true, "gpu": false, "audioProxy": true,
  "adminUsuario": "admin", "zonaHoraria": "Europe/Madrid"
}
```

**Campos:**

| Campo | Valores |
| --- | --- |
| `red` | `directa`, `vpn` o `lan` |
| `tls` | `cloudflare`, `duckdns`, `http` o `interno` |
| `dominio` | El dominio, o la IP con `interno` |
| `cloudflareToken`, `cloudflareZona`, `ddns` | Con `tls` = `cloudflare` |
| `duckdnsToken` | Con `tls` = `duckdns` |
| `puertoHttps`, `puertoLivekit`, `puertoNeko` | Los tres puertos |
| `wgClavePrivada`, `wgClavePrecompartida`, `wgDirecciones`, `vpnPaises`, `vpnServidor` | Con `red` = `vpn` |
| `neko`, `gpu`, `gpuDriver` | `gpuDriver`: `radeonsi`, `iHD` o `i965` |
| `jellyfinUrl`, `jellyfinClave`, `jellyfinUsuario` | Para el cine compartido |
| `audioProxy`, `adminUsuario`, `zonaHoraria` | |
| `carpetaArchivos`, `carpetaCopias` | Carpetas de datos |

**Otras opciones del instalador:**

| Opción | Qué hace |
| --- | --- |
| `--solo-configurar` | Escribe el `.env` sin arrancar nada |
| `--solo-arrancar` | Arranca con el `.env` que ya hay, sin asistente |
| `--compilar` | Compila las imágenes en el equipo en vez de descargarlas (solo `instalar.sh`) |
| `--puerto N` | Cambia el puerto local del asistente |

## Día a día

| Para… | Ejecuta |
| --- | --- |
| Ver el estado | `docker compose ps` |
| Ver los registros | `docker compose logs -f` (o `… logs -f backend`) |
| Actualizar | `git pull` y después `./instalar.sh --solo-arrancar` (en Windows, `.\instalar.ps1 -SoloArrancar`) |
| Cambiar la configuración | `./instalar.sh` |
| Parar | `docker compose down` |
| Borrarlo todo | `docker compose down -v` y borrar la carpeta `datos/`. **Borra los mensajes y los archivos.** |

**Copias de seguridad:**
- Se hacen solas cada día en la carpeta de copias, por defecto `datos/copias`.
- Lo mejor es llevar esa carpeta a otro disco.
- Para restaurar, ver [copias-de-seguridad.md](copias-de-seguridad.md).

## Detrás de Cloudflare (dirección sin puerto)

Si tu dominio está en Cloudflare y quieres una dirección limpia (`https://chat.example.com`, sin puerto) aunque
el servidor escuche en otro puerto (AirVPN), puedes servir la app por el proxy de Cloudflare además de por la
dirección directa:

1. **DNS en Cloudflare:** un CNAME `chat` con proxy (nube naranja) hacia tu dirección directa (`SITE_DOMAIN`), y
   una regla de origen (*Origin Rules*) que mande `chat.example.com` al puerto de `AIRVPN_PORT_HTTPS`. SSL/TLS en
   modo *Full (strict)*. WebSockets activados (lo están por defecto).
2. **Caddy:** un archivo en `infra/caddy/sitios/` que sirva la app en esa dirección con `import discord2` (ejemplo en
   [infra/caddy/sitios/README.md](../infra/caddy/sitios/README.md)) y, en el bloque global, los rangos de
   Cloudflare como proxies de confianza (`servers { trusted_proxies static <rangos>; client_ip_headers
   Cf-Connecting-Ip }`). Sin eso, el backend y los límites por IP verían la IP de Cloudflare.
3. **`.env`:** `PUBLIC_ORIGIN=https://chat.example.com`.

Qué cambia:
- La dirección pública va primero en los orígenes permitidos y en el enlace de invitación.
- Quien abra la dirección directa (también las apps instaladas que la tienen guardada) se muda sola a la pública
  **sin volver a entrar**: la web pide `/api/server`, comprueba que la pública responde y pasa la sesión con un código
  de un solo uso (`/api/server/move` → `/api/auth/handoff`). La app de escritorio guarda la dirección nueva como
  servidor y feed de actualizaciones; Android la cambia con `Shell.setServer` (desde la 2.13 conservando la sesión;
  las anteriores piden entrar otra vez).
- **LiveKit no pasa por Cloudflare:** el backend sigue dando `wss://SITE_DOMAIN:puerto/livekit` y los medios van al
  puerto UDP/TCP de LiveKit. La dirección directa debe seguir viva.
- Los archivos del chat de más de 8 MiB se suben por partes de 8 MiB (Cloudflare gratuito corta las peticiones de
  más de 100 MB y espera como mucho 100 s la respuesta).

Límites que quedan: lo que pasa por Cloudflare (web, API, chat, descargas, y el vídeo del cine con Jellyfin, que el
backend reenvía) suma su latencia, y sus condiciones de uso limitan servir mucho vídeo por el plan gratuito.

## Problemas frecuentes

- **«Algún puerto ya está ocupado».** Otro programa usa ese puerto, por ejemplo un servidor web en el 443. Ciérralo, o vuelve a ejecutar el asistente y elige otro puerto.
- **No se consigue el certificado.**
  - Mira `docker compose logs caddy`.
  - Con Cloudflare, revisa los permisos del token.
  - Con «Otro dominio», el 80 debe llegar desde internet.
  - Con DuckDNS, el subdominio debe existir.
- **Se oye o se ve a trozos, o no conecta la voz.** Desde fuera, revisa que el puerto de LiveKit esté abierto **en UDP y en TCP**.
- **Con «Solo una IP» el navegador muestra un aviso.** Es normal: el certificado lo firma Caddy, no una autoridad pública. Para quitar el aviso, usa un dominio (DuckDNS es gratis).
- **Linux: «permission denied» con Docker.** Añade tu usuario al grupo `docker` (`sudo usermod -aG docker $USER`), cierra sesión y vuelve a entrar.

## Limitaciones conocidas

- Con el navegador compartido desactivado, la actividad sigue apareciendo en la app, pero no carga.
- Las aplicaciones de escritorio y sus actualizaciones (`/download`) se publican desde el servidor del autor. Tu servidor no sirve instaladores salvo que los pongas en `datos/descargas`.
- En Windows el navegador compartido codifica por CPU: Docker Desktop no da acceso a la GPU.
