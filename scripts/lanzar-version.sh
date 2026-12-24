#!/usr/bin/env bash
# Lanza una versión nueva de Discord 2 de principio a fin, desde main:
#   1. Integra en main las ramas indicadas con --rama (merge --no-ff).
#   2. Sube la versión de desktop/package.json y la commitea: "chore(desktop): versión X".
#   3. Ejecuta scripts/publicar.sh: tests, imágenes Docker, stack local y AppImage firmado en
#      $RELEASES_DIR. Con --ghcr usa `scripts/publicar.sh --push --up`, que además sube las imágenes a GHCR.
#   4. Mueve los Discord2-*.AppImage anteriores a $RELEASES_DIR/old-releases.
#   5. Verifica las firmas de latest.yml y latest-linux.yml.
#   6. Crea el tag anotado vX y, con --push, sube main y el tag a GitHub.
# Con --sin-appimage publica solo el servidor (scripts/rearmar.sh: imágenes Docker y stack) y no toca
# el AppImage aunque haya cambiado desktop/ o native-client/ (p. ej. solo una URL por defecto).
# Antes de subir la versión pasa siempre las pruebas Java de mobile/ (necesita un JDK).
# Con --sin-publicar solo hace 1, 2 y 6 (tras pasar los tests de frontend y backend): no
# rearma el servidor ni compila el AppImage; se publica todo junto más tarde con scripts/publicar.sh.
# No lanza el CI de Windows (es manual: gh workflow run, solo cuando se acuerde).
# Tampoco compila el APK de Android: tras lanzar, scripts/publicar-android.sh (misma versión, feed
# latest-android.yml firmado con la misma clave; ver docs/android.md).
#
# Uso:
#   scripts/lanzar-version.sh [--rama RAMA]... [--version X.Y.Z] [--push] [--ghcr]
#                             [--sin-publicar | --sin-appimage] [--mensaje "resumen del tag"]
# Sin --version se sube el parche (2.6.5 -> 2.6.6).
# COMMIT_TRAILER="Co-Authored-By: ..." añade esa línea a los commits que crea el script.
#
# Para subir a GitHub versiones ya publicadas (sin tag), usa --solo-push: crea los tags
# vX que falten en los commits "chore(desktop): versión X" y sube main con todos ellos.
set -euo pipefail

ROOT_DIR="${DISCORD2_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
# Bash lee el script mientras lo ejecuta: si el archivo cambia a mitad (otra rama lo edita, un
# merge lo toca), la ejecución se rompe. Se ejecuta siempre desde una copia temporal.
if [ -z "${DISCORD2_LANZAR_COPIA:-}" ]; then
  copia="$(mktemp "${TMPDIR:-/tmp}/lanzar-version-XXXXXX.sh")"
  cp "${BASH_SOURCE[0]}" "${copia}"
  DISCORD2_ROOT="${ROOT_DIR}" DISCORD2_LANZAR_COPIA="${copia}" exec bash "${copia}" "$@"
fi
trap 'rm -f "${DISCORD2_LANZAR_COPIA}"' EXIT
cd "${ROOT_DIR}"

RELEASES_DIR="${RELEASES_DIR:-/mnt/media/Discord2}"
RAMAS=()
VERSION=""
PUSH=0
GHCR=0
SOLO_PUSH=0
SIN_PUBLICAR=0
SIN_APPIMAGE=0
MENSAJE=""

while [ $# -gt 0 ]; do
  case "$1" in
    --rama) RAMAS+=("$2"); shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    --mensaje) MENSAJE="$2"; shift 2 ;;
    --push) PUSH=1; shift ;;
    --ghcr) GHCR=1; shift ;;
    --solo-push) SOLO_PUSH=1; shift ;;
    --sin-publicar) SIN_PUBLICAR=1; shift ;;
    --sin-appimage) SIN_APPIMAGE=1; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "Opción desconocida: $1" >&2; exit 2 ;;
  esac
done

[ "${SIN_PUBLICAR}" -eq 1 ] && [ "${SIN_APPIMAGE}" -eq 1 ] && { echo "--sin-publicar y --sin-appimage no se combinan" >&2; exit 2; }

paso() { printf '\n==> %s\n' "$*"; }
falla() { echo "ERROR: $*" >&2; exit 1; }

mensaje_commit() {
  if [ -n "${COMMIT_TRAILER:-}" ]; then
    printf '%s\n\n%s\n' "$1" "${COMMIT_TRAILER}"
  else
    printf '%s\n' "$1"
  fi
}

[ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] || falla "hay que estar en main"
if ! git diff --quiet HEAD || [ -n "$(git ls-files --others --exclude-standard)" ]; then
  falla "hay cambios sin commitear; limpia el árbol antes de lanzar"
fi

etiquetar_pendientes() {
  # Crea vX en cada commit "chore(desktop): versión X" posterior al último tag v* de main
  # que aún no tenga tag (no toca versiones antiguas que nunca se etiquetaron).
  local sha ver desde rango
  desde=$(git describe --tags --abbrev=0 --match 'v*' main 2>/dev/null || true)
  rango="${desde:+${desde}..}main"
  while read -r sha ver; do
    if ! git rev-parse -q --verify "refs/tags/v${ver}" >/dev/null; then
      git tag -a "v${ver}" -m "Discord 2 v${ver}" "${sha}"
      echo "Tag creado: v${ver} (${sha})"
    fi
  done < <(git log --format='%h %s' "${rango}" | sed -n 's/^\([0-9a-f]*\) chore(desktop): versión \([0-9.]*\)$/\1 \2/p' | head -n 20)
}

