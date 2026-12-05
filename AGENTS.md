# Discord 2 — Reglas y Guía para Agentes (Claude & Antigravity)

Este repositorio contiene **Discord 2**, una aplicación de voz, video y navegador compartido auto-hospedada. Este documento define las reglas de trabajo y el mapa técnico compartido entre **Claude** y **Antigravity**.

---

## Reglas de Trabajo

1. **Rama propia obligatoria:** Antes de empezar cualquier cambio de código, crea y trabaja en una rama dedicada (`git checkout -b <tipo>/<nombre>`), nunca edites directo en `main` salvo documentación/configuración explícitamente pedida en `main`.
2. **Consultar cambios importantes:** Antes de tomar decisiones arquitectónicas, cambiar de stack (ej. sustituir Electron), modificar flujos críticos o eliminar funcionalidad, **pregunta primero al usuario**.
3. **Modelo y esfuerzo adecuados:** Usa el modelo y nivel de esfuerzo acorde a la complejidad de la tarea (tareas simples/búsquedas con esfuerzo ligero; arquitectura, debugging complejo o refactors multi-módulo con razonamiento profundo).
4. **Colaboración multi-agente (Claude + Antigravity):** Ambos agentes operan sobre este mismo repo. Mantén commits limpios, mensajes claros y actualiza la documentación/tests para que cualquiera de los dos pueda continuar sin fricción.
5. **Publicación con los scripts del proyecto:**
   - `./publicar.sh` — Ejecuta tests del frontend y reconstruye **en paralelo** las imágenes Docker (`scripts/compose-build-sequential.sh`: compila cada imagen por separado para evitar el error de BuildKit `only one connection allowed`) y el paquete Linux (`releases/discord2.AppImage` vía `scripts/build-linux-desktop.sh`). Admite `--skip-tests`.
   - `./rearmar.sh` — Ejecuta tests del frontend y reconstruye **solo** las imágenes Docker (`scripts/compose-build-sequential.sh`), sin reempaquetar la app de escritorio. Admite `--skip-tests`.
   - `./iniciar.sh` / `./apagar.sh` / `./estado.sh` — Gestión básica del stack Docker Compose.

---

## Arquitectura del Repositorio

- `frontend/` — UI en React + Vite + TypeScript (`livekit-client`, `useRoomStore`, `VoiceStage.tsx`, `NekoPanel.tsx`, `utils/nativeBridge.ts`).
  - Tests: `npm --prefix frontend test -- --run`
  - Build / Typecheck: `npm --prefix frontend run build`
- `backend/` — Servidor Node.js / TypeScript (auth, salas, tokens LiveKit con soporte `viewerToken`, configuración Neko).
- `native-client/` — Motor multimedia nativo en Rust (`discord2-native-client`): audio (`cpal`, `nnnoiseless`), captura de pantalla y audio del sistema (`xdg-desktop-portal` + PipeWire en Linux, `scap` en Windows/macOS), y cliente LiveKit SFU. Expone puente JSON-RPC 2.0 en `ws://127.0.0.1:47821`.
  - Tests en contenedor Podman (`discord2-linux-builder:ubuntu24-v4`, Node 22 + Rust + libva para codificación H.264 por GPU): `cargo test --manifest-path native-client/Cargo.toml`
- `desktop/` — Cascarón de escritorio en **Electron** (Chromium, WebRTC completo: pantallas remotas a resolución completa y Neko dentro de la app).
  - `src/main.js` (ventana, bandeja, permisos, navegación), `src/preload.js` (`window.discord2Desktop`: detección + respaldo IPC al motor), `src/sidecar.js` (arranca/reinicia `discord2-native-client`), `src/nativeForwarder.js` (IPC ⇄ `ws://127.0.0.1:47821`), `src/policy.js` (reglas de origen/permisos), `ui/index.html` (selector de servidor), `linux/AppRun` (pasa `--no-sandbox` solo si el kernel/AppArmor bloquea los user namespaces).
  - Tests: `npm --prefix desktop test` · Ejecutar en local: `npm --prefix desktop start` (usa `native-client/target/release/` o `DISCORD2_NATIVE_CLIENT`).
  - El AppImage lo arma `scripts/build-linux-desktop.sh` (electron-builder `--linux dir` + `scripts/package-appimage.sh`).
  - El frontend sigue aceptando el transporte IPC del antiguo cascarón Tauri para no romper AppImages ya instalados.
- `docker-compose.yml` & `infra/` — Stack completo detrás de `gluetun` (AirVPN): `caddy` (HTTPS y `/releases`), `livekit`, `neko` (`m1k1o/neko:chromium`), `backend`, `frontend`.
