#!/usr/bin/env bash
# Reconstruye y reinicia únicamente las imágenes de Docker Compose
# (útil cuando no hace falta reempaquetar la app de escritorio).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${ROOT_DIR}"

if [ "${1:-}" != "--skip-tests" ]; then
  echo "[1/2] Ejecutando pruebas del frontend..."
  npm --prefix frontend test -- --run
fi

echo "[2/2] Reconstruyendo y reiniciando imágenes Docker..."
docker compose up -d --build

echo ""
docker compose ps
echo ""
echo "Imágenes rearmadas. Disponible en: https://disc2.duckdns.org:18178"
