#!/usr/bin/env bash
# Compila, firma y publica el APK de Android (mobile/) para que las apps instaladas se actualicen solas.
#
#   scripts/publicar-android.sh [--sin-publicar]
#
# 1. Versión: la del proyecto (desktop/package.json). versionCode = mayor·10000 + menor·100 + parche
#    (2.11.0 → 21100); la app lo deduce igual de la versión firmada, así que no hay que tocarlo a mano.
# 2. Compila el APK de publicación (gradle assembleRelease) firmado con el keystore de Android del proyecto.
#    Nunca en el repo: variables DISCORD2_ANDROID_KEYSTORE, DISCORD2_ANDROID_KEYSTORE_PASSWORD,
#    DISCORD2_ANDROID_KEY_ALIAS (por defecto discord2) y DISCORD2_ANDROID_KEY_PASSWORD, que pueden ir en
#    ~/.config/discord2/android-firma.env (permisos 600). Debe ser SIEMPRE el mismo keystore: Android no deja
#    actualizar una app con otro certificado (habría que desinstalarla). Guarda una copia fuera del equipo.
# 3. Escribe releases/android/Discord2-<versión>.apk y latest-android.yml (version, path, sha512, size) y firma
#    el feed con la clave Ed25519 de las actualizaciones (scripts/firmar-actualizacion.js, la misma que escritorio).
# 4. Salvo con --sin-publicar, copia a $RELEASES_DIR (por defecto /mnt/media/Discord2, servido en /download):
#      a) Discord2-<versión>.apk   (el que descarga la app al actualizarse)
#      b) discord2.apk             (copia estable para el enlace de descarga: siempre la última)
#      c) latest-android.yml       (el último: ninguna app ve la versión antes de que su APK esté completo)
#    Cada archivo se escribe con nombre temporal y se renombra. Los APK anteriores pasan a old-releases/.
#
# Necesita JDK 21 (JAVA_HOME) y el SDK de Android (ANDROID_HOME; por defecto ~/Android/Sdk).
# Ver docs/android.md.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RELEASES_DIR="${RELEASES_DIR:-/mnt/media/Discord2}"
OUT="${ROOT_DIR}/releases/android"
PUBLICAR=1

while [ $# -gt 0 ]; do
  case "$1" in
    --sin-publicar) PUBLICAR=0; shift ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "Opción desconocida: $1" >&2; exit 2 ;;
  esac
done

ENV_FILE="${HOME}/.config/discord2/android-firma.env"
if [ -f "${ENV_FILE}" ]; then
  [ -n "$(find "${ENV_FILE}" -perm /077)" ] && echo "aviso: ${ENV_FILE} es legible por otros; chmod 600" >&2
  set -a; . "${ENV_FILE}"; set +a
fi
: "${DISCORD2_ANDROID_KEYSTORE:?falta DISCORD2_ANDROID_KEYSTORE (keystore de publicación, ver cabecera)}"
: "${DISCORD2_ANDROID_KEYSTORE_PASSWORD:?falta DISCORD2_ANDROID_KEYSTORE_PASSWORD}"
test -f "${DISCORD2_ANDROID_KEYSTORE}" || { echo "No existe ${DISCORD2_ANDROID_KEYSTORE}" >&2; exit 1; }
export ANDROID_HOME="${ANDROID_HOME:-${HOME}/Android/Sdk}"

VERSION="$(node -p "require('${ROOT_DIR}/desktop/package.json').version")"
[[ "${VERSION}" =~ ^([0-9]{1,3})\.([0-9]{1,2})\.([0-9]{1,2})$ ]] || { echo "Versión no válida para Android: ${VERSION}" >&2; exit 1; }
CODE=$(( BASH_REMATCH[1] * 10000 + BASH_REMATCH[2] * 100 + BASH_REMATCH[3] ))
NAME="Discord2-${VERSION}.apk"

# La clave Ed25519 tiene que estar antes de compilar nada.
node "${ROOT_DIR}/scripts/firmar-actualizacion.js" --comprobar-clave

echo "== Compilando ${NAME} (versionCode ${CODE})"
( cd "${ROOT_DIR}/mobile" && npx cap sync android )
( cd "${ROOT_DIR}/mobile/android" && ./gradlew --quiet assembleRelease -Pd2VersionName="${VERSION}" -Pd2VersionCode="${CODE}" )
APK="${ROOT_DIR}/mobile/android/app/build/outputs/apk/release/app-release.apk"
test -f "${APK}" || { echo "No se generó ${APK} (¿falta la firma?)" >&2; exit 1; }

BUILD_TOOLS="$(ls -d "${ANDROID_HOME}"/build-tools/* | sort -V | tail -n1)"
"${BUILD_TOOLS}/apksigner" verify "${APK}" >/dev/null || { echo "El APK no está firmado correctamente" >&2; exit 1; }
# Se guarda la salida antes de buscar: con pipefail, `grep -q` cierra la tubería y aapt2 falla por SIGPIPE.
BADGING="$("${BUILD_TOOLS}/aapt2" dump badging "${APK}")"
grep -q "versionCode='${CODE}' versionName='${VERSION}'" <<<"${BADGING}" \
  || { echo "El APK no tiene versionCode ${CODE} / versionName ${VERSION}" >&2; exit 1; }

mkdir -p "${OUT}"
cp -f "${APK}" "${OUT}/${NAME}"
FEED="${OUT}/latest-android.yml"
SHA="$(openssl dgst -sha512 -binary "${OUT}/${NAME}" | base64 -w0)"
SIZE="$(stat -c %s "${OUT}/${NAME}")"
cat > "${FEED}" <<YML
version: ${VERSION}
versionCode: ${CODE}
path: ${NAME}
sha512: ${SHA}
size: ${SIZE}
releaseDate: '$(date -u +%Y-%m-%dT%H:%M:%S.000Z)'
YML
node "${ROOT_DIR}/scripts/firmar-actualizacion.js" "${FEED}"
node "${ROOT_DIR}/scripts/firmar-actualizacion.js" --verificar "${FEED}"

if [ "${PUBLICAR}" -eq 0 ]; then
  echo "Listo en ${OUT}: ${NAME} y latest-android.yml firmado (sin publicar)."
  exit 0
fi

mkdir -p "${RELEASES_DIR}/old-releases"
put() {
  local from="$1" to="$2"
  local tmp="${RELEASES_DIR}/.${to}.tmp.$$"
  install -m 644 "${from}" "${tmp}"
  mv -f "${tmp}" "${RELEASES_DIR}/${to}"
}
put "${OUT}/${NAME}" "${NAME}"
put "${OUT}/${NAME}" "discord2.apk"
put "${FEED}" "latest-android.yml"
for f in "${RELEASES_DIR}"/Discord2-*.apk; do
  [ -e "$f" ] || continue
  [ "$(basename "$f")" = "${NAME}" ] && continue
  mv -v "$f" "${RELEASES_DIR}/old-releases/"
done
echo "Publicado en ${RELEASES_DIR}: ${NAME} (${VERSION}), discord2.apk y latest-android.yml firmado."
