#!/usr/bin/env bash
# Prueba de punta a punta de las copias automáticas con recursos DESECHABLES (prefijo d2test-<pid>):
#   1. hace una copia real con el código del backend (backend/src/backup.ts) desde una base de prueba,
#   2. crea un volumen y un contenedor "backend" falsos con OTRA base y otros archivos,
#   3. scripts/restaurar-backup.sh --comprobar (y que rechaza una copia corrupta),
#   4. restaura con --con-archivos y comprueba la base, lo apartado y los archivos.
# No toca el stack real (discord2-*), sus volúmenes ni /mnt/media.
#
# Uso: scripts/tests/restaurar-backup.test.sh   (necesita backend/node_modules: npm ci en backend/)
#   D2_TEST_IMAGEN     imagen con node + better-sqlite3 (por defecto ghcr.io/alexsnov12/discord2-backend:latest)
#   D2_TEST_CONSERVAR=1  no borrar nada al terminar
set -euo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
IMG="${D2_TEST_IMAGEN:-ghcr.io/alexsnov12/discord2-backend:latest}"
P="d2test-$$"
T="$(mktemp -d "${TMPDIR:-/tmp}/d2-restaurar-test.XXXXXX")"
VOL="${P}_backend_data"
CT="${P}-backend"

docker image inspect "${IMG}" >/dev/null 2>&1 || { echo "Falta la imagen ${IMG} (docker pull)." >&2; exit 2; }
[ -x "${RAIZ}/backend/node_modules/.bin/tsx" ] || { echo "Falta backend/node_modules (npm ci en backend/)." >&2; exit 2; }

FALLOS=0
ok() { printf '  \033[32mOK\033[0m   %s\n' "$1"; }
mal() { FALLOS=$((FALLOS + 1)); printf '  \033[31mFALLO\033[0m %s\n' "$1"; }
igual() { if [ "$2" = "$3" ]; then ok "$1"; else mal "$1 (esperado '$3', obtenido '$2')"; fi; }

limpiar() {
  if [ "${D2_TEST_CONSERVAR:-0}" = "1" ]; then echo "Conservado: ${T}, ${CT}, ${VOL}"; return; fi
  docker rm -f "${CT}" >/dev/null 2>&1 || true
  docker volume rm "${VOL}" >/dev/null 2>&1 || true
  rm -rf "${T}"
}
trap limpiar EXIT

mkdir -p "${T}/origen/files/stickers/p" "${T}/origen/files/general" "${T}/backups" "${T}/files"
echo "sticker" > "${T}/origen/files/stickers/p/a.webp"
echo "doc" > "${T}/origen/files/general/1-doc.txt"

echo "== Copia con backend/src/backup.ts =="
cat > "${T}/hacer-copia.mts" <<EOF
import { createDatabase } from '${RAIZ}/backend/src/db.ts';
import { runBackup } from '${RAIZ}/backend/src/backup.ts';
const db = createDatabase('${T}/origen/discord2.db');
const now = Date.now();
db.prepare("INSERT INTO users (username, password_hash, created_at) VALUES ('ana', 'h', ?), ('beto', 'h', ?)").run(now, now);
const ch = (db.prepare("SELECT id FROM channels WHERE type = 'text' LIMIT 1").get() as { id: number }).id;
for (let i = 0; i < 25; i++) db.prepare('INSERT INTO messages (channel_id, user_id, content, created_at) VALUES (?, 1, ?, ?)').run(ch, 'm' + i, now);
db.prepare("INSERT INTO chat_files (id, original_name, stored_path, folder, size, mime_type, user_id, created_at) VALUES ('1', 'doc.txt', 'general/1-doc.txt', 'general', 4, 'text/plain', 1, ?)").run(now);
const r = await runBackup(db, { dir: '${T}/backups', filesDir: '${T}/origen/files', keepDaily: 7, keepWeekly: 4, chatFilesMaxBytes: 1 << 20, minFreeBytes: 0 });
db.close();
console.log(r.name);
EOF
COPIA="$(cd "${RAIZ}/backend" && node_modules/.bin/tsx "${T}/hacer-copia.mts")"
[ -f "${T}/backups/${COPIA}/discord2.db" ] && ok "copia ${COPIA} creada" || mal "no se creó la copia"

