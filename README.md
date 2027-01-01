# Concord (proyecto Discord 2)

**Concord**: voz, video, chat, pantalla compartida y actividades compartidas con amigos, en un servidor propio. Una
alternativa autoalojada a Discord. Internamente el proyecto sigue llamándose Discord 2 (repo, contenedores,
paquetes e identificadores de las apps).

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

**Corrección de seguridad del servidor (2.15.3, 01/01/2027):** si tienes tu propio servidor, actualízalo cuanto antes con
`git pull && ./instalar.sh --solo-arrancar --compilar`. Las apps de escritorio y Android no cambian: siguen en la 2.15.2.

**Diagnóstico de calidad (2.15.0, publicada el 26/12/2026 para Windows, Linux y Android):** registros de llamadas y
transmisión con las cifras del motor nativo, botón «Reportar problema», eventos de LiveKit (activos en el servidor
desde el 26/12/2026) y actualizaciones de escritorio por diferencias. Ver [docs/registros-diagnostico.md](docs/registros-diagnostico.md).

**Caída del motor nativo a mitad de llamada:** la web desplegada el 26/12/2026 espera hasta 20 s a que el motor se
reinicie y vuelve al modo nativo; el registro de cómo termina el motor (`native_exit`) va en la 2.15.1, publicada el
26/12/2026 para Windows, Linux y Android.

**Bandeja del sistema (escritorio):** la 2.14.0 perdió por error la variable de la bandeja (icono sin menú y error
«tray is not defined» al cerrar la ventana); arreglado en la 2.15.2, publicada el 26/12/2026.

**Nombre Concord y dirección pública sin puerto (`PUBLIC_ORIGIN`, p. ej. tras Cloudflare):** desplegado el
24/12/2026 en `https://concord.jsnov.com` (web y servidor). Las apps instaladas muestran el nombre nuevo desde la 2.13.

**Arreglos de la auditoría de seguridad del 24/12/2026 (tarde):** el servidor está desplegado el 25/12/2026 (mudanza
atada al navegador, cuota y limpieza de subidas, filtro DNS de la playlist, CSP de archivos, LiveKit sin datos). La
parte de escritorio y Android (confirmación de pantalla en Linux, LiveKit solo del servidor) va en la 2.14.0,
publicada el 25/12/2026.

**Llamadas sin micrófono (solo escuchando):** la web desplegada el 24/12/2026 ya avisa en vez de cortar; el motor de
escritorio que entra sin micro va en la 2.13.1 (publicada el 24/12/2026 para Windows, Linux y Android).

El stack es LiveKit para voz, vídeo y pantalla, con un backend Node y una web React, todo detrás de gluetun (AirVPN) y Caddy.
Cómo está hecho: [docs/ARQUITECTURA.md](docs/ARQUITECTURA.md). Android: [docs/android.md](docs/android.md). Seguridad del despliegue: [docs/seguridad.md](docs/seguridad.md). Registros técnicos de las apps: [docs/registros-diagnostico.md](docs/registros-diagnostico.md).
