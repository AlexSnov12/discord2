#!/usr/bin/env bash
# Reconstruye las imágenes de Docker Compose y reempaqueta el AppImage de Linux
# en paralelo para publicar cambios de frontend, backend y cliente nativo.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${ROOT_DIR}"

if [ "${1:-}" != "--skip-tests" ]; then
  echo "[1/3] Ejecutando pruebas del frontend..."
  npm --prefix frontend test -- --run
fi

echo "[2/3] Reconstruyendo imágenes Docker y reempaquetando AppImage en paralelo..."
"${ROOT_DIR}/scripts/compose-build-sequential.sh" &
DOCKER_PID=$!

"${ROOT_DIR}/scripts/build-linux-desktop.sh" &
APPIMAGE_PID=$!

STATUS=0
wait "${DOCKER_PID}" || STATUS=$?
wait "${APPIMAGE_PID}" || STATUS=$?

if [ "${STATUS}" -ne 0 ]; then
  echo "Error durante la publicación (código ${STATUS})." >&2
  exit "${STATUS}"
fi

echo ""
echo "[3/3] Estado de los servicios:"
docker compose ps
echo ""
echo "Publicación completa."
echo " - Web: https://disc2.duckdns.org:18178"
echo " - AppImage: ${ROOT_DIR}/releases/discord2.AppImage"
