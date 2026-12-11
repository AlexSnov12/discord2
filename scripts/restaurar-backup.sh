#!/usr/bin/env bash
# Restaura una copia de seguridad automática de Discord 2 (las que hace el backend en
# BACKUP_HOST_DIR, por defecto /mnt/media/Discord2-backups; ver backend/src/backup.ts).
#
# Cada copia es una carpeta AAAA-MM-DD_HHMMSSZ/ (hora UTC) con:
#   discord2.db     la base SQLite (usuarios, avatares, mensajes, listas…), ya comprobada
#   files/          stickers/, .whiteboard/ y los archivos del chat, con sus rutas de FILES_HOST_DIR
#   manifest.json   qué entró y cuántas filas tenía
#
# Uso:
#   scripts/restaurar-backup.sh                       Lista las copias disponibles.
#   scripts/restaurar-backup.sh --comprobar [COPIA]   Comprueba una copia SIN tocar nada: abre la base
#                                                     en un contenedor desechable con la imagen del
#                                                     backend, exige integrity_check = ok y compara el
#                                                     número de filas con el manifiesto.
#   scripts/restaurar-backup.sh [--con-archivos] [--si] COPIA
#       Restaura la base: comprueba la copia, para el backend, aparta la base actual (con su -wal y
#       -shm) a /data/antes-de-restaurar/<fecha>/ dentro del volumen, pone la de la copia y vuelve a
#       arrancar el backend.
#       --con-archivos  además devuelve stickers, pizarrón y archivos del chat a FILES_HOST_DIR.
#                       Sobrescribe los que tengan el mismo nombre; no borra los que no estén en la copia.
#       --si            no pide confirmación.
#   COPIA es el nombre de la carpeta (2026-12-11_040000Z) o «ultima».
#
# Deshacer una restauración: los archivos apartados quedan en el volumen del backend; con el backend
# parado, se devuelven a /data igual que hace este script (ver docs/copias-de-seguridad.md).
# Arranque dual Fedora/Windows: el temporizador de sincronizar-estado.sh guardará la base restaurada
# en .estado/ como cualquier otro cambio.
#
# Variables (las de .env se leen solas): BACKUP_HOST_DIR, FILES_HOST_DIR; para pruebas:
#   D2_BACKEND_CONTAINER (discord2-backend), D2_IMAGEN (por defecto, la imagen de ese contenedor).
# Prueba: scripts/tests/restaurar-backup.test.sh.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

env_value() {
  # Valor de una variable en .env (sin evaluar nada del archivo).
  [ -f "${ROOT_DIR}/.env" ] || return 0
  sed -n "s/^[[:space:]]*$1=//p" "${ROOT_DIR}/.env" | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
}

BACKUP_HOST_DIR="${BACKUP_HOST_DIR:-$(env_value BACKUP_HOST_DIR)}"
BACKUP_HOST_DIR="${BACKUP_HOST_DIR:-/mnt/media/Discord2-backups}"
CONTAINER="${D2_BACKEND_CONTAINER:-discord2-backend}"

die() { echo "Error: $*" >&2; exit 1; }

COMPROBAR=0
ARCHIVOS=0
SI=0
COPIA=""
for arg in "$@"; do
  case "${arg}" in
    --comprobar) COMPROBAR=1 ;;
    --con-archivos) ARCHIVOS=1 ;;
    --si) SI=1 ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'; exit 0 ;;
    -*) die "opción desconocida: ${arg}" ;;
    *) [ -z "${COPIA}" ] || die "solo se puede indicar una copia"; COPIA="${arg}" ;;
  esac
done

[ -d "${BACKUP_HOST_DIR}" ] || die "no existe la carpeta de copias ${BACKUP_HOST_DIR} (BACKUP_HOST_DIR)"

copias() { find "${BACKUP_HOST_DIR}" -mindepth 1 -maxdepth 1 -type d -regextype posix-extended \
  -regex '.*/[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{6}Z' -printf '%f\n' | sort -r; }

if [ -z "${COPIA}" ] && [ "${COMPROBAR}" -eq 0 ]; then
  echo "Copias en ${BACKUP_HOST_DIR} (la más reciente primero):"
  n=0
  while read -r c; do
    [ -n "${c}" ] || continue
    n=$((n + 1))
    filas="$(sed -n 's/.*"\(users\|messages\)": \([0-9]*\).*/\1=\2/p' "${BACKUP_HOST_DIR}/${c}/manifest.json" 2>/dev/null | tr '\n' ' ')"
    printf '  %s  base %s  %s\n' "${c}" "$(du -h "${BACKUP_HOST_DIR}/${c}/discord2.db" 2>/dev/null | cut -f1)" "${filas}"
  done < <(copias)
  [ "${n}" -gt 0 ] || echo "  (ninguna)"
  echo "Espacio total: $(du -sh "${BACKUP_HOST_DIR}" | cut -f1)  ·  libre: $(df -h --output=avail "${BACKUP_HOST_DIR}" | tail -n 1 | tr -d ' ')"
  exit 0
fi

if [ -z "${COPIA}" ] || [ "${COPIA}" = "ultima" ]; then
  COPIA="$(copias | head -n 1)"
  [ -n "${COPIA}" ] || die "no hay copias en ${BACKUP_HOST_DIR}"
