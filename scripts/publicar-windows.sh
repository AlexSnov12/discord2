#!/usr/bin/env bash
# Firma y publica una versión de Windows ya compilada (artefacto del CI manual
# «build-native-client»: *.exe, *.blockmap y latest.yml).
#
#   scripts/publicar-windows.sh <carpeta-del-artefacto>
#
# 1. Firma latest.yml con la clave Ed25519 del proyecto (scripts/firmar-actualizacion.js;
#    clave en $DISCORD2_UPDATE_KEY o ~/.config/discord2/firma-actualizaciones.pem).
# 2. Comprueba la firma.
# 3. Copia instalador, blockmap y latest.yml a $RELEASES_DIR (por defecto /mnt/media/Discord2),
#    que Caddy sirve en /download. latest.yml se copia el último, para que ninguna app vea la
#    versión nueva antes de que esté el instalador.
# Ver docs/actualizaciones-firmadas.md.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:?uso: scripts/publicar-windows.sh <carpeta con latest.yml y el .exe>}"
RELEASES_DIR="${RELEASES_DIR:-/mnt/media/Discord2}"

node "${ROOT_DIR}/scripts/firmar-actualizacion.js" "${SRC}"
node "${ROOT_DIR}/scripts/firmar-actualizacion.js" --verificar "${SRC}"

mkdir -p "${RELEASES_DIR}"
shopt -s nullglob
for f in "${SRC}"/*.exe "${SRC}"/*.blockmap; do
  # El motor suelto (discord2-native-client.exe) también viene en el artefacto: no se publica.
  case "$(basename "$f")" in discord2-native-client*) continue ;; esac
  install -m 644 "$f" "${RELEASES_DIR}/"
done
install -m 644 "${SRC}/latest.yml" "${RELEASES_DIR}/latest.yml"
echo "Publicado en ${RELEASES_DIR}: $(grep -m1 '^version:' "${SRC}/latest.yml")"
