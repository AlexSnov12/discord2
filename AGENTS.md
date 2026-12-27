# Discord 2: instrucciones para agentes

Lee primero `../AGENTS.md` si existe (base común de los proyectos de Alex). Aquí solo va lo propio de Discord 2.

Discord 2 es una aplicación autoalojada de voz, video, chat, pantalla compartida y actividades compartidas con
amigos (navegador Neko, cine con Jellyfin, pizarrón y playlist). Su nombre visible es **Concord**: el nombre
interno sigue siendo Discord 2, así que no se renombran el repo, los contenedores, los paquetes, el binario
(`discord2-*`) ni los identificadores de las apps (`applicationId`, `appId`, `productName`, nombres de los
instaladores), de los que dependen las actualizaciones. El detalle de cada módulo está en
[docs/ARQUITECTURA.md](docs/ARQUITECTURA.md): léelo solo para el módulo que vas a tocar.

## Mapa del código

```
backend/src/        API y tiempo real en Node + TypeScript. Entrada: index.ts; config.ts lee el entorno.
  routes/           Rutas HTTP por tema (media, stickers, jellyfin, whiteboard, brand…).
  ws/roomHub.ts     WebSocket: presencia, chat, playlist, cine, pizarrón y stickers.
  auth.ts, db.ts    Sesiones y SQLite. neko.ts, jellyfin.ts, whiteboard.ts, ytdlp.ts: integraciones.
frontend/src/       React + Vite. App.tsx compone la interfaz y state/useRoomStore.ts guarda el estado.
  components/       Pantallas y paneles. ui/: piezas base del sistema «Mixtape» (docs/DISENO.md).
  utils/            Audio, volumen, sonidos, sincronía del cine y puente con el motor nativo.
  overlay/, whiteboard/   Widgets del overlay y pizarrón (Excalidraw).
desktop/src/        Cascarón Electron: main.js, preload.js, sidecar.js (arranca el motor), updater.js.
native-client/src/  Motor nativo en Rust: audio, mezclador, captura y cliente LiveKit; IPC en 127.0.0.1:47821.
mobile/             App Android (Capacitor): carga la web del servidor; plugins Java Call (voz en 2.º plano) y Shell.
infra/              Caddy, gluetun, LiveKit, vigilante, unidades systemd y asistente de autoalojado.
docker-compose.yml  Stack detrás de gluetun (AirVPN): caddy, livekit, backend, frontend, ddns y neko (perfil).
scripts/            Arranque, publicación, versiones, diagnóstico y sincronización de estado (abajo).
scripts/tests/      Pruebas de los scripts y del autoalojado.
instalar.*          Instaladores públicos (se quedan en la raíz).
docs/               Guías vigentes. docs/historico/: auditorías, mediciones y propuestas pasadas.
```

## Reglas propias

- **Repo público:** nada específico del servidor de Alex en el código (ni IPs, ni rutas de su máquina, ni
  servicios de otros proyectos). Publicar o subir solo con su sí, y siempre con `scripts/lanzar-version.sh`.
- **Interfaz:** cualquier cambio visible en `frontend/` o en la UI de `desktop/` sigue `docs/DISENO.md`.
- **Docker:** `docker compose` solo desde el checkout principal, nunca desde un worktree: los bind mounts
  relativos apuntarían al worktree. Ese checkout es el del servidor en marcha.
- **Motor nativo:** se compila y prueba solo con `scripts/build-linux-desktop.sh` (podman; no hay cargo en el host).
- Otro agente (Antigravity) trabaja en este mismo repo: commits pequeños y claros.

## Scripts (antes de hacer algo a mano)

| Script | Para qué |
| --- | --- |
| `scripts/lanzar-version.sh` | Única vía para integrar ramas, subir versión, publicar y etiquetar (`--push` solo con el sí de Alex) |
| `scripts/revisar-rama.sh RAMA [--tests]` | Revisar una rama antes de integrarla |
| `scripts/rearmar.sh` / `scripts/publicar.sh` | Reconstruir imágenes Docker / Docker y AppImage |
| `scripts/iniciar.sh`, `apagar.sh`, `estado.sh` | Levantar, bajar y ver el stack (guardan y restauran el estado) |
| `scripts/estado-servidor.sh [--logs]` | Diagnóstico completo sin cambios |
| `scripts/recursos.sh` | Consumo del PC |
| `scripts/lanzar-windows.sh` | Build de Windows en Actions (gasta minutos: solo con el acuerdo de Alex) |

Detalle de cada uno: [docs/ARQUITECTURA.md](docs/ARQUITECTURA.md#scripts-del-proyecto-detalle).

## Pruebas

```
npm --prefix backend test
npm --prefix frontend test -- --run && npm --prefix frontend run build
npm --prefix desktop test
bash scripts/tests/autoalojado.test.sh
sh scripts/tests/vigilante-preferido.test.sh
sh scripts/tests/conservar-blockmaps.test.sh
node --test scripts/tests/resumen-diagnostico.test.js
sh scripts/tests/livekit-arrancar.test.sh
```
