# Discord 2 — Reglas y Guía para Agentes (Claude & Antigravity)

Este repositorio contiene **Discord 2**, una aplicación de voz, video y navegador compartido auto-hospedada. Este documento define las reglas de trabajo y el mapa técnico compartido entre **Claude** y **Antigravity**.

---

## Reglas de Trabajo

1. **Rama propia obligatoria:** Antes de empezar cualquier cambio de código, crea y trabaja en una rama dedicada (`git checkout -b <tipo>/<nombre>`), nunca edites directo en `main` salvo documentación/configuración explícitamente pedida en `main`.
2. **Consultar cambios importantes:** Antes de tomar decisiones arquitectónicas, cambiar de stack (ej. sustituir Electron), modificar flujos críticos o eliminar funcionalidad, **pregunta primero al usuario**.
3. **Modelo y esfuerzo adecuados:** Usa el modelo y nivel de esfuerzo acorde a la complejidad de la tarea (tareas simples/búsquedas con esfuerzo ligero; arquitectura, debugging complejo o refactors multi-módulo con razonamiento profundo).
4. **Colaboración multi-agente (Claude + Antigravity):** Ambos agentes operan sobre este mismo repo. Mantén commits limpios, mensajes claros y actualiza la documentación/tests para que cualquiera de los dos pueda continuar sin fricción.
5. **Publicación con los scripts del proyecto:**
   - `./publicar.sh` — Ejecuta tests del frontend y reconstruye **en paralelo** las imágenes Docker (`scripts/compose-build-sequential.sh`: compila cada imagen por separado para evitar el error de BuildKit `only one connection allowed`) y el paquete Linux (`releases/discord2.AppImage` vía `scripts/build-linux-desktop.sh`). Admite `--skip-tests`, `--force-appimage`, `--push` (compila con `--no-up` y sube a GHCR sin levantar el stack local) y `--up` (combinada con `--push`, también levanta el stack local). El AppImage solo se recompila si cambió `native-client/`, `desktop/` o sus scripts de empaquetado (huella en `releases/.appimage-source-hash`). El flujo de Windows de GitHub Actions es solo manual.
   - `./rearmar.sh` — Ejecuta tests del frontend y reconstruye **solo** las imágenes Docker (`scripts/compose-build-sequential.sh`), sin reempaquetar la app de escritorio. Admite `--skip-tests`, `--push` y `--up`. Es lo habitual cuando no cambió el motor nativo ni el cascarón de escritorio (frontend, backend, infra).
   - `scripts/publicar-imagenes.sh` — Sube a GHCR (`ghcr.io/alexsnov12/discord2-{caddy,backend,frontend}`) las imágenes ya compiladas con `:latest` y `:<sha-12>` (comprueba árbol git limpio salvo `--allow-dirty`).
   - `scripts/actualizar.sh` — Usado en el servidor de Windows (WSL2) para actualizarse solo desde git y GHCR sin compilar (`--dry-run` simula; ver `docs/migracion-windows.md`).
   - `./iniciar.sh` / `./apagar.sh` / `./estado.sh` — Gestión básica del stack Docker Compose. `iniciar.sh` levanta vía `scripts/sincronizar-estado.sh levantar` (restaura antes el estado del disco compartido si toca) y `apagar.sh` guarda el estado tras bajar.
   - `scripts/sincronizar-estado.sh` — Sincroniza el estado entre Fedora y Windows (dual boot, nunca a la vez) mediante una copia común en `<FILES_HOST_DIR>/.estado/`: base SQLite (copia con la API de backup vía `docker exec`, ayudante `scripts/sincro-sqlite.js`), `uploads/` y volúmenes de Caddy, con metadatos, 12 copias rotadas y detección de conflictos (`conflictos/`, nunca sobrescribe si los dos lados cambiaron). Órdenes: `guardar [--si-corre] [--forzar]`, `restaurar [--detener] [--forzar]`, `levantar [args de compose up]`, `estado`. Fedora: unidades en `infra/systemd/sincronizacion/` (`sudo infra/systemd/sincronizacion/instalar.sh`). Windows: `scripts/windows/programar-sincronizacion.ps1`. Detalles en `docs/migracion-windows.md`. Las pruebas de restauración se hacen con volúmenes desechables (`D2_VOL_*`, `D2_ESTADO_DIR`, `D2_SINCRO_LOCAL`), nunca contra los del servidor en vivo.

---

## Arquitectura del Repositorio

- `frontend/` — UI en React + Vite + TypeScript (`livekit-client`, `useRoomStore`, `VoiceStage.tsx`, `NekoPanel.tsx`, `utils/nativeBridge.ts`).
  - Tests: `npm --prefix frontend test -- --run`
  - Build / Typecheck: `npm --prefix frontend run build`
  - **Diseño visual «Mixtape»:** toda pantalla o componente nuevo sigue `docs/DISENO.md` (tokens `--mx-*` en `frontend/src/styles/tokens.css`, `mixtape.css`, `components/ui/EmptyState.tsx`, avatar disquete en `Avatar.tsx`, lista de comprobación al final).
