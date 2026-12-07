#!/usr/bin/env bash
# Reconstruye únicamente las imágenes de Docker Compose (útil cuando no hace falta
# reempaquetar la app de escritorio).
# Opciones:
#   --skip-tests  Omite las pruebas del frontend.
#   --push        Compila sin levantar el stack local y sube las imágenes a GHCR
#                 (el servidor de Windows las descarga luego; evita choque de VPN/DuckDNS).
#   --up          Combinada con --push, también levanta el stack local.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${ROOT_DIR}"

SKIP_TESTS=0
PUSH=0
UP=0
for arg in "$@"; do
  case "${arg}" in
    --skip-tests) SKIP_TESTS=1 ;;
    --push) PUSH=1 ;;
    --up) UP=1 ;;
    *) echo "Opción desconocida: ${arg}" >&2; exit 2 ;;
  esac
done

DO_UP=1
if [ "${PUSH}" -eq 1 ] && [ "${UP}" -eq 0 ]; then
  DO_UP=0
fi

TOTAL_STEPS=2
if [ "${PUSH}" -eq 1 ]; then
  TOTAL_STEPS=3
fi

# Con --push, comprobar antes de compilar que el árbol está limpio (el tag :<sha> debe
# corresponder al código compilado).
if [ "${PUSH}" -eq 1 ]; then
  "${ROOT_DIR}/scripts/publicar-imagenes.sh" --check
fi

if [ "${SKIP_TESTS}" -eq 0 ]; then
  echo "[1/${TOTAL_STEPS}] Ejecutando pruebas del frontend..."
  npm --prefix frontend test -- --run
fi

if [ "${DO_UP}" -eq 1 ]; then
  echo "[2/${TOTAL_STEPS}] Reconstruyendo y reiniciando imágenes Docker..."
  "${ROOT_DIR}/scripts/compose-build-sequential.sh"
else
  echo "[2/${TOTAL_STEPS}] Compilando imágenes Docker (sin levantar stack local)..."
  "${ROOT_DIR}/scripts/compose-build-sequential.sh" --no-up
fi

if [ "${PUSH}" -eq 1 ]; then
  echo "[3/${TOTAL_STEPS}] Publicando imágenes en GHCR..."
  "${ROOT_DIR}/scripts/publicar-imagenes.sh"
fi

echo ""
if [ "${DO_UP}" -eq 1 ]; then
  docker compose ps
  echo ""
  echo "Imágenes rearmadas. Disponible en: https://disc2.duckdns.org:18178"
else
  echo "Imágenes compiladas y subidas a GHCR (stack local no levantado; usa --up para arrancarlo)."
fi
