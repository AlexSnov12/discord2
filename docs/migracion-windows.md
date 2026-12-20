# Prompt para Claude en Windows: montar Discord 2

> Copia todo este archivo como primer mensaje a Claude (Claude Code) en el PC con Windows.
> Está pensado para ejecutarse desde la carpeta donde se extrajo `discord2-windows.tar.gz`.

---

Hola Claude. Quiero levantar en este PC con Windows **Discord 2**, una app propia y auto-hospedada de
voz, video y navegador compartido. Hasta ahora corría con Docker en Fedora Linux. Te paso un paquete
con todo lo necesario. Trabaja paso a paso, **confírmame antes de instalar programas o cambiar la
configuración de Windows**, y verifica cada paso antes de pasar al siguiente.

## Qué hay en el paquete (`discord2-windows/`)

| Archivo | Qué es |
|---|---|
| `discord2.bundle` | `git bundle` del repo con todo el historial. La rama `feat/windows-migration` ya trae `docker-compose.windows.yml` y `.gitattributes`. |
| `secrets/.env` | Variables del stack: claves WireGuard de AirVPN, tokens de Cloudflare y DuckDNS, secretos de LiveKit y JWT, contraseñas de Neko. **Es secreto: no lo muestres en el chat, no lo subas a ningún sitio ni lo commitees.** |
| `secrets/cookies/youtube-cookies.txt` | Cookies para yt-dlp (también secretas). |
| `volumes/*.tar.gz` | Respaldos de los volúmenes Docker: `discord2_backend_data` (base SQLite: usuarios, salas, mensajes), `discord2_caddy_data` y `discord2_caddy_config` (certificados TLS) y `discord2_gluetun_data`. |
| `docs/migracion-windows.md` | Este mismo prompt. |