fi
[[ "${COPIA}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{6}Z$ ]] || die "nombre de copia no válido: ${COPIA}"
SNAP="${BACKUP_HOST_DIR}/${COPIA}"
[ -f "${SNAP}/discord2.db" ] || die "la copia ${COPIA} no existe o no tiene discord2.db"

IMAGEN="${D2_IMAGEN:-}"
if [ -z "${IMAGEN}" ]; then
  IMAGEN="$(docker inspect -f '{{.Config.Image}}' "${CONTAINER}" 2>/dev/null)" \
    || die "no encuentro el contenedor ${CONTAINER} para saber la imagen del backend (o define D2_IMAGEN)"
fi

# Comprobación: integrity_check + recuentos frente al manifiesto, en un contenedor sin red, con la
# copia montada en solo lectura (no se modifica).
comprobar() {
  docker run --rm --network none --user 1000:1000 -w /app --entrypoint node \
    -v "${SNAP}:/copia:ro,z" "${IMAGEN}" -e '
      const fs = require("fs");
      const Database = require("better-sqlite3");
      const db = new Database("/copia/discord2.db", { readonly: true, fileMustExist: true });
      const check = db.pragma("integrity_check", { simple: true });
      if (check !== "ok") { console.error("integrity_check: " + check); process.exit(1); }
      const n = (t) => db.prepare("SELECT COUNT(*) AS n FROM " + t).get().n;
      const counts = { users: n("users"), messages: n("messages"), chat_files: n("chat_files") };
      let manifest = null;
      try { manifest = JSON.parse(fs.readFileSync("/copia/manifest.json", "utf8")); } catch {}
      const expected = manifest && manifest.database && manifest.database.counts;
      if (expected) for (const k of Object.keys(counts)) {
        if (expected[k] !== undefined && expected[k] !== null && expected[k] !== counts[k]) {
          console.error(k + ": " + counts[k] + " filas, el manifiesto dice " + expected[k]); process.exit(1);
        }
      }
      if (manifest && manifest.files) {
        const missing = [];
        const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          if (e.isDirectory()) walk(d + "/" + e.name); else missing.push(1); } };
        if (fs.existsSync("/copia/files")) walk("/copia/files");
        if (missing.length < manifest.files.count) {
          console.error("faltan archivos: " + missing.length + " de " + manifest.files.count); process.exit(1);
        }
      }
      console.log("integrity_check=ok usuarios=" + counts.users + " mensajes=" + counts.messages +
        " archivos_chat=" + counts.chat_files);
    '
}

echo "Comprobando la copia ${COPIA}..."
comprobar || die "la copia ${COPIA} no pasa la comprobación; no se ha tocado nada"
if [ "${COMPROBAR}" -eq 1 ]; then
  echo "La copia ${COPIA} está bien y se puede restaurar."
  exit 0
fi

if [ "${ARCHIVOS}" -eq 1 ] && [ ! -d "${SNAP}/files" ]; then
  die "la copia ${COPIA} no tiene archivos (files/)"
fi

echo ""
echo "Se va a restaurar la copia ${COPIA}:"
echo "  - se para ${CONTAINER} (unos segundos sin servicio)"
echo "  - la base actual se aparta a /data/antes-de-restaurar/ dentro del volumen y se pone la de la copia"
echo "    (se pierde lo escrito después de la copia)"
[ "${ARCHIVOS}" -eq 1 ] && echo "  - los stickers, el pizarrón y los archivos del chat de la copia se vuelven a poner en FILES_HOST_DIR"
if [ "${SI}" -eq 0 ]; then
  read -r -p "¿Continuar? [s/N] " r
  [[ "${r}" =~ ^[sS]$ ]] || { echo "Cancelado."; exit 1; }
fi

MARCA="$(date -u +%Y%m%d-%H%M%SZ)"
echo "Parando ${CONTAINER}..."
docker stop "${CONTAINER}" >/dev/null

# --volumes-from usa los mismos montajes que el backend (/data y /media/Discord2), esté parado o no.
set +e
docker run --rm --network none --user 0:0 --entrypoint sh --volumes-from "${CONTAINER}" \
  -v "${SNAP}:/copia:ro,z" -e MARCA="${MARCA}" -e ARCHIVOS="${ARCHIVOS}" "${IMAGEN}" -c '
    set -eu
    aparte="/data/antes-de-restaurar/${MARCA}"
    mkdir -p "${aparte}"
    for f in discord2.db discord2.db-wal discord2.db-shm; do
      [ ! -e "/data/${f}" ] || mv "/data/${f}" "${aparte}/"
    done
    cp /copia/discord2.db /data/discord2.db.nueva
    chown 1000:1000 /data/discord2.db.nueva
    mv /data/discord2.db.nueva /data/discord2.db
    echo "Base restaurada; la anterior queda en ${aparte}"
    if [ "${ARCHIVOS}" = 1 ]; then
      cp -a /copia/files/. /media/Discord2/
      echo "Archivos restaurados en FILES_HOST_DIR"
    fi
  '
estado=$?
set -e

echo "Arrancando ${CONTAINER}..."
docker start "${CONTAINER}" >/dev/null
[ "${estado}" -eq 0 ] || die "la restauración falló (ver arriba); el backend se ha vuelto a arrancar con lo que hubiera en /data"

# Espera a que el backend responda (si la imagen tiene healthcheck).
for _ in $(seq 1 30); do
  salud="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}sin-healthcheck{{end}}' "${CONTAINER}")"
  case "${salud}" in
    healthy|sin-healthcheck) echo "Listo: copia ${COPIA} restaurada."; exit 0 ;;
  esac
  sleep 2
done
echo "Aviso: ${CONTAINER} no aparece sano tras 60 s; mira 'docker logs ${CONTAINER}'." >&2
exit 1
