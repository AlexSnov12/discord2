#!/usr/bin/env bash
# Pruebas de scripts/sincronizar-estado.sh con recursos DESECHABLES: dos "sistemas" simulados (A y B)
# con sus propios volúmenes Docker (prefijo d2test-<pid>), carpeta de copias común y .sincro propios
# en un directorio temporal, contenedor de backend inexistente (todo en frío) y un 'docker compose'
# falso que solo apunta la llamada. No toca el stack real (discord2), sus volúmenes, /mnt/media ni
# el disco compartido.
#
# Uso: scripts/tests/sincronizar-estado.test.sh
#   D2_TEST_IMAGEN   imagen con node + better-sqlite3 (por defecto ghcr.io/alexsnov12/discord2-backend:latest)
#   D2_TEST_DIR      directorio de trabajo (por defecto uno nuevo con mktemp -d)
#   D2_TEST_REF_VIEJA commit con la versión anterior del script, para la prueba de compatibilidad
#                    (por defecto 64cccbe)
#   D2_TEST_CONSERVAR=1  no borrar directorio ni volúmenes al terminar (para depurar)
set -euo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
NUEVO="${RAIZ}/scripts/sincronizar-estado.sh"
IMG="${D2_TEST_IMAGEN:-ghcr.io/alexsnov12/discord2-backend:latest}"
P="d2test-$$"
T="${D2_TEST_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/d2-sincro-test.XXXXXX")}"
REF_VIEJA="${D2_TEST_REF_VIEJA:-64cccbe}"

case "${P}" in discord2*) echo "Nombre de proyecto de prueba inseguro: ${P}" >&2; exit 2 ;; esac
docker image inspect "${IMG}" >/dev/null 2>&1 || { echo "Falta la imagen ${IMG} (docker pull)." >&2; exit 2; }

FALLOS=0
PASOS=0
ok() { PASOS=$((PASOS + 1)); printf '  \033[32mOK\033[0m   %s\n' "$1"; }
mal() { FALLOS=$((FALLOS + 1)); printf '  \033[31mFALLO\033[0m %s\n' "$1"; }
igual() { if [ "$2" = "$3" ]; then ok "$1"; else mal "$1 (esperado '$3', obtenido '$2')"; fi; }
titulo() { printf '\n== %s ==\n' "$1"; }

vb() { echo "${P}_$1_backend_data"; }
vcd() { echo "${P}_$1_caddy_data"; }
vcc() { echo "${P}_$1_caddy_config"; }

limpiar() {
  docker rm -f "${P}-A-caddy" >/dev/null 2>&1 || true
  if [ "${D2_TEST_CONSERVAR:-0}" = "1" ]; then echo "Conservado: ${T} y volúmenes ${P}_*"; return; fi
  local v
  for v in $(docker volume ls -q --filter "name=^${P}_"); do docker volume rm -f "${v}" >/dev/null || true; done
  rm -rf "${T}"
}
trap limpiar EXIT

mkdir -p "${T}/compartido" "${T}/A" "${T}/B" "${T}/js"
printf '#!/bin/sh\nlog=$1; shift; echo "$*" >> "$log"\n' > "${T}/compose-falso"
chmod +x "${T}/compose-falso"

# Ejecuta el script ($SCRIPT, por defecto la versión nueva) como el sistema $1.
sis() {
  local s="$1"; shift
  env -u D2_SINCRO_LOCK_HELD \
    D2_ESTADO_DIR="${T}/compartido/.estado" D2_SINCRO_LOCAL="${T}/${s}/sincro" D2_PROYECTO="${P}" \
    COMPOSE_PROJECT_NAME="${P}" FILES_HOST_DIR="${T}/compartido" \
    D2_VOL_BACKEND="$(vb "${s}")" D2_VOL_CADDY_DATA="$(vcd "${s}")" D2_VOL_CADDY_CONFIG="$(vcc "${s}")" \
    D2_BACKEND_CONTAINER="${P}-${s}-backend" D2_SINCRO_IMAGEN="${IMG}" \
    D2_SINCRO_LOG="${T}/${s}/sincronizar.log" D2_COMPOSE="${T}/compose-falso ${T}/${s}/compose.log" \
    bash "${SCRIPT:-${NUEVO}}" "$@" >>"${T}/${s}/salida.log" 2>&1
}

dr() { docker run --rm -i --network none --user 0 --entrypoint sh "$@"; }
mnt() { echo "-v $(vb "$1"):/data -v $(vcd "$1"):/cd -v $(vcc "$1"):/cc -v ${T}/js:/js:ro"; }