Los **archivos subidos al chat y los stickers** no van en el paquete: están en el disco duro NTFS
etiquetado **"Almacenamiento"** (931 GB), en la carpeta `Discord2\`. Ese disco seguirá conectado a
este PC. En Linux estaba montado en `/mnt/media`. Averigua qué letra tiene en Windows (por ejemplo `D:`).

## Arquitectura (resumen)

`docker-compose.yml` levanta: `gluetun` (VPN AirVPN por WireGuard; todos los demás servicios usan su
red con `network_mode: service:gluetun`), `caddy` (HTTPS con reto DNS de Cloudflare y DuckDNS, y `/releases`),
`livekit` (SFU WebRTC), `neko` (`m1k1o/neko:chromium`, navegador compartido), `backend` (Node 22,
SQLite y yt-dlp), `frontend` (React/Vite servido con nginx) y `ddns` (actualiza la IP de los dominios
cuando cambia la de la VPN). No hace falta abrir puertos en el router: todo entra por los puertos
reenviados de AirVPN. Las reglas del repo están en `AGENTS.md` y `CLAUDE.md`; léelas.

## Requisitos

- Windows 10 22H2 o Windows 11, con virtualización activada en la BIOS.
- **Disco:** unos 15 GB libres como mínimo y 30 GB o más para ir cómodo en la unidad donde viva
  WSL/Docker (unos 3,3 GB de imágenes, 3–5 GB de caché de compilación y 3–5 GB de Docker Desktop
  con el disco virtual de WSL).
- **RAM:** 16 GB recomendado (8 GB como mínimo). Neko reserva 2 GB de memoria compartida más lo que
  use Chromium.
- **CPU:** 4 núcleos o más. Neko codifica el video por CPU en Windows.

## Pasos

1. **Instalar WSL2 con Ubuntu** (`wsl --install -d Ubuntu`, en PowerShell como administrador; puede
   pedir reiniciar). Crea `%UserProfile%\.wslconfig` con al menos:
   ```ini
   [wsl2]
   memory=8GB
   processors=4
   ```
   Ajusta los valores a la RAM y la CPU reales de este equipo.
2. **Instalar Docker Desktop** con el motor WSL2 y activar la integración con la distro Ubuntu
   (Settings → Resources → WSL integration). Comprueba que funciona `docker run --rm hello-world`
   **dentro de Ubuntu**.
3. **Clonar el repo dentro del sistema de archivos de WSL** (no en `C:\`: es lento y rompería los
   finales de línea). Dentro de Ubuntu:
   ```bash
   git clone -b feat/windows-migration /mnt/<ruta-al-paquete>/discord2.bundle ~/discord2
   cd ~/discord2
   git remote remove origin   # el origen apuntaba al bundle
   ```
   La carpeta tiene que llamarse `discord2`: así el proyecto de Compose se llama `discord2` y los
   volúmenes coinciden con los respaldos (`discord2_backend_data`, …). Comprueba que los `.sh` tienen
   finales LF (`file scripts/iniciar.sh infra/gluetun/local-rtc-rules.sh`).
4. **Secretos**: copia `secrets/.env` a `~/discord2/.env` y `secrets/cookies/` a `~/discord2/cookies/`.
   Añade al final del `.env` (cambia `d` por la letra real del disco "Almacenamiento"):
   ```env
   COMPOSE_FILE=docker-compose.yml:docker-compose.windows.yml
   COMPOSE_PROJECT_NAME=discord2
   FILES_HOST_DIR=/mnt/d/Discord2
   RELEASES_DIR=/mnt/d/Discord2
   ```
   Verifica con `docker compose config` que no hay errores, que `neko` ya no tiene `devices` y que
   los bind mounts de `backend` y `caddy` apuntan a `/mnt/d/Discord2`. Comprueba también que
   `ls /mnt/d/Discord2` muestra `general/`, `stickers/` y `discord2.AppImage`.
5. **Restaurar los volúmenes** (antes del primer `up`):
   ```bash
   docker compose create            # crea los volúmenes con las etiquetas de Compose (y compila las imágenes)
   for v in backend_data caddy_data caddy_config gluetun_data; do
     docker run --rm -v discord2_$v:/dst -v /mnt/<ruta-al-paquete>/volumes:/src:ro alpine \
       sh -c "cd /dst && tar xzf /src/discord2_$v.tar.gz"
   done
   ```
   Comprueba que existe `discord2.db` en `discord2_backend_data` y que su dueño es el uid 1000.
   Si no, corrígelo: `docker run --rm -v discord2_backend_data:/d alpine chown -R 1000:1000 /d`.
6. **Compilar y arrancar**: `scripts/rearmar.sh --skip-tests` (compila cada imagen por separado y hace
   `up -d`). Si quieres pasar los tests del frontend, antes instala Node 22 en Ubuntu.
7. **Verificar**:
   - `scripts/estado.sh`: todo `Up`, con gluetun `healthy`.
   - `docker logs discord2-gluetun`: conecta a AirVPN (servidor fijo `SERVER_NAMES`, hoy `Unurgunite`)
     y aparece `local-rtc-rules: eth0:<puerto> -> <ip>`.
   - `docker logs discord2-ddns`: actualiza o confirma la IP.
   - `docker logs discord2-caddy`: sin errores de certificado.
   - `docker logs discord2-backend` y `curl -sk https://localhost:<AIRVPN_PORT_HTTPS>/api/health`.
   - Abrir `https://yo.jsnov.com:<AIRVPN_PORT_HTTPS>` desde otra red (por ejemplo el móvil con
     datos): iniciar sesión, ver que siguen los mensajes y que cargan los archivos y stickers subidos.
     Probar una sala de voz y el navegador compartido (Neko).
   - Subir un archivo de prueba y comprobar que aparece en `D:\Discord2\general\` (así sabemos que el
     backend, uid 1000, puede escribir en el disco NTFS).

## Problemas conocidos y cuidados

- **No dejar corriendo a la vez el servidor de Linux y el de Windows**: comparten la clave WireGuard
  y los dominios, y se pelearían por la IP. En Linux el stack quedó detenido.
- Si gluetun se reinicia con `docker restart` directo, los demás contenedores quedan caídos con el
  código 128: usa `scripts/iniciar.sh` o `docker compose up -d`.
- Si gluetun no conecta, puede que el servidor `SERVER_NAMES` esté caído: cambia el valor en `.env`.
  Pero entonces cambia la IP pública (la seguirá el contenedor `ddns`).
- Si `/dev/net/tun` o `NET_ADMIN` fallan en Docker Desktop, avísame antes de improvisar.
- Neko sin GPU usa la CPU: si va lento, se puede bajar `NEKO_SCREEN` o `NEKO_VIDEO_BITRATE` en
  `docker-compose.windows.yml`.
- Si quieres que Docker arranque solo al iniciar sesión, activa "Start Docker Desktop when you sign
  in". Los contenedores tienen `restart: unless-stopped`.
- El cliente de escritorio para Windows (`.exe`, Electron + motor Rust) se compila con el workflow
  manual `.github/workflows/build-native-client.yml` en GitHub Actions; no hace falta compilarlo aquí.
- Cuando todo funcione, dime qué ajustes hicieron falta para dejarlos commiteados en la rama
  `feat/windows-migration`. No hagas push sin preguntarme.

## Actualizaciones automáticas (Linux compila, Windows descarga)

### Esquema

Las imágenes propias (`caddy`, `backend` y `frontend`) se compilan en **Linux** y se suben a
GitHub Container Registry (`ghcr.io/alexsnov12/discord2-<servicio>`) con los tags `:latest` y
`:<sha-12>`. El servidor en **Windows (WSL2)** nunca compila: periódicamente hace `git pull --ff-only`
y `docker compose pull`, y recrea solo los contenedores que cambiaron de imagen o de configuración
montada (`infra/*`).

### 1. En Linux (compilar y publicar)

1. Inicia sesión en GHCR con un **PAT classic** que tenga el permiso `write:packages` (créalo en
   GitHub → Settings → Developer settings → Personal access tokens → Tokens (classic)). Pégalo cuando
   `docker login` pida la contraseña; **nunca** lo guardes en el repositorio ni en `.env`:
   ```bash
   docker login ghcr.io -u AlexSnov12
   ```
2. Haz commit y `git push` de tus cambios. Luego compila y sube las imágenes a GHCR:
   - Solo Docker: `scripts/rearmar.sh --push` (admite `--skip-tests`).
   - Docker + AppImage Linux: `scripts/publicar.sh --push` (admite `--skip-tests` y `--force-appimage`).
   - Con `--push` **no se levanta el stack local** para no chocar con el servidor de Windows por la
     clave WireGuard y los tokens de DNS. Si quieres levantarlo también en Linux, añade `--up`.
3. **Comprobar visibilidad privada:** al primer push los paquetes de GHCR se crean privados por
   defecto; confírmalo en **GitHub → tu perfil → Packages** para los tres paquetes
   (`discord2-caddy`, `discord2-backend`, `discord2-frontend`).

### 2. En Windows / WSL2 (descargar y programar)

1. **Login en GHCR (solo lectura):** crea en GitHub un **PAT classic** únicamente con
   `read:packages` y ejecútalo en la terminal de Ubuntu (WSL):
   ```bash
   docker login ghcr.io -u AlexSnov12   # pega el PAT cuando pida la contraseña
   ```
2. **Acceso git con deploy key de solo lectura:**
   ```bash
   ssh-keygen -t ed25519 -f ~/.ssh/discord2_deploy -N ""
   cat ~/.ssh/discord2_deploy.pub
   ```
   Copia la clave pública en **GitHub → repositorio → Settings → Deploy keys → Add deploy key**
   (**sin** marcar *Allow write access*). Después añade en `~/.ssh/config`:
   ```sshconfig
   Host github.com
     IdentityFile ~/.ssh/discord2_deploy
     IdentitiesOnly yes
   ```
   Y enlaza el remoto y la rama en `~/discord2`:
   ```bash
   cd ~/discord2
   git remote add origin git@github.com:AlexSnov12/discord2.git
   git fetch origin
   git branch -u origin/<rama>   # hoy feat/windows-migration; main cuando se fusione
   ```
3. **Probar el actualizador manualmente:**
   ```bash
   ~/discord2/scripts/actualizar.sh --dry-run
   ~/discord2/scripts/actualizar.sh
   ```
4. **Programar la ejecución periódica (recomendado: Programador de tareas de Windows):**
   Desde PowerShell en Windows (cambia `<usuario>` por tu usuario de Linux en WSL; puedes también
   copiar el `.ps1` a una carpeta de Windows si prefieres):
   ```powershell
   powershell -ExecutionPolicy Bypass -File \\wsl$\Ubuntu\home\<usuario>\discord2\scripts\windows\programar-actualizacion.ps1 -Usuario <usuario>
   ```
   La tarea `Discord2-Actualizar` corre oculta al iniciar sesión y cada 15 minutos (`-IntervaloMinutos`
   configurable). Para quitarla, añade `-Quitar`.
5. **Alternativa con systemd dentro de WSL** (requiere `systemd=true` en `/etc/wsl.conf` y que la
   distro permanezca viva; por eso se recomienda el Programador de tareas):
   ```bash
   mkdir -p ~/.config/systemd/user && cp infra/systemd/discord2-actualizar.* ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now discord2-actualizar.timer
   loginctl enable-linger "$USER"
   ```

### Operación diaria, logs y rollback

- **Log:** `~/discord2/logs/actualizar.log` (rota automáticamente a `actualizar.log.1` al superar 1 MB).
- **No edites archivos versionados en Windows:** `actualizar.sh` usa `git pull --ff-only` y, si
  detecta cambios locales o ramas divergentes, aborta sin tocar el stack. Los ajustes propios del PC
  van solo en `.env` (ignorado por git).
- **Rollback a una versión anterior:** fija el commit (12 caracteres) en `~/discord2/.env` y
  recrea los contenedores sin compilar:
  ```bash
  # En ~/discord2/.env:
  DISCORD2_TAG=<sha>
  ```
  ```bash
  docker compose up -d --no-build
  ```
  Para volver al canal normal, quita `DISCORD2_TAG` de `.env` (o pon `latest`).

### Prompt para el Claude del PC Windows

```text
Hola Claude. Discord 2 ya corre en este PC Windows (WSL2 Ubuntu, repo en ~/discord2).
Quiero configurar las actualizaciones automáticas descritas al final de docs/migracion-windows.md
(sección "Actualizaciones automáticas"): Linux compila y sube las imágenes a GHCR; este PC solo
descarga por git y Docker pull.

Ayúdame paso a paso a:
1. Configurar la deploy key SSH de solo lectura (~/.ssh/discord2_deploy + ~/.ssh/config),
   añadir el remoto origin git@github.com:AlexSnov12/discord2.git, hacer git fetch y fijar
   el upstream de la rama actual.
2. Preparar el comando `docker login ghcr.io -u AlexSnov12` para que yo
   mismo introduzca mi PAT classic de solo lectura (`read:packages`) en la terminal.
3. Probar `~/discord2/scripts/actualizar.sh --dry-run` y después una ejecución real,
   revisando `~/discord2/logs/actualizar.log` y `scripts/estado.sh`.
4. Registrar la tarea programada en Windows con `scripts/windows/programar-actualizacion.ps1`
   y probarla con `Start-ScheduledTask`.

Reglas importantes:
- Confírmame antes de instalar nada o cambiar cualquier configuración de Windows.
- Nunca me pidas ni muestres tokens, contraseñas ni claves privadas en el chat: yo los escribiré
  directamente en la terminal.
- No edites archivos versionados del repositorio en este PC (rompería `git pull --ff-only`).
```

## Sincronización del estado entre Fedora y Windows (dual boot)

### Qué resuelve

El servidor corre en el mismo PC arranque Fedora o Windows, pero cada sistema tiene sus propios
volúmenes Docker. Sin sincronizar, al cambiar de sistema se verían mensajes, usuarios y
certificados distintos. `scripts/sincronizar-estado.sh` mantiene una **copia común** en el disco
NTFS compartido ("Almacenamiento"), en `Discord2/.estado/` (la carpeta de `FILES_HOST_DIR`):

- Linux: `/mnt/media/Discord2/.estado/`
- Windows/WSL: `/mnt/<letra>/Discord2/.estado/` (misma ruta que `FILES_HOST_DIR` en `.env`)

```text
.estado/
  actual/          copia vigente
    discord2.db      copia consistente de la base (API de backup de SQLite, sin -wal/-shm)
    uploads.tar      carpeta uploads/ del volumen discord2_backend_data
    caddy_data.tar   volumen discord2_caddy_data (certificados)
    caddy_config.tar volumen discord2_caddy_config
    meta.txt         fecha UTC, host y sistema que la escribió, hashes de contenido y "firma"
  anteriores/      las 12 copias previas (rotan)
  conflictos/      versiones guardadas cuando hubo conflicto (con un LEEME.txt)
```

Los archivos del chat y los stickers ya viven en `FILES_HOST_DIR` y no pasan por aquí. En cada
sistema, `.sincro/sincronizado.txt` (en el repo, ignorado por git) recuerda qué copia se
sincronizó por última vez; `logs/sincronizar.log` registra todo.

### Cómo funciona

- **Arrancar** (`scripts/iniciar.sh` → `sincronizar-estado.sh levantar`): si la copia del disco no es la
  última que este sistema sincronizó (la escribió el otro), para el backend y Caddy si corrían
  (Docker los arranca solo al encender), guarda el estado local en `.sincro/previas/`, vuelca la
  copia en los volúmenes y levanta el stack. Se compara **cada componente** (base, `uploads/`,
  `caddy_data`, `caddy_config`) con los hashes de `meta.txt`, así que también se restaura un
  cambio solo en los certificados de Caddy. Cada componente se extrae primero a
  `<volumen>/.d2-sincro-nuevo` y se valida (hash del contenido; la base, además,
  `integrity_check`); solo entonces se sustituye por renombrado, con lo anterior apartado en
  `.d2-sincro-previo` hasta comprobar el resultado. La marca `.sincro/sincronizado.txt` solo se
  actualiza si todo salió bien.
- **Si la restauración falla** (copia dañada, hash que no cuadra, error al volcar): se revierte,
  el estado local queda como estaba, se registra en `logs/sincronizar.log` y `levantar` **no
  arranca el stack** (sale con error). Tras revisar el log, para arrancar con los datos locales:
  `docker compose up -d`. Un corte a mitad de una restauración se deshace solo en el siguiente
  arranque. Pruebas: `scripts/tests/sincronizar-estado.test.sh` (volúmenes desechables).
- **Ruido:** el backend toca la base aunque nadie escriba nada (sesiones de entrada, marcas de
  leído, subidas a medias). Cada copia guarda, además del hash completo, `db_hash_util`: el hash
  sin esas tablas (lista `VOLATILES` en `scripts/sincro-sqlite.js`). Si un lado solo tiene ruido
  desde la última sincronización, gana el otro sin conflicto: al arrancar se restaura la copia del
  disco, o, si es la copia del disco la que solo trae ruido, se mantiene lo local y la siguiente
  copia la pisa. Las copias de versiones anteriores (sin `db_hash_util`) se tratan como antes.
- **Conflicto:** si la base local también cambió de verdad desde la última sincronización, **no se
  sobrescribe nada**: las dos versiones van a `.estado/conflictos/<fecha>-<host>/`, se avisa en el
  log y el servidor sigue con los datos locales. La copia periódica queda en pausa hasta resolverlo:
  - quedarse con el disco: `scripts/sincronizar-estado.sh restaurar --detener --forzar`
  - quedarse con lo local: `scripts/sincronizar-estado.sh guardar --forzar`
- **Cada 5 minutos** (`guardar --si-corre`): copia en caliente con la API de backup de SQLite
  dentro del contenedor del backend (`docker exec`), nunca copiando los archivos en crudo. Se
  escribe en `.estado/.nueva-*` y se renombra al final, así un corte no deja una copia a medias.
  Si nada cambió (hash del contenido) no escribe. Tampoco escribe si la copia del disco la cambió
  el otro sistema y aquí no se restauró: eso es un conflicto.
- **Apagar:** `scripts/apagar.sh` guarda tras `docker compose down`. En Fedora una unidad systemd guarda
  al apagar el PC. En Windows lo hace la tarea `Discord2-VigilanteApagado`
  (`scripts/windows/vigilante-apagado.ps1`): una ventana invisible que Windows avisa antes que al
  resto de aplicaciones (también antes que a Docker Desktop), retiene el apagado o reinicio con el
  motivo «Discord 2: guardando el estado del servidor...» hasta hacer `guardar` y luego lo deja
  seguir. Registro: `%USERPROFILE%\.discord2\vigilante-apagado.log`. Si se fuerza el apagado
  («Apagar de todos modos», corte de luz) se pierden como mucho los últimos 5 minutos en la copia
  común; si fue solo ruido, el siguiente arranque lo resuelve solo.
- `scripts/actualizar.sh` pasa todos sus `docker compose up` por `sincronizar-estado.sh levantar`:
  respeta el cerrojo (nunca levanta el backend a mitad de una restauración) y restaura antes si toca.
- Ver el estado en cualquier momento: `scripts/sincronizar-estado.sh estado`.

### Activarlo en Fedora (systemd)

Desde el checkout principal (no desde un worktree):

```bash
sudo infra/systemd/sincronizacion/instalar.sh
```

Instala y activa `discord2-estado-arranque.service` (restaurar y levantar al arrancar),
`discord2-estado-apagado.service` (guardar al apagar) y `discord2-estado-guardar.timer` (cada
5 min). Comprobar con `systemctl list-timers discord2-estado-guardar.timer` y
`tail logs/sincronizar.log`. Para quitarlas: `sudo infra/systemd/sincronizacion/instalar.sh --quitar`.

### Activarlo en Windows (Programador de tareas)

```powershell
powershell -ExecutionPolicy Bypass -File \\wsl$\Ubuntu\home\<usuario>\discord2\scripts\windows\programar-sincronizacion.ps1 -Usuario <usuario>
```

Registra `Discord2-Iniciar` (al iniciar sesión: espera a Docker Desktop y ejecuta `scripts/iniciar.sh`) y
`Discord2-GuardarEstado` (cada 5 minutos). Hace falta "Start Docker Desktop when you sign in" e
iniciar sesión automáticamente o a mano: las tareas corren en la sesión del usuario.

**La primera vez en Windows** sus volúmenes tienen datos antiguos y no hay sincronización previa,
así que `scripts/iniciar.sh` lo marcará como conflicto (no pisa nada). Para adoptar la copia de Fedora:

```bash
cd ~/discord2 && scripts/sincronizar-estado.sh restaurar --detener --forzar
```

### Desactivar el Inicio rápido de Windows (importante)

Con el *Inicio rápido* (Fast Startup) activado, "apagar" Windows en realidad hiberna el kernel y deja
el disco NTFS marcado como en uso. Fedora puede negarse a montarlo, montarlo solo lectura o, peor,
escribir en él y que Windows, al despertar, restaure su caché antigua y corrompa los archivos
(incluida `.estado/`). Desactívalo: Panel de control → Opciones de energía → "Elegir el
comportamiento de los botones de inicio/apagado" → "Cambiar la configuración actualmente no
disponible" → desmarcar "Activar inicio rápido". O, en PowerShell como administrador:

```powershell
powercfg /h off
```

(Eso apaga también la hibernación. Tampoco hibernes Windows con el disco compartido en uso.)

### Prompt para el Claude del PC Windows (sincronización)

```text
Hola Claude. Discord 2 corre en este PC (WSL2 Ubuntu, repo en ~/discord2), que tiene dual boot con
Fedora. Quiero activar la sincronización de estado descrita en docs/migracion-windows.md, sección
"Sincronización del estado entre Fedora y Windows". Ayúdame paso a paso a:
1. Actualizar el repo (git pull --ff-only o scripts/actualizar.sh) y comprobar que FILES_HOST_DIR en
   ~/discord2/.env apunta a la carpeta Discord2 del disco NTFS compartido, y que existe
   <FILES_HOST_DIR>/.estado/actual/meta.txt (la copia que dejó Fedora).
2. Revisar `scripts/sincronizar-estado.sh estado`. Si avisa de conflicto o nunca se sincronizó,
   enseñarme las dos fechas y, si confirmo, adoptar la copia de Fedora con
   `scripts/sincronizar-estado.sh restaurar --detener --forzar`.
3. Registrar las tareas con scripts/windows/programar-sincronizacion.ps1 -Usuario <usuario> y
   probarlas (Start-ScheduledTask Discord2-GuardarEstado; revisar ~/discord2/logs/sincronizar.log).
4. Comprobar que Docker Desktop arranca al iniciar sesión y ayudarme a desactivar el Inicio rápido
   de Windows (powercfg /h off, como administrador).
Reglas: confírmame antes de cambiar configuración de Windows o de restaurar con --forzar; no edites
archivos versionados del repo en este PC; no hagas push.