subir() {
  local tags
  tags=$(git log --format=%h -n 30 main | xargs -I{} git tag --points-at {} | grep '^v' || true)
  paso "Subiendo main y tags a GitHub"
  # shellcheck disable=SC2086
  git push origin main ${tags}
}

if [ "${SOLO_PUSH}" -eq 1 ]; then
  paso "Etiquetando versiones sin tag"
  etiquetar_pendientes
  subir
  exit 0
fi

ANTES="$(git rev-parse HEAD)"
for rama in "${RAMAS[@]}"; do
  paso "Integrando ${rama}"
  git merge --no-ff -q "${rama}" -m "$(mensaje_commit "Merge branch '${rama}'")" \
    || { git merge --abort 2>/dev/null; git reset -q --hard "${ANTES}"; falla "conflicto al integrar ${rama}; main vuelve a como estaba"; }
done

if [ "${SIN_PUBLICAR}" -eq 1 ]; then
  paso "Pruebas (sin publicar)"
  if ! { npm --prefix frontend test && npm --prefix backend test && npm --prefix desktop test \
         && npm --prefix frontend run build >/dev/null && npm --prefix backend run build >/dev/null; }; then
    git reset -q --hard "${ANTES}"
    falla "fallan las pruebas: main vuelve a como estaba (${ANTES:0:7})"
  fi
fi

# Las pruebas Java del cascarón Android (lógica pura: actualizador, firma, avisos) van siempre, también al
# publicar: el APK sale después con esta misma versión (scripts/publicar-android.sh).
paso "Pruebas de la app Android"
if ! npm --prefix mobile test >/dev/null; then
  git reset -q --hard "${ANTES}"
  falla "fallan las pruebas de mobile/ (npm --prefix mobile test; necesita un JDK): main vuelve a como estaba (${ANTES:0:7})"
fi

paso "Subiendo versión"
if [ -n "${VERSION}" ]; then
  (cd desktop && npm version "${VERSION}" --no-git-tag-version >/dev/null)
else
  (cd desktop && npm version patch --no-git-tag-version >/dev/null)
fi
VERSION="$(node -p "require('./desktop/package.json').version")"
git commit -q -am "$(mensaje_commit "chore(desktop): versión ${VERSION}")"
echo "Versión ${VERSION}"

if [ "${SIN_PUBLICAR}" -eq 1 ]; then
  paso "Etiquetando v${VERSION}"
  git tag -a "v${VERSION}" -m "${MENSAJE:-Discord 2 v${VERSION}}"
  echo "Sin publicar: servidor y AppImage siguen en la versión anterior (usa scripts/publicar.sh)."
  paso "Listo: v${VERSION}"
  exit 0
fi

if [ "${SIN_APPIMAGE}" -eq 1 ]; then
  paso "Publicando solo el servidor (scripts/rearmar.sh, sin AppImage)"
  if [ "${GHCR}" -eq 1 ]; then scripts/rearmar.sh --push --up; else scripts/rearmar.sh; fi
  paso "Etiquetando v${VERSION}"
  git tag -a "v${VERSION}" -m "${MENSAJE:-Discord 2 v${VERSION}}"
  echo "AppImage sin cambios: las apps de escritorio siguen en la versión publicada antes."
  if [ "${PUSH}" -eq 1 ]; then etiquetar_pendientes; subir; fi
  paso "Listo: v${VERSION} (solo servidor)"
  exit 0
fi

paso "Publicando (scripts/publicar.sh)"
if [ "${GHCR}" -eq 1 ]; then
  scripts/publicar.sh --push --up
else
  scripts/publicar.sh
fi

paso "Moviendo AppImages anteriores a old-releases"
mkdir -p "${RELEASES_DIR}/old-releases"
for f in "${RELEASES_DIR}"/Discord2-*.AppImage; do
  [ -e "$f" ] || continue
  [ "$(basename "$f")" = "Discord2-${VERSION}.AppImage" ] && continue
  mv -v "$f" "${RELEASES_DIR}/old-releases/"
done

paso "Verificando firmas"
node scripts/firmar-actualizacion.js --verificar "${RELEASES_DIR}"
grep -q "^version: ${VERSION}$" "${RELEASES_DIR}/latest-linux.yml" \
  || echo "Aviso: latest-linux.yml no es ${VERSION} (¿no cambió el motor nativo ni el escritorio?)"

paso "Etiquetando v${VERSION}"
git tag -a "v${VERSION}" -m "${MENSAJE:-Discord 2 v${VERSION}}"

if [ "${PUSH}" -eq 1 ]; then
  etiquetar_pendientes
  subir
else
  echo "Sin --push: main y v${VERSION} quedan solo en local (súbelos con --solo-push)."
fi

paso "Listo: v${VERSION}"