echo "== Backend falso con otra base =="
docker volume create "${VOL}" >/dev/null
docker run --rm --network none --user 1000:1000 -w /app --entrypoint node -v "${VOL}:/data" "${IMG}" -e '
  const db = new (require("better-sqlite3"))("/data/discord2.db");
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT); INSERT INTO users (username) VALUES ('"'"'actual'"'"');");
' >/dev/null
echo "otro" > "${T}/files/actual.txt"
docker create --name "${CT}" --no-healthcheck --network none --entrypoint sleep \
  -v "${VOL}:/data" -v "${T}/files:/media/Discord2:z" "${IMG}" infinity >/dev/null
docker start "${CT}" >/dev/null

export BACKUP_HOST_DIR="${T}/backups" D2_BACKEND_CONTAINER="${CT}" D2_IMAGEN="${IMG}"
R="${RAIZ}/scripts/restaurar-backup.sh"

echo "== Listar y comprobar =="
lista="$("${R}")"; grep -q "${COPIA}" <<<"${lista}" && ok "lista la copia" || mal "no lista la copia"
salida="$("${R}" --comprobar ultima 2>&1)" && ok "--comprobar acepta la copia" || mal "--comprobar falló: ${salida}"
echo "${salida}" | grep -q "usuarios=2 mensajes=25 archivos_chat=1" && ok "recuentos correctos" || mal "recuentos: ${salida}"

ROTA="2000-01-01_000000Z"
mkdir -p "${T}/backups/${ROTA}"
head -c 8192 /dev/urandom > "${T}/backups/${ROTA}/discord2.db"
if "${R}" --comprobar "${ROTA}" >/dev/null 2>&1; then mal "aceptó una copia corrupta"; else ok "rechaza una copia corrupta"; fi
if "${R}" --si "${ROTA}" >/dev/null 2>&1; then mal "restauró una copia corrupta"; else ok "no restaura una copia corrupta"; fi
igual "el backend sigue con su base tras el rechazo" \
  "$(docker exec "${CT}" node -e 'console.log(new (require("/app/node_modules/better-sqlite3"))("/data/discord2.db",{readonly:true}).prepare("SELECT username FROM users").get().username)')" "actual"
rm -rf "${T}/backups/${ROTA:?}"

echo "== Restaurar con archivos =="
"${R}" --con-archivos --si "${COPIA}" >/dev/null 2>"${T}/err" && ok "restauración terminada" || mal "restauración falló: $(cat "${T}/err")"
igual "el backend vuelve a estar en marcha" "$(docker inspect -f '{{.State.Running}}' "${CT}")" "true"
igual "usuarios de la copia en /data" \
  "$(docker exec "${CT}" node -e 'const d=new (require("/app/node_modules/better-sqlite3"))("/data/discord2.db",{readonly:true});console.log(d.prepare("SELECT group_concat(username) AS u FROM (SELECT username FROM users ORDER BY id)").get().u, d.pragma("integrity_check",{simple:true}))')" \
  "ana,beto ok"
igual "base anterior apartada (con su -wal/-shm)" "$(docker exec "${CT}" sh -c 'ls /data/antes-de-restaurar/*/ | tr "\n" " "')" \
  "discord2.db discord2.db-shm discord2.db-wal "
igual "sin -wal/-shm viejos junto a la base" "$(docker exec "${CT}" sh -c 'ls /data | grep -c "db-" || true')" "0"
igual "sticker restaurado" "$(cat "${T}/files/stickers/p/a.webp" 2>/dev/null)" "sticker"
igual "archivo del chat restaurado" "$(cat "${T}/files/general/1-doc.txt" 2>/dev/null)" "doc"
igual "no borra archivos que no están en la copia" "$(cat "${T}/files/actual.txt")" "otro"

echo ""
if [ "${FALLOS}" -eq 0 ]; then echo "Todo bien."; else echo "${FALLOS} fallo(s)."; exit 1; fi
