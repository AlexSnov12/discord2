#!/usr/bin/env bash
# Regenera todos los iconos de la app a partir de los SVG maestros (casete Mixtape):
#   desktop/icons/icon.svg        maestro (32 px en adelante)
#   desktop/icons/icon-small.svg  versión simplificada en rejilla de 16 (16 y 24 px)
# Requiere ImageMagick 7 (`magick`) con librsvg. Los PNG/ICO generados se versionan en git.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ICONS="${ROOT_DIR}/desktop/icons"
PUBLIC="${ROOT_DIR}/frontend/public"
MASTER="${ICONS}/icon.svg"
SMALL="${ICONS}/icon-small.svg"
ASFALTO='#0e0e10'
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT

command -v magick >/dev/null || { echo "Falta ImageMagick (magick)" >&2; exit 1; }

# png <svg> <tamaño> <salida>: rasteriza con margen de densidad y reduce con buen filtro.
png() {
  local svg="$1" size="$2" out="$3"
  if [[ "${svg}" == "${SMALL}" ]]; then
    # La rejilla de 16 se rasteriza a su tamaño exacto (múltiplo de 16/8) para mantener los bordes nítidos.
    magick -background none -density "$((96 * size / 16))" "${svg}" -resize "${size}x${size}" -depth 8 -strip "PNG32:${out}"
  else
    magick -background none -density 600 "${svg}" -resize "${size}x${size}" -depth 8 -strip "PNG32:${out}"
  fi
}

for size in 16 24; do png "${SMALL}" "${size}" "${TMP}/${size}.png"; done
for size in 32 48 64 128 180 192 256 512; do png "${MASTER}" "${size}" "${TMP}/${size}.png"; done

# Escritorio (Electron, AppImage, electron-builder).
cp "${TMP}/512.png" "${ICONS}/icon.png"
cp "${TMP}/256.png" "${ICONS}/256x256.png"
cp "${TMP}/128.png" "${ICONS}/128x128.png"
cp "${TMP}/32.png" "${ICONS}/32x32.png"
cp "${TMP}/24.png" "${ICONS}/tray.png"     # bandeja (Linux/Windows escalan a 22-24 px)
cp "${TMP}/48.png" "${ICONS}/tray@2x.png"
magick "${TMP}"/{16,24,32,48,64,128,256}.png -type TrueColorAlpha "${ICONS}/icon.ico"

# Web (favicon, apple-touch-icon, iconos grandes).
mkdir -p "${PUBLIC}"
cp "${MASTER}" "${PUBLIC}/favicon.svg"
magick "${TMP}"/{16,24,32,48}.png -type TrueColorAlpha "${PUBLIC}/favicon.ico"
# iOS no admite transparencia: se rellena la esquina cortada con el asfalto.
magick "${TMP}/180.png" -background "${ASFALTO}" -flatten -depth 8 -strip "PNG24:${PUBLIC}/apple-touch-icon.png"
cp "${TMP}/192.png" "${PUBLIC}/icon-192.png"
cp "${TMP}/512.png" "${PUBLIC}/icon-512.png"

echo "Iconos regenerados en ${ICONS} y ${PUBLIC}"
