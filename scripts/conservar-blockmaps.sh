#!/bin/sh
# Deja junto al instalador nuevo de Windows los «blockmaps» de las últimas versiones publicadas, para que las
# apps instaladas se actualicen descargando solo los bloques que cambiaron.
#
#   scripts/conservar-blockmaps.sh [CARPETA] [N]
#
# electron-updater (Windows) compara el blockmap de la versión instalada con el de la nueva y lo busca en la
# misma carpeta que el instalador nuevo (`<carpeta>/Discord2 Setup <versión instalada>.exe.blockmap`). Si no
# está, descarga el instalador entero (~140 MB). Cada blockmap pesa ~150 KB.
#
# - CARPETA: la que se sirve en /download (por defecto $RELEASES_DIR o /mnt/media/Discord2).
# - N: cuántas versiones conservar en la carpeta (por defecto $WINDOWS_BLOCKMAPS_CONSERVAR o 6, la actual
#   incluida). Quien tenga una versión más vieja descarga el instalador entero, como siempre.
#
# Los de las N versiones más recientes (de la carpeta o de old-releases/) quedan en la carpeta (se copian
# desde old-releases/ si hace falta); los más viejos se mueven a old-releases/. Nunca se borra la única copia
# de un blockmap. Se puede repetir sin efectos.
set -eu

DIR="${1:-${RELEASES_DIR:-/mnt/media/Discord2}}"
N="${2:-${WINDOWS_BLOCKMAPS_CONSERVAR:-6}}"
OLD="${DIR}/old-releases"
PREFIJO="Discord2 Setup "
SUFIJO=".exe.blockmap"

case "${N}" in '' | *[!0-9]*) echo "N debe ser un número: ${N}" >&2; exit 2 ;; esac
[ -d "${DIR}" ] || { echo "No existe la carpeta ${DIR}" >&2; exit 1; }
mkdir -p "${OLD}"

# Versiones con blockmap, de la más reciente a la más vieja (sin repetir).
versiones() {
  for f in "${DIR}/${PREFIJO}"*"${SUFIJO}" "${OLD}/${PREFIJO}"*"${SUFIJO}"; do
    [ -e "$f" ] || continue
    b="$(basename "$f")"
    v="${b#"${PREFIJO}"}"
    printf '%s\n' "${v%"${SUFIJO}"}"
  done | sort -u -V -r
}

i=0
versiones | while IFS= read -r v; do
  i=$((i + 1))
  nombre="${PREFIJO}${v}${SUFIJO}"
  if [ "${i}" -le "${N}" ]; then
    if [ ! -e "${DIR}/${nombre}" ]; then
      cp -p "${OLD}/${nombre}" "${DIR}/${nombre}.tmp"
      mv "${DIR}/${nombre}.tmp" "${DIR}/${nombre}"
      echo "Conservado: ${nombre}"
    fi
  elif [ -e "${DIR}/${nombre}" ]; then
    if [ ! -e "${OLD}/${nombre}" ]; then
      mv "${DIR}/${nombre}" "${OLD}/${nombre}"
    elif cmp -s "${DIR}/${nombre}" "${OLD}/${nombre}"; then
      rm "${DIR}/${nombre}"
    else
      echo "Aviso: ${nombre} es distinto en old-releases/; se deja como está" >&2
      continue
    fi
    echo "Archivado: ${nombre}"
  fi
done