cat > "${T}/js/escribir.js" <<'EOF'
const D = require('better-sqlite3');
const d = new D('/data/discord2.db');
d.pragma('journal_mode = WAL');
d.exec('CREATE TABLE IF NOT EXISTS m (id INTEGER PRIMARY KEY, t TEXT)');
// Tabla de ruido (como la del backend): existe desde el principio, así que añadirle filas no cambia el esquema.
d.exec('CREATE TABLE IF NOT EXISTS channel_reads (user_id INTEGER, t INTEGER)');
d.prepare('INSERT INTO m (t) VALUES (?)').run(process.env.TEXTO);
d.close();
EOF
cat > "${T}/js/ruido.js" <<'EOF'
const D = require('better-sqlite3');
const d = new D('/data/discord2.db');
d.prepare('INSERT INTO channel_reads VALUES (1, ?)').run(Date.now());
d.close();
EOF
cat > "${T}/js/leer.js" <<'EOF'
const fs = require('fs');
const D = require('better-sqlite3');
if (!fs.existsSync('/data/discord2.db')) { console.log('-'); process.exit(0); }
const d = new D('/data/discord2.db', { readonly: true });
console.log(d.prepare('SELECT group_concat(t, \',\') AS g FROM m').get().g);
EOF

# Añade una fila a la base y escribe uploads/u.txt; opcionalmente el certificado de Caddy.
poblar() {
  local s="$1" texto="$2" cert="${3:-}"
  # shellcheck disable=SC2046
  dr -w /app -e "TEXTO=${texto}" -e "CERT=${cert}" $(mnt "${s}") "${IMG}" -c '
    set -e; node - < /js/escribir.js
    mkdir -p /data/uploads /cd/certificates /cc/caddy
    echo "$TEXTO" > /data/uploads/u.txt
    [ -z "$CERT" ] || echo "$CERT" > /cd/certificates/site.crt
    echo cfg > /cc/caddy/autosave.json
    chown -R 1000:1000 /data'
}
# Solo ruido: una marca de leído (lo que deja el backend al apagar sin haberse guardado).
ruido() {
  # shellcheck disable=SC2046
  dr -w /app $(mnt "$1") "${IMG}" -c 'set -e; node - < /js/ruido.js; chown -R 1000:1000 /data'
}
cert() {
  # shellcheck disable=SC2046
  dr -e "CERT=$2" $(mnt "$1") "${IMG}" -c 'mkdir -p /cd/certificates; echo "$CERT" > /cd/certificates/site.crt'
}
# Resumen del estado de un sistema: filas|uploads|cert|restos de carpetas de trabajo.
leer() {
  # shellcheck disable=SC2046
  dr -w /app $(mnt "$1") "${IMG}" -c '
    db=$(node - < /js/leer.js); up=$(cat /data/uploads/u.txt 2>/dev/null || echo -)
    cd_=$(cat /cd/certificates/site.crt 2>/dev/null || echo -)
    restos=$(ls -A /data /cd /cc | grep -c "^\.d2-sincro" || true)
    echo "${db}|${up}|${cd_}|restos=${restos}"'
}
firma() { sed -n 's/^firma=//p' "$1" 2>/dev/null | head -n 1; }
llamadas_compose() { wc -l < "${T}/$1/compose.log" 2>/dev/null || echo 0; }
ACTUAL="${T}/compartido/.estado/actual"

# ---------------------------------------------------------------------------------------------
titulo "Compatibilidad: copia escrita por la versión anterior del script (${REF_VIEJA})"
mkdir -p "${T}/viejo/scripts"
git -C "${RAIZ}" show "${REF_VIEJA}:scripts/sincronizar-estado.sh" > "${T}/viejo/scripts/sincronizar-estado.sh"
git -C "${RAIZ}" show "${REF_VIEJA}:scripts/sincro-sqlite.js" > "${T}/viejo/scripts/sincro-sqlite.js"
poblar A "a1" "cert-v1"
SCRIPT="${T}/viejo/scripts/sincronizar-estado.sh" sis A guardar
[ -f "${ACTUAL}/meta.txt" ] && ok "la versión anterior escribe la copia" || mal "no hay copia del script viejo"

titulo "Caso normal: B (vacío) arranca y restaura todo"
rc=0; sis B levantar || rc=$?
igual "levantar termina bien" "${rc}" 0
igual "B tiene los datos de A" "$(leer B)" "a1|a1|cert-v1|restos=0"
igual "marca de B = copia del disco" "$(firma "${T}/B/sincro/sincronizado.txt")" "$(firma "${ACTUAL}/meta.txt")"
igual "se llamó a docker compose up" "$(llamadas_compose B)" 1
rc=0; sis B guardar || rc=$?
igual "guardar sin cambios termina bien" "${rc}" 0
grep -q "Sin cambios" "${T}/B/sincronizar.log" && ok "guardar: sin cambios respecto al disco" || mal "guardar debería ver la copia al día"
sed -i '/^db_hash_util=/d' "${T}/B/sincro/sincronizado.txt"
sis B guardar
grep -q '^db_hash_util=' "${T}/B/sincro/sincronizado.txt" && ok "guardar sin cambios completa la marca con db_hash_util" || mal "la marca sigue sin db_hash_util"

