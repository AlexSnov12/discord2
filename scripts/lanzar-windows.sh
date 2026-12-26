#!/usr/bin/env bash
# Compila y publica la versión de Windows de principio a fin con el CI manual:
#   1. Comprueba que main está subido a GitHub y que su versión no está ya publicada.
#   2. Lanza el workflow «build-native-client» sobre main y espera a que acabe.
#   3. Descarga el artefacto en una carpeta temporal.
#   4. Lo firma y publica con scripts/publicar-windows.sh.
#   5. Mueve los instaladores anteriores a $RELEASES_DIR/old-releases (sus blockmaps recientes se quedan, para
#      las actualizaciones por diferencias: scripts/conservar-blockmaps.sh) y verifica firmas.
# Cuesta minutos de Actions (Windows cuenta x2): lánzalo solo cuando se acuerde.
#
#   scripts/lanzar-windows.sh [--run ID]   (--run reutiliza una ejecución ya terminada)
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"
RELEASES_DIR="${RELEASES_DIR:-/mnt/media/Discord2}"
WORKFLOW="build-native-client.yml"
ARTEFACTO="discord2-desktop-windows-x86_64"
RUN_ID=""

while [ $# -gt 0 ]; do
  case "$1" in
    --run) RUN_ID="$2"; shift 2 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "Opción desconocida: $1" >&2; exit 2 ;;
  esac
done

paso() { printf '\n==> %s\n' "$*"; }
falla() { echo "ERROR: $*" >&2; exit 1; }

VERSION="$(node -p "require('./desktop/package.json').version")"

if [ -z "${RUN_ID}" ]; then
  paso "Comprobando main (versión ${VERSION})"
  git fetch -q origin main
  [ "$(git rev-parse main)" = "$(git rev-parse origin/main)" ] \
    || falla "main local y origin/main difieren: sube primero con scripts/lanzar-version.sh --solo-push"
  if [ -e "${RELEASES_DIR}/Discord2 Setup ${VERSION}.exe" ]; then
    falla "Discord2 Setup ${VERSION}.exe ya está publicado"
  fi

  paso "Lanzando ${WORKFLOW} sobre main"
  antes="$(date -u -d '-60 sec' +%Y-%m-%dT%H:%M:%SZ)"
  gh workflow run "${WORKFLOW}" --ref main
  for _ in $(seq 1 30); do
    RUN_ID="$(gh run list --workflow "${WORKFLOW}" --branch main --limit 5 \
      --json databaseId,createdAt --jq "map(select(.createdAt >= \"${antes}\")) | .[0].databaseId // empty")"
    [ -n "${RUN_ID}" ] && break
    sleep 5
  done
  [ -n "${RUN_ID}" ] || falla "no aparece la ejecución del workflow"
  echo "Ejecución ${RUN_ID}"
fi

paso "Esperando a la ejecución ${RUN_ID} (tarda ~20-30 min)"
gh run watch "${RUN_ID}" --exit-status --interval 60 >/dev/null \
  || { gh run view "${RUN_ID}" --log-failed | tail -40; falla "el build de Windows falló"; }

paso "Descargando artefacto"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/discord2-win-XXXXXX")"
trap 'rm -rf "${TMP}"' EXIT
gh run download "${RUN_ID}" -n "${ARTEFACTO}" -D "${TMP}"
DIST="$(find "${TMP}" -type d -path '*desktop/dist' | head -1)"
[ -n "${DIST}" ] || falla "el artefacto no trae desktop/dist"
ls "${DIST}"

paso "Firmando y publicando"
scripts/publicar-windows.sh "${DIST}"
NUEVA="$(sed -n 's/^version: //p' "${RELEASES_DIR}/latest.yml")"
[ -n "${NUEVA}" ] || falla "latest.yml sin versión tras publicar"
[ "${NUEVA}" = "${VERSION}" ] || echo "Aviso: se publicó ${NUEVA}, pero desktop/package.json local dice ${VERSION}"

paso "Moviendo instaladores anteriores a old-releases"
mkdir -p "${RELEASES_DIR}/old-releases"
for f in "${RELEASES_DIR}"/Discord2\ Setup\ *.exe; do
  [ -e "$f" ] || continue
  case "$(basename "$f")" in "Discord2 Setup ${NUEVA}.exe") continue ;; esac
  mv -v "$f" "${RELEASES_DIR}/old-releases/"
done
# Los blockmaps de las últimas versiones se quedan junto al instalador nuevo: con ellos las apps instaladas
# descargan solo los bloques que cambiaron (docs/actualizaciones-firmadas.md).
scripts/conservar-blockmaps.sh "${RELEASES_DIR}"

paso "Verificando firmas"
node scripts/firmar-actualizacion.js --verificar "${RELEASES_DIR}"
gh run view "${RUN_ID}" --log 2>/dev/null | grep -m1 -i "identity signing certificate" || true

paso "Listo: Windows ${NUEVA}"
echo "Descarga: https://concord.jsnov.com/download/Discord2%20Setup%20${NUEVA}.exe"
