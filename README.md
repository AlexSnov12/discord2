# Discord 2 (Self-Hosted Voice, Video & Co-Watching Server)

Proyecto para montar un servidor propio de llamadas, chat y streaming de alta calidad como alternativa autoalojada a Discord.

## Montar tu propio servidor

Necesitas Docker. Después ejecuta el instalador:
- **Linux, macOS o WSL:** `./instalar.sh`
- **Windows:** doble clic en `instalar.cmd`

Se abre un asistente en el navegador que pregunta:
- cómo te llegan las conexiones (puertos abiertos, AirVPN o solo red local);
- tu dominio y certificado (Cloudflare, DuckDNS, otro dominio o solo IP);
- los puertos;
- las actividades opcionales (navegador compartido, Jellyfin).

Luego genera la configuración y arranca todo. Guía completa en [docs/autoalojar.md](docs/autoalojar.md).

## Objetivos iniciales

- **Audio, video y transmisión de alta calidad:** Mejor bitrate, menor latencia y mayor calidad que el nivel gratuito de Discord.
- **Funciones tipo Discord:** Canales de texto, salas de voz/video, compartir pantalla, roles y permisos.
- **Experiencias compartidas:**
  - Lista compartida de música y videos (reproducción sincronizada).
  - Navegador compartido (co-browsing).
- **Red y exposición:** Despliegue autoalojado exponiendo puertos mediante **AirVPN** (port forwarding).

## Estado

En uso. La versión publicada es la de `desktop/package.json` (etiquetas `vX.Y.Z` en GitHub). Hay clientes de escritorio para
Windows y Linux (AppImage) y una app Android, todos con actualización automática firmada.

El stack es LiveKit para voz, vídeo y pantalla, con un backend Node y una web React, todo detrás de gluetun (AirVPN) y Caddy.
Cómo está hecho: [docs/ARQUITECTURA.md](docs/ARQUITECTURA.md). Android: [docs/android.md](docs/android.md). Seguridad del despliegue: [docs/seguridad.md](docs/seguridad.md).