titulo "Solo cambia Caddy en B: A lo detecta (antes lo daba por sincronizado)"
cert B "cert-v2"
sis B guardar
firma_antes="$(firma "${T}/A/sincro/sincronizado.txt")"
docker run -d --name "${P}-A-caddy" --network none --entrypoint sleep -v "$(vcd A):/data" "${IMG}" infinity >/dev/null
rc=0; sis A restaurar || rc=$?
[ "${rc}" -ne 0 ] && ok "restaurar sin --detener con el stack corriendo falla" || mal "restaurar debió fallar (stack corriendo)"
igual "no se marca como sincronizada" "$(firma "${T}/A/sincro/sincronizado.txt")" "${firma_antes}"
igual "Caddy de A sin tocar" "$(leer A)" "a1|a1|cert-v1|restos=0"
rc=0; sis A levantar || rc=$?
igual "levantar (para, restaura Caddy, rearranca)" "${rc}" 0
igual "A tiene el certificado nuevo y la misma base" "$(leer A)" "a1|a1|cert-v2|restos=0"
igual "marca de A = copia del disco" "$(firma "${T}/A/sincro/sincronizado.txt")" "$(firma "${ACTUAL}/meta.txt")"
igual "el contenedor parado vuelve a correr" "$(docker inspect -f '{{.State.Running}}' "${P}-A-caddy")" "true"
grep -q "Restaurando de la copia del disco .*: caddy_data\.\.\." "${T}/A/sincronizar.log" \
  && ok "solo se restauró caddy_data" || mal "el log no muestra la restauración solo de caddy_data"
docker rm -f "${P}-A-caddy" >/dev/null

titulo "Copias dañadas: no se borra nada, no se marca y no se arranca"
poblar A "a2" "cert-v3"
sis A guardar
cp -a "${ACTUAL}" "${T}/copia-buena"
firma_b="$(firma "${T}/B/sincro/sincronizado.txt")"
estado_b="$(leer B)"
probar_danada() {
  local desc="$1" motivo="$2" antes rc=0
  antes="$(llamadas_compose B)"
  sis B levantar || rc=$?
  [ "${rc}" -ne 0 ] && ok "${desc}: levantar falla" || mal "${desc}: levantar debió fallar"
  igual "${desc}: datos de B intactos" "$(leer B)" "${estado_b}"
  igual "${desc}: marca de B sin cambiar" "$(firma "${T}/B/sincro/sincronizado.txt")" "${firma_b}"
  igual "${desc}: no se llamó a docker compose up" "$(llamadas_compose B)" "${antes}"
  grep -q "restauración abortada" "${T}/B/sincronizar.log" && ok "${desc}: queda registrado en el log" \
    || mal "${desc}: falta el error en el log"
  grep -qE "${motivo}" "${T}/B/sincronizar.log" && ok "${desc}: motivo correcto en el log" \
    || mal "${desc}: el log no explica el motivo (${motivo})"
  rm -rf "${ACTUAL}"; cp -a "${T}/copia-buena" "${ACTUAL}"
  : > "${T}/B/sincronizar.log"
}
truncate -s 700 "${ACTUAL}/caddy_data.tar"
probar_danada "caddy_data.tar truncado" "caddy_data(\.tar está dañado|\.tar dañado| de la copia no coincide con su manifiesto)"
python3 -I - "${ACTUAL}/uploads.tar" <<'EOF'
import sys
p = sys.argv[1]; b = open(p, 'rb').read()
assert b.count(b'a2\n') == 1
open(p, 'wb').write(b.replace(b'a2\n', b'XX\n'))
EOF
tar -tf "${ACTUAL}/uploads.tar" >/dev/null && ok "uploads.tar alterado sigue siendo un tar legible" || mal "el tar alterado no se lee"
probar_danada "contenido de uploads.tar alterado" "uploads de la copia no coincide con su manifiesto"
python3 -I - "${ACTUAL}/discord2.db" <<'EOF'
import sys
p = sys.argv[1]; b = bytearray(open(p, 'rb').read())
assert len(b) >= 8192
for i in range(4096, 4196): b[i] ^= 0x5A  # cabecera de la página 2 (tabla m)
open(p, 'wb').write(bytes(b))
EOF
probar_danada "discord2.db corrupta" "la base de la copia (no pasa integrity_check|no coincide)"
sed -i 's/^caddy_config_hash=.*/caddy_config_hash=0000/' "${ACTUAL}/meta.txt"
probar_danada "manifiesto con la firma descuadrada" "no cuadra con sus hashes"

