# Diseño: Discord 2 — Servidor Autoalojado de Llamadas, Streaming y Co-Watching

**Fecha:** 2026-12-04  
**Estado:** Listo para aprobación

---

## 1. Intención y el porqué

Montar un servidor propio, completamente autoalojado y aislado en Docker, que funcione como alternativa privada a Discord para un grupo de amigos (máximo ~8 personas conectadas simultáneamente) desde el navegador web.

El objetivo es replicar las salas de chat, voz y video de Discord con **mejor calidad de audio** y **control total sobre video/compartición de pantalla** (sin paywalls de Nitro), e **integrar en la misma interfaz web**:
1. Una **lista compartida de música y videos** con reproducción sincronizada.
2. Un **navegador compartido** interactivo (*co-browsing*).

Todo el stack quedará aislado detrás de **`gluetun` (AirVPN)** dentro de Docker Compose usando 3 de los 4 puertos disponibles en AirVPN.

---

## 2. Objetivos, No-Objetivos y Anti-Objetivos

### Objetivos
- **Acceso directo desde navegador web** (desktop/móvil), sin instalar apps de escritorio.
- **Aislamiento total en Docker (`docker compose` + `gluetun`):** el tráfico externo entra y sale únicamente por el túnel de AirVPN en el contenedor.
- **Autenticación simple con usuario persistente:** registro rápido con **código de acceso del servidor** (`.env`) + usuario/contraseña persistidos en SQLite.
- **Calidad A/V optimizada para la conexión real:**
  - Voz/Música con **Opus de alto bitrate** (64–128 kbps estéreo, muy superior al audio comprimido estándar).
  - Video y compartir pantalla con **LiveKit Simulcast + Dynacast**, adaptando resolución/bitrate automáticamente para no saturar la subida de ~10 Mbps.
- **Funciones tipo Discord:** canales de texto persistentes, salas de voz/video, compartir pantalla, lista de conectados y controles de muteo/deafen/volumen por usuario.
- **Lista compartida de música y videos:** cola colaborativa sincronizada por WebSocket (priorizando embeds sincronizados en el cliente para video para no gastar subida, más modo opcional de audio ligero desde el servidor).
- **Navegador compartido único (Neko):** 1 instancia global de Chromium integrada en la interfaz web, con control por turnos/permisos.

### No-Objetivos
- No es una plataforma pública ni multi-servidor (*multi-tenant*).
- No habrá múltiples instancias simultáneas de navegador compartido (basta con 1 global).
- No requiere federación ni app nativa en esta versión.

### Anti-Objetivos
- Saturar los ~10 Mbps de subida de Starlink con retransmisiones pesadas de video desde el servidor o streams sin límite de bitrate que corten la voz.
- Abrir rangos amplios de puertos UDP (inviable con los 4 puertos disponibles en AirVPN).
- Tener la playlist y el navegador compartido en páginas/logins separados.

---

## 3. Restricciones y Entorno del Servidor

### Hardware y SO del Host (verificado)
- **Sistema Operativo:** Linux — Fedora 45 (`7.3.6-300.fc45.x86_64`)
- **CPU:** AMD Ryzen 5 5600G (6 núcleos / 12 hilos)
- **RAM:** 31 GiB (~13 GiB disponibles en uso normal)
- **GPU:** AMD Radeon RX 6600 / 6600 XT (Navi 23, VA-API disponible para codificación por hardware en Neko)
- **Herramientas disponibles:** Docker `29.10.1`, `node`, `python3`, `ffmpeg`

### Red, Ancho de Banda y AirVPN (verificado)
- **Conexión:** Starlink — ~324 Mbps descarga / **~10 Mbps subida** (`9.99 Mbps` medidos), ~69 ms ping.
- **Implicación directa del techo de ~10 Mbps de subida:**
  - **Voz (Opus 96–128 kbps):** ~0.7–0.9 Mbps totales para 7 receptores remotos. Funciona sin problemas y con calidad excelente.
  - **Video / Pantalla compartida / Neko:** El servidor reenvía el stream a cada amigo conectado (hasta 7×). Por tanto, el sistema aplicará un **presupuesto de subida (~7–8 Mbps máximo agregado)** mediante **Simulcast + Dynacast** en LiveKit y un perfil adaptable en Neko (p. ej. 720p30 @ ~1 Mbps si hay 6–7 personas mirando, o 1080p @ ~2.5 Mbps si hay 2–3 personas).
  - **Playlist compartida:** La reproducción de video se hará mediante **sincronización en el cliente** (YouTube IFrame API / URLs directas) para consumir **0 Mbps** de subida del servidor. Para música sin anuncios se contempla un modo opcional de **relay de solo audio** (`yt-dlp`, ~128–192 kbps ≈ ~1.1 Mbps para 7 usuarios).
