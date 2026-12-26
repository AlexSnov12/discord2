#!/bin/sh
# Pruebas de scripts/conservar-blockmaps.sh (blockmaps de Windows para las actualizaciones por diferencias).
#
# Uso: sh scripts/tests/conservar-blockmaps.test.sh   (también con busybox sh)
set -u

RAIZ="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="${RAIZ}/scripts/conservar-blockmaps.sh"
T="$(mktemp -d "${TMPDIR:-/tmp}/d2-blockmaps.XXXXXX")"
trap 'rm -rf "${T}"' EXIT INT TERM

FALLOS=0
PASOS=0
ok() { PASOS=$((PASOS + 1)); printf '  OK    %s\n' "$1"; }
mal() { FALLOS=$((FALLOS + 1)); printf '  FALLO %s\n' "$1"; }
existe() { if [ -e "$2" ]; then ok "$1"; else mal "$1 (falta $2)"; fi; }
no_existe() { if [ ! -e "$2" ]; then ok "$1"; else mal "$1 (sobra $2)"; fi; }
titulo() { printf '\n== %s ==\n' "$1"; }
bm() { printf '%s' "${2:-$1}" > "$1"; }

D="${T}/rel"
mkdir -p "${D}/old-releases"
# Estado real del Servidor antes del cambio: solo el blockmap actual junto al instalador.
for v in 2.8.1 2.10.0 2.11.0 2.12.0 2.13.0 2.13.1; do bm "${D}/old-releases/Discord2 Setup ${v}.exe.blockmap" "$v"; done
bm "${D}/Discord2 Setup 2.14.0.exe.blockmap" 2.14.0
bm "${D}/Discord2 Setup 2.14.0.exe" exe

titulo "Recupera los recientes desde old-releases (N=4)"
sh "${SCRIPT}" "${D}" 4 >/dev/null
for v in 2.14.0 2.13.1 2.13.0 2.12.0; do existe "${v} junto al instalador" "${D}/Discord2 Setup ${v}.exe.blockmap"; done
no_existe "2.11.0 no se copia" "${D}/Discord2 Setup 2.11.0.exe.blockmap"
existe "2.13.1 sigue en old-releases" "${D}/old-releases/Discord2 Setup 2.13.1.exe.blockmap"
existe "el instalador no se toca" "${D}/Discord2 Setup 2.14.0.exe"
[ "$(cat "${D}/Discord2 Setup 2.13.1.exe.blockmap")" = "2.13.1" ] && ok "contenido copiado" || mal "contenido copiado"
[ "$(ls "${D}" | grep -c '\.tmp$')" = "0" ] && ok "sin temporales" || mal "quedan temporales"

titulo "Orden por versión, no alfabético"
# 2.10.0 > 2.9.x: con orden alfabético se quedaría 2.8.1 en vez de 2.10.0.
bm "${D}/old-releases/Discord2 Setup 2.9.5.exe.blockmap" 2.9.5
sh "${SCRIPT}" "${D}" 6 >/dev/null
existe "2.10.0 entra entre los 6" "${D}/Discord2 Setup 2.10.0.exe.blockmap"
no_existe "2.9.5 no entra" "${D}/Discord2 Setup 2.9.5.exe.blockmap"

titulo "Versión nueva: el más viejo vuelve a old-releases"
bm "${D}/Discord2 Setup 2.15.0.exe.blockmap" 2.15.0
sh "${SCRIPT}" "${D}" 6 >/dev/null
no_existe "2.10.0 sale de la carpeta" "${D}/Discord2 Setup 2.10.0.exe.blockmap"
existe "2.10.0 sigue en old-releases" "${D}/old-releases/Discord2 Setup 2.10.0.exe.blockmap"
existe "2.15.0 se queda" "${D}/Discord2 Setup 2.15.0.exe.blockmap"
no_existe "2.15.0 no se copia a old-releases" "${D}/old-releases/Discord2 Setup 2.15.0.exe.blockmap"

titulo "Nunca borra la única copia"
bm "${D}/Discord2 Setup 2.0.0.exe.blockmap" 2.0.0
sh "${SCRIPT}" "${D}" 6 >/dev/null
existe "2.0.0 se mueve a old-releases" "${D}/old-releases/Discord2 Setup 2.0.0.exe.blockmap"
no_existe "2.0.0 sale de la carpeta" "${D}/Discord2 Setup 2.0.0.exe.blockmap"
bm "${D}/Discord2 Setup 2.0.0.exe.blockmap" distinto
sh "${SCRIPT}" "${D}" 6 >/dev/null 2>&1
existe "si difiere, no se toca" "${D}/Discord2 Setup 2.0.0.exe.blockmap"
[ "$(cat "${D}/old-releases/Discord2 Setup 2.0.0.exe.blockmap")" = "2.0.0" ] && ok "old-releases intacto" || mal "old-releases intacto"
rm "${D}/Discord2 Setup 2.0.0.exe.blockmap"

titulo "Idempotente y argumentos"
ANTES="$(ls -R "${D}" | md5sum)"
sh "${SCRIPT}" "${D}" 6 >/dev/null
[ "$(ls -R "${D}" | md5sum)" = "${ANTES}" ] && ok "repetir no cambia nada" || mal "repetir no cambia nada"
sh "${SCRIPT}" "${D}" x >/dev/null 2>&1 && mal "N no numérico rechazado" || ok "N no numérico rechazado"
sh "${SCRIPT}" "${T}/no-existe" >/dev/null 2>&1 && mal "carpeta inexistente rechazada" || ok "carpeta inexistente rechazada"
RELEASES_DIR="${D}" WINDOWS_BLOCKMAPS_CONSERVAR=2 sh "${SCRIPT}" >/dev/null
existe "variables de entorno: 2.15.0" "${D}/Discord2 Setup 2.15.0.exe.blockmap"
no_existe "variables de entorno: solo 2" "${D}/Discord2 Setup 2.13.1.exe.blockmap"

printf '\n%s pasos, %s fallos\n' "${PASOS}" "${FALLOS}"
[ "${FALLOS}" -eq 0 ]