titulo "Restauración interrumpida a medias: se vuelve al estado anterior y se reintenta"
# Simula un corte en mitad de la sustitución en caddy_data de B: lo viejo ya apartado en
# .d2-sincro-previo y un archivo nuevo a medio colocar.
# shellcheck disable=SC2046
dr $(mnt B) "${IMG}" -c 'set -e; cd /cd; mkdir .d2-sincro-previo; mv certificates .d2-sincro-previo/
  echo certificates > .d2-sincro-previo/.d2-entrantes; : > .d2-sincro-previo/.d2-fase2
  mkdir certificates; echo a-medias > certificates/site.crt'
rc=0; sis B levantar || rc=$?
igual "levantar tras el corte termina bien" "${rc}" 0
grep -q "restauración interrumpida" "${T}/B/sincronizar.log" && ok "detecta los restos del corte" || mal "no avisó de los restos"
igual "B queda con la copia buena" "$(leer B)" "a1,a2|a2|cert-v3|restos=0"
igual "marca de B = copia del disco" "$(firma "${T}/B/sincro/sincronizado.txt")" "$(firma "${ACTUAL}/meta.txt")"
grep -q '^db_hash_util=' "${ACTUAL}/meta.txt" && ok "la copia nueva lleva db_hash_util" || mal "falta db_hash_util en meta.txt"

# A sigue con la marca de su último guardado (a2), igual que la copia: los dos al día.
sis A restaurar
titulo "Aquí solo hay ruido sin guardar y el otro trae cambios reales: se restaura sin conflicto"
ruido A                     # A se apaga sin guardar tras dejar una marca de leído
poblar B "b1"; sis B guardar
rc=0; sis A levantar || rc=$?
igual "levantar termina bien" "${rc}" 0
igual "A tiene lo de B" "$(leer A)" "a1,a2,b1|b1|cert-v3|restos=0"
[ ! -f "${T}/A/sincro/CONFLICTO" ] && ok "sin conflicto" || mal "no debió registrar conflicto"
grep -q "aquí solo cambió ruido" "${T}/A/sincronizar.log" && ok "el log explica que era ruido" || mal "falta el aviso de ruido en el log"
igual "marca de A = copia del disco" "$(firma "${T}/A/sincro/sincronizado.txt")" "$(firma "${ACTUAL}/meta.txt")"

titulo "La copia del disco solo trae ruido y aquí hay cambios reales: se mantiene lo local"
ruido B; sis B guardar       # B solo deja ruido en la copia común
poblar A "a3"               # A tenía cambios reales sin guardar
antes="$(llamadas_compose A)"
rc=0; sis A levantar || rc=$?
igual "levantar termina bien" "${rc}" 0
igual "A conserva sus cambios" "$(leer A)" "a1,a2,b1,a3|a3|cert-v3|restos=0"
[ ! -f "${T}/A/sincro/CONFLICTO" ] && ok "sin conflicto" || mal "no debió registrar conflicto"
grep -q "se mantiene el estado local" "${T}/A/sincronizar.log" && ok "el log explica que se mantiene lo local" || mal "falta el aviso de mantener en el log"
igual "se levantó el stack" "$(llamadas_compose A)" "$((antes + 1))"
rc=0; sis A guardar || rc=$?
igual "guardar después sobrescribe la copia de solo ruido" "${rc}" 0
grep -q "solo trae ruido" "${T}/A/sincronizar.log" && ok "guardar explica que pisa solo ruido" || mal "falta el aviso de guardar en el log"
igual "marca de A = copia nueva" "$(firma "${T}/A/sincro/sincronizado.txt")" "$(firma "${ACTUAL}/meta.txt")"
sis B levantar
igual "B recibe los cambios de A" "$(leer B)" "a1,a2,b1,a3|a3|cert-v3|restos=0"

titulo "Cambios reales en los dos lados: sigue siendo conflicto"
poblar A "a4"               # sin guardar
poblar B "b2"; sis B guardar
rc=0; sis A levantar || rc=$?
igual "levantar termina bien (con los datos locales)" "${rc}" 0
[ -f "${T}/A/sincro/CONFLICTO" ] && ok "registra el conflicto" || mal "debió registrar conflicto"
igual "A conserva sus datos" "$(leer A)" "a1,a2,b1,a3,a4|a4|cert-v3|restos=0"
rc=0; sis A guardar || rc=$?
igual "guardar no pisa la copia (código 3)" "${rc}" 3

printf '\n%d comprobaciones, %d fallos.\n' "$((PASOS + FALLOS))" "${FALLOS}"
[ "${FALLOS}" -eq 0 ]
