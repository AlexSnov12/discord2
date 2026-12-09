#!/usr/bin/env bash
# Firma y publica la AppImage de Linux ya compilada por scripts/build-linux-desktop.sh
# (carpeta con Discord2-<versión>.AppImage y latest-linux.yml).
#
#   scripts/publicar-linux.sh [carpeta-del-build]      (por defecto releases/linux)
#
# 1. Firma latest-linux.yml con la clave Ed25519 del proyecto (scripts/firmar-actualizacion.js;
#    clave en $DISCORD2_UPDATE_KEY o ~/.config/discord2/firma-actualizaciones.pem) y lo comprueba.
# 2. Copia a $RELEASES_DIR (por defecto /mnt/media/Discord2, que Caddy sirve en /download), en
#    este orden:
#      a) Discord2-<versión>.AppImage   (la que descargan las apps al actualizarse)
#      b) discord2.AppImage             (copia estable para compartir: siempre la última)
#      c) latest-linux.yml              (el último: ninguna app ve la versión nueva antes de que
#                                        su AppImage esté completa)
#    Cada archivo se escribe con un nombre temporal y se renombra, así nadie descarga uno a medias.
#    No borra nada: las versiones anteriores (Discord2-*.AppImage) se quedan.
# Ver docs/actualizaciones-firmadas.md.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-${ROOT_DIR}/releases/linux}"
RELEASES_DIR="${RELEASES_DIR:-/mnt/media/Discord2}"
FEED="${SRC}/latest-linux.yml"

test -f "${FEED}" || { echo "No existe ${FEED} (compila antes con scripts/build-linux-desktop.sh)" >&2; exit 1; }
NAME="$(sed -n 's/^path: //p' "${FEED}" | head -n1)"
VERSION="$(sed -n 's/^version: //p' "${FEED}" | head -n1)"
case "${NAME}" in
  Discord2-*.AppImage) ;;
  *) echo "latest-linux.yml apunta a un archivo inesperado: '${NAME}'" >&2; exit 1 ;;
esac
test -f "${SRC}/${NAME}" || { echo "No existe ${SRC}/${NAME}" >&2; exit 1; }

node "${ROOT_DIR}/scripts/firmar-actualizacion.js" "${FEED}"
node "${ROOT_DIR}/scripts/firmar-actualizacion.js" --verificar "${FEED}"

mkdir -p "${RELEASES_DIR}"

# Copia atómica: temporal en la misma carpeta + mv (en NTFS no hay symlinks fiables para Caddy
# ni para el servidor de Windows, por eso la estable es una copia y no un enlace).
put() {
  local from="$1" to="$2" mode="$3"
  local tmp="${RELEASES_DIR}/.${to}.tmp.$$"
  install -m "${mode}" "${from}" "${tmp}"
  mv -f "${tmp}" "${RELEASES_DIR}/${to}"
}

if [ -f "${RELEASES_DIR}/${NAME}" ] && ! cmp -s "${SRC}/${NAME}" "${RELEASES_DIR}/${NAME}"; then
  echo "aviso: ya había un ${NAME} distinto publicado (recompilación sin subir versión)." >&2
  echo "       Las apps que ya tienen ${VERSION} no lo descargarán: sube la versión para repartir cambios." >&2
fi

put "${SRC}/${NAME}" "${NAME}" 755
put "${SRC}/${NAME}" "discord2.AppImage" 755
put "${FEED}" "latest-linux.yml" 644

echo "Publicado en ${RELEASES_DIR}: ${NAME} (${VERSION}), discord2.AppImage y latest-linux.yml firmado."
