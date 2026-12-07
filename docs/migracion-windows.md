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
| `secrets/.env` | Variables del stack: claves WireGuard de AirVPN, token de DuckDNS, secretos de LiveKit y JWT, contraseñas de Neko. **Es secreto: no lo muestres en el chat, no lo subas a ningún sitio ni lo commitees.** |
| `secrets/cookies/youtube-cookies.txt` | Cookies para yt-dlp (también secretas). |
| `volumes/*.tar.gz` | Respaldos de los volúmenes Docker: `discord2_backend_data` (base SQLite: usuarios, salas, mensajes), `discord2_caddy_data` y `discord2_caddy_config` (certificados TLS) y `discord2_gluetun_data`. |
| `docs/migracion-windows.md` | Este mismo prompt. |

Los **archivos subidos al chat y los stickers** no van en el paquete: están en el disco duro NTFS
etiquetado **"Almacenamiento"** (931 GB), en la carpeta `Discord2\`. Ese disco seguirá conectado a
este PC. En Linux estaba montado en `/mnt/media`. Averigua qué letra tiene en Windows (por ejemplo `D:`).

## Arquitectura (resumen)

`docker-compose.yml` levanta: `gluetun` (VPN AirVPN por WireGuard; todos los demás servicios usan su
red con `network_mode: service:gluetun`), `caddy` (HTTPS con reto DNS de DuckDNS y `/releases`),
`livekit` (SFU WebRTC), `neko` (`m1k1o/neko:chromium`, navegador compartido), `backend` (Node 22,
SQLite y yt-dlp), `frontend` (React/Vite servido con nginx) y `duckdns` (actualiza la IP del dominio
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
   finales LF (`file iniciar.sh infra/gluetun/local-rtc-rules.sh`).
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
6. **Compilar y arrancar**: `./rearmar.sh --skip-tests` (compila cada imagen por separado y hace
   `up -d`). Si quieres pasar los tests del frontend, antes instala Node 22 en Ubuntu.
7. **Verificar**:
   - `./estado.sh`: todo `Up`, con gluetun `healthy`.
   - `docker logs discord2-gluetun`: conecta a AirVPN (servidor fijo `SERVER_NAMES`, hoy `Unurgunite`)
     y aparece `local-rtc-rules: eth0:<puerto> -> <ip>`.
   - `docker logs discord2-duckdns`: actualiza o confirma la IP.
   - `docker logs discord2-caddy`: sin errores de certificado.
   - `docker logs discord2-backend` y `curl -sk https://localhost:<AIRVPN_PORT_HTTPS>/api/health`.
   - Abrir `https://disc2.duckdns.org:<AIRVPN_PORT_HTTPS>` desde otra red (por ejemplo el móvil con
     datos): iniciar sesión, ver que siguen los mensajes y que cargan los archivos y stickers subidos.
     Probar una sala de voz y el navegador compartido (Neko).
   - Subir un archivo de prueba y comprobar que aparece en `D:\Discord2\general\` (así sabemos que el
     backend, uid 1000, puede escribir en el disco NTFS).

## Problemas conocidos y cuidados

- **No dejar corriendo a la vez el servidor de Linux y el de Windows**: comparten la clave WireGuard
  y el dominio DuckDNS, y se pelearían por la IP. En Linux el stack quedó detenido.
- Si gluetun se reinicia con `docker restart` directo, los demás contenedores quedan caídos con el
  código 128: usa `./iniciar.sh` o `docker compose up -d`.
- Si gluetun no conecta, puede que el servidor `SERVER_NAMES` esté caído: cambia el valor en `.env`.
  Pero entonces cambia la IP pública (la seguirá DuckDNS).
- Si `/dev/net/tun` o `NET_ADMIN` fallan en Docker Desktop, avísame antes de improvisar.
- Neko sin GPU usa la CPU: si va lento, se puede bajar `NEKO_SCREEN` o `NEKO_VIDEO_BITRATE` en
  `docker-compose.windows.yml`.
- Si quieres que Docker arranque solo al iniciar sesión, activa "Start Docker Desktop when you sign
  in". Los contenedores tienen `restart: unless-stopped`.
- El cliente de escritorio para Windows (`.exe`, Electron + motor Rust) se compila con el workflow
  manual `.github/workflows/build-native-client.yml` en GitHub Actions; no hace falta compilarlo aquí.
- Cuando todo funcione, dime qué ajustes hicieron falta para dejarlos commiteados en la rama
  `feat/windows-migration`. No hagas push sin preguntarme.
