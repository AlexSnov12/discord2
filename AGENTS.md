# Discord 2 — Reglas y Guía para Agentes (Claude & Antigravity)

Este repositorio contiene **Discord 2**, una aplicación de voz, video y navegador compartido auto-hospedada. Este documento define las reglas de trabajo y el mapa técnico compartido entre **Claude** y **Antigravity**.

---

## Reglas de Trabajo

1. **Rama propia obligatoria:** Antes de empezar cualquier cambio de código, crea y trabaja en una rama dedicada (`git checkout -b <tipo>/<nombre>`), nunca edites directo en `main` salvo documentación/configuración explícitamente pedida en `main`.
2. **Consultar cambios importantes:** Antes de tomar decisiones arquitectónicas, cambiar de stack (ej. migrar de Tauri a Electron), modificar flujos críticos o eliminar funcionalidad, **pregunta primero al usuario**.
3. **Modelo y esfuerzo adecuados:** Usa el modelo y nivel de esfuerzo acorde a la complejidad de la tarea (tareas simples/búsquedas con esfuerzo ligero; arquitectura, debugging complejo o refactors multi-módulo con razonamiento profundo).
4. **Colaboración multi-agente (Claude + Antigravity):** Ambos agentes operan sobre este mismo repo. Mantén commits limpios, mensajes claros y actualiza la documentación/tests para que cualquiera de los dos pueda continuar sin fricción.
5. **Publicación con los scripts del proyecto:**
   - `./publicar.sh` — Ejecuta tests del frontend y reconstruye **en paralelo** las imágenes Docker (`docker compose up -d --build`) y el paquete Linux (`releases/discord2.AppImage` vía `scripts/build-linux-desktop.sh`). Admite `--skip-tests`.
   - `./rearmar.sh` — Ejecuta tests del frontend y reconstruye **solo** las imágenes Docker (`docker compose up -d --build`), sin reempaquetar la app de escritorio. Admite `--skip-tests`.
   - `./iniciar.sh` / `./apagar.sh` / `./estado.sh` — Gestión básica del stack Docker Compose.

---

## Arquitectura del Repositorio

- `frontend/` — UI en React + Vite + TypeScript (`livekit-client`, `useRoomStore`, `VoiceStage.tsx`, `NekoPanel.tsx`, `utils/nativeBridge.ts`).
  - Tests: `npm --prefix frontend test -- --run`
  - Build / Typecheck: `npm --prefix frontend run build`
- `backend/` — Servidor Node.js / TypeScript (auth, salas, tokens LiveKit con soporte `viewerToken`, configuración Neko).
- `native-client/` — Motor multimedia nativo en Rust (`discord2-native-client`): audio (`cpal`, `nnnoiseless`), captura de pantalla y audio del sistema (`xdg-desktop-portal` + PipeWire en Linux, `scap` en Windows/macOS), y cliente LiveKit SFU. Expone puente JSON-RPC 2.0 en `ws://127.0.0.1:47821`.
  - Tests en contenedor Podman (`discord2-linux-builder:ubuntu24-v2`): `cargo test --manifest-path native-client/Cargo.toml`
- `desktop/` — Cascarón de escritorio actual en Tauri v2 (`desktop/src-tauri/` + `desktop/ui/` + `desktop/linux/AppRun`).
  - **Limitación conocida en Linux:** `libwebkit2gtk-4.1` de Ubuntu 24.04 y Fedora viene compilado con `-DENABLE_WEB_RTC=OFF`, por lo que el WebView no soporta `RTCPeerConnection` (ni para pantallas remotas de LiveKit ni para Neko).
- `docker-compose.yml` & `infra/` — Stack completo detrás de `gluetun` (AirVPN): `caddy` (HTTPS y `/releases`), `livekit`, `neko` (`m1k1o/neko:chromium`), `backend`, `frontend`.