- **Puertos AirVPN (4 disponibles, usaremos 3 + 1 de reserva):**
  - **Puerto 1 (TCP):** `Caddy` (HTTPS + WebSockets + API + señalización LiveKit/Neko).
  - **Puerto 2 (UDP + TCP):** `LiveKit` WebRTC multiplexado (`rtc.udp_port` / `rtc.tcp_port`).
  - **Puerto 3 (UDP + TCP):** `Neko` WebRTC multiplexado (`NEKO_WEBRTC_UDPMUX` / `TCPMUX`).
  - **Puerto 4:** Reserva libre.
- **DNS y TLS:** Dominio gratuito de **DuckDNS** (`*.duckdns.org`) + **Caddy** compilado con el plugin `caddy-dns/duckdns` para emitir certificados HTTPS mediante desafío **DNS-01** (ya que AirVPN no abre los puertos 80/443).

---

## 4. Enfoques Considerados

### Opción 1: Stack Modular Unificado (`Gluetun` + `Caddy` + `LiveKit` + `Neko` + `Backend/Frontend`) — **ELEGIDA**
- **Descripción:** Todo el stack corre en Docker Compose compartiendo la red VPN de `gluetun`. LiveKit maneja voz/video/pantalla con Simulcast/Dynacast en 1 puerto UDP/TCP; Neko provee 1 navegador compartido con VA-API; un backend ligero gestiona auth, chat SQLite y sincronización de playlist; y un frontend web tipo Discord unifica todo.
- **Trade-offs:** Requiere construir el shell web y el backend coordinador, pero da control total sobre los límites de bitrate (vital para 10 Mbps de subida) y la integración de puertos en AirVPN.

### Opción 2: Clon completo de Discord (`Revolt/Stoat` o `Spacebar`) + Servicios aparte
- **Trade-offs:** Stack pesado con múltiples bases de datos para solo 8 usuarios, difícil de afinar para un techo de 10 Mbps de subida y sin integración nativa de Neko/playlist.

### Opción 3: `Matrix` (`Synapse`) + `Element Call` + Widgets
- **Trade-offs:** Complejidad innecesaria de federación/Matrix y fricción con iframes/widgets para audio y co-browsing.

---

## 5. Arquitectura Decidida

```text
[Navegadores Amigos (HTTPS://<subdominio>.duckdns.org:<PUERTO_1>)]
                               │
                               ▼
┌────────────────────────────────────────────────────────────────┐
│                  Contenedor: gluetun (AirVPN)                  │
│  Puertos reenviados: P1 (TCP), P2 (UDP/TCP), P3 (UDP/TCP)      │
│                                                                │
│  ┌──────────────┐   ┌──────────────────┐   ┌────────────────┐  │
│  │    Caddy     │   │  LiveKit Server  │   │  Neko (1 inst) │  │
│  │ (DuckDNS TLS │   │  (Opus HQ +      │   │  Chromium +    │  │
│  │  + Proxy)    │   │   Simulcast/Dyn) │   │  VA-API RX6600 │  │
│  └──────┬───────┘   └────────▲─────────┘   └───────▲────────┘  │
│         │                    │                     │           │
│         ▼                    │ Tokens              │           │
│  ┌───────────────────────────┴─────────────────────┴────────┐  │
│  │              Frontend (React/Vite) + Backend             │  │
│  │  - Auth simple (código servidor + usuario/pass SQLite)   │  │
│  │  - Chat de texto + Salas de voz                          │  │
│  │  - Playlist Sync (YouTube/URLs cliente + audio opcional) │  │
│  └──────────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────────┘
```

### Detalles clave acordados
1. **Aislamiento VPN (`gluetun`):** `caddy`, `livekit` y `neko` (y opcionalmente el backend/frontend en la misma red interna) exponen sus puertos únicamente a través de `gluetun`.
2. **Autenticación simple y persistente:**
   - Registro: requiere `SERVER_INVITE_CODE` (variable en `.env`) + elegir nombre de usuario y contraseña.
   - Login posterior: solo usuario y contraseña (sesión JWT/cookie HTTP-only). El primer usuario registrado (o el definido en `.env`) tiene rol de admin para gestionar canales/usuarios.
3. **Subida de archivos en chat:** Se mantiene acotada o en el criterio del implementador (imágenes ligeras en volumen Docker si se incluye, respetando el límite de 10 Mbps).

---

## 6. Decisiones que quedan para el implementador

- Stack exacto del `frontend` (p. ej. React + Vite + TypeScript) y `backend` (p. ej. Node/Fastify o Python/FastAPI).
- Esquema exacto de SQLite (tablas `users`, `channels`, `messages`, `playlist_items`).
- Configuración exacta de bitrates/capas Simulcast en `livekit.yaml` y presets de calidad de `neko` ajustados al techo de ~10 Mbps.
- Soporte opcional de subida de imágenes pequeñas en el chat de texto.
- Manejo de acceso local en LAN para el administrador (hairpinning o acceso directo por IP local sin romper HTTPS).
