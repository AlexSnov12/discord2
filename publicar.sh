#!/usr/bin/env bash
# Reconstruye las imágenes de Docker Compose y reempaqueta el AppImage de Linux
# en paralelo para publicar cambios de frontend, backend y cliente nativo.
# El AppImage solo se recompila si cambió el motor nativo o el cascarón de escritorio
# (o con --force-appimage); si no, se reutiliza el existente.
# Opciones:
#   --skip-tests      Omite las pruebas del frontend.
#   --force-appimage  Fuerza la recompilación del AppImage aunque no haya cambios.
#   --push            Compila sin levantar el stack local y sube las imágenes a GHCR
#                     (el servidor de Windows las descarga luego; evita choque de VPN/DuckDNS).
#   --up              Combinada con --push, también levanta el stack local.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${ROOT_DIR}"

SKIP_TESTS=0
FORCE_APPIMAGE=0
PUSH=0
UP=0
for arg in "$@"; do
  case "${arg}" in
    --skip-tests) SKIP_TESTS=1 ;;
    --force-appimage) FORCE_APPIMAGE=1 ;;
    --push) PUSH=1 ;;
    --up) UP=1 ;;
    *) echo "Opción desconocida: ${arg}" >&2; exit 2 ;;
  esac
done

DO_UP=1
if [ "${PUSH}" -eq 1 ] && [ "${UP}" -eq 0 ]; then
  DO_UP=0
fi

BUILD_ARGS=()
if [ "${DO_UP}" -eq 0 ]; then
  BUILD_ARGS+=(--no-up)
fi

# Con --push, comprobar antes de compilar que el árbol está limpio (el tag :<sha> debe
# corresponder al código compilado).
if [ "${PUSH}" -eq 1 ]; then
  "${ROOT_DIR}/scripts/publicar-imagenes.sh" --check
fi

if [ "${SKIP_TESTS}" -eq 0 ]; then
  echo "[1/3] Ejecutando pruebas del frontend..."
  npm --prefix frontend test -- --run
fi

if [ "${DO_UP}" -eq 1 ]; then
  echo "[2/3] Reconstruyendo imágenes Docker y reempaquetando AppImage en paralelo..."
else
  echo "[2/3] Compilando imágenes Docker (sin levantar stack local) y reempaquetando AppImage en paralelo..."
fi
"${ROOT_DIR}/scripts/compose-build-sequential.sh" "${BUILD_ARGS[@]}" &
DOCKER_PID=$!

RELEASES_DIR="${RELEASES_DIR:-/mnt/media/Discord2}"
mkdir -p "${RELEASES_DIR}"

# Huella del código que entra en el AppImage (motor nativo + cascarón + empaquetado).
APPIMAGE_STAMP="${RELEASES_DIR}/.appimage-source-hash"
APPIMAGE_HASH="$(git -C "${ROOT_DIR}" ls-files -s -- native-client desktop scripts/build-linux-desktop.sh scripts/package-appimage.sh | sha256sum | cut -d' ' -f1)"
APPIMAGE_PID=""
if [ "${FORCE_APPIMAGE}" -eq 0 ] && [ -f "${RELEASES_DIR}/discord2.AppImage" ] \
   && [ "$(cat "${APPIMAGE_STAMP}" 2>/dev/null || true)" = "${APPIMAGE_HASH}" ]; then
  echo "AppImage sin cambios en motor/cascarón: se reutiliza (usa --force-appimage para recompilar)."
else
  { "${ROOT_DIR}/scripts/build-linux-desktop.sh" && echo "${APPIMAGE_HASH}" > "${APPIMAGE_STAMP}"; } &
  APPIMAGE_PID=$!
fi

STATUS=0
wait "${DOCKER_PID}" || STATUS=$?
if [ -n "${APPIMAGE_PID}" ]; then wait "${APPIMAGE_PID}" || STATUS=$?; fi

if [ "${STATUS}" -ne 0 ]; then
  echo "Error durante la publicación (código ${STATUS})." >&2
  exit "${STATUS}"
fi

if [ "${PUSH}" -eq 1 ]; then
  echo ""
  echo "[3/3] Publicando imágenes en GHCR..."
  "${ROOT_DIR}/scripts/publicar-imagenes.sh"
fi

echo ""
if [ "${DO_UP}" -eq 1 ]; then
  if [ "${PUSH}" -eq 0 ]; then
    echo "[3/3] Estado de los servicios:"
  else
    echo "Estado de los servicios locales:"
  fi
  docker compose ps
  echo ""
  echo "Publicación completa."
  echo " - Web: https://disc2.duckdns.org:18178"
  echo " - AppImage: ${RELEASES_DIR}/discord2.AppImage"
else
  echo "Publicación completa (imágenes subidas a GHCR; stack local no levantado, usa --up para arrancarlo)."
  echo " - AppImage: ${RELEASES_DIR}/discord2.AppImage"
fi