- `backend/` — Servidor Node.js / TypeScript (auth, salas, tokens LiveKit con soporte `viewerToken`, configuración Neko).
  - Stickers: `backend/src/routes/stickers.ts` (importa `.wastickers`/zip con el lector `zip.ts`, valida imagen/sonido por bytes en `stickerMedia.ts`, guarda en `FILES_DIR/stickers/<paquete>/`), mensaje WS `sticker:react` en `ws/roomHub.ts` (cooldown por usuario en servidor, difusión solo al canal de voz) y, en el frontend, `StickerPicker.tsx`, `StickerReactionLayer.tsx` y `utils/stickerSound.ts` (Web Audio, ganancia fija 0.35 × volumen del usuario). Límites con `STICKER_*` (ver `.env.example`).
- `native-client/` — Motor multimedia nativo en Rust (`discord2-native-client`): audio (`cpal`, `nnnoiseless`), captura de pantalla y audio del sistema (`xdg-desktop-portal` + PipeWire en Linux, `scap` en Windows/macOS), y cliente LiveKit SFU. Expone puente JSON-RPC 2.0 en `ws://127.0.0.1:47821`.
  - Tests en contenedor Podman (`discord2-linux-builder:ubuntu24-v4`, Node 22 + Rust + libva para codificación H.264 por GPU): `cargo test --manifest-path native-client/Cargo.toml`
- `desktop/` — Cascarón de escritorio en **Electron** (Chromium, WebRTC completo: pantallas remotas a resolución completa y Neko dentro de la app).
  - `src/main.js` (ventana, bandeja, permisos, navegación), `src/preload.js` (`window.discord2Desktop`: detección + respaldo IPC al motor), `src/sidecar.js` (arranca/reinicia `discord2-native-client`), `src/nativeForwarder.js` (IPC ⇄ `ws://127.0.0.1:47821`), `src/policy.js` (reglas de origen/permisos), `ui/index.html` (selector de servidor), `linux/AppRun` (pasa `--no-sandbox` solo si el kernel/AppArmor bloquea los user namespaces).
  - Tests: `npm --prefix desktop test` · Ejecutar en local: `npm --prefix desktop start` (usa `native-client/target/release/` o `DISCORD2_NATIVE_CLIENT`).
  - El AppImage lo arma `scripts/build-linux-desktop.sh` (electron-builder `--linux dir` + `scripts/package-appimage.sh`).
  - El frontend sigue aceptando el transporte IPC del antiguo cascarón Tauri para no romper AppImages ya instalados.
- `docker-compose.yml` & `infra/` — Stack completo detrás de `gluetun` (AirVPN): `caddy` (HTTPS y `/releases`), `livekit`, `neko` (`m1k1o/neko:chromium`), `backend`, `frontend`, `duckdns`.
  - `duckdns` (`infra/duckdns/update.sh`, imagen `curlimages/curl`): corre en la red de gluetun y cada `DUCKDNS_INTERVAL` s (30 por defecto) compara la IP pública de salida de la VPN con la que devuelven los NS de DuckDNS; solo si difieren llama a la API de DuckDNS con `DUCKDNS_DOMAIN`/`DUCKDNS_TOKEN` (el token no se imprime). Así `DUCKDNS_DOMAIN` sigue al servidor AirVPN cuando gluetun se reconecta. Logs: `docker logs discord2-duckdns`. `DUCKDNS_DRY_RUN=1` lo ejecuta sin llamar a la API. Caddy usa el mismo token solo para el reto ACME DNS.
  - `gluetun` se fija a un servidor AirVPN con `SERVER_NAMES` en `.env` (hoy `Unurgunite`, Nueva York) para que la IP pública no cambie al reiniciar; si ese servidor cae, gluetun no conecta hasta cambiarlo. Su entrypoint `infra/gluetun/local-rtc-rules.sh` añade las reglas DNAT del atajo local (`docs/propuesta-publicar-local.md`).
  - Todos los servicios con `network_mode: service:gluetun` declaran `depends_on.gluetun.restart: true`: si gluetun se reinicia con Docker Compose (`docker compose restart gluetun`, `up -d`), Compose reinicia también los dependientes. Un `docker restart discord2-gluetun` directo (fuera de Compose) los deja caídos con código 128; en ese caso ejecuta `./iniciar.sh` o `docker compose up -d`.
  - Ejecuta `docker compose` siempre desde el checkout principal, no desde un worktree: los bind mounts relativos (`./releases`, `./cookies`, `./infra/...`) apuntarían al worktree.
