#!/usr/bin/env bash
# Sincroniza el estado de Discord 2 entre los dos sistemas del PC (Fedora y Windows/WSL2), que
# nunca corren a la vez, a través de una copia común en el disco NTFS compartido:
#   <FILES_HOST_DIR>/.estado/   (Linux: /mnt/media/Discord2/.estado, WSL: /mnt/<letra>/Discord2/.estado)
#
# Qué se sincroniza: la base SQLite (copia consistente, nunca los .db/-wal/-shm en crudo), la
# carpeta uploads/ del volumen del backend y los volúmenes de Caddy (certificados). Los archivos
# del chat y los stickers ya viven en FILES_HOST_DIR y no pasan por aquí.
#
# Uso:
#   sincronizar-estado.sh guardar [--si-corre] [--forzar]
#       Copia el estado local al disco (en caliente si el backend corre, en frío si no). Si nada
#       cambió no escribe. --si-corre: solo si el backend está corriendo (para el timer de 5 min).
#       Si la copia del disco cambió desde la última sincronización (la escribió el otro sistema)
#       no la sobrescribe: guarda las dos en .estado/conflictos/ y avisa. --forzar: el local gana.
#       Excepción: si la copia del disco solo trae RUIDO respecto a la última sincronización
#       (sesiones, marcas de leído; ver db_hash_util en sincro-sqlite.js) se sustituye sin conflicto,
#       y si el ruido está aquí y la copia trae cambios reales, no se guarda (toca restaurar).
#   sincronizar-estado.sh restaurar [--detener] [--forzar]
#       Si la copia del disco es más nueva que la última sincronizada, compara cada componente
#       (base, uploads, caddy_data, caddy_config) con el manifiesto de la copia (meta.txt) y vuelca
#       a los volúmenes los que difieren. Exige el backend y Caddy parados; con --detener los para y
#       los vuelve a arrancar. Si la base local también cambió desde la última sincronización es un
#       CONFLICTO: no se sobrescribe nada, se guardan las dos y se avisa. --forzar: el disco gana
#       (la local queda en .sincro/previas/). Si aquí solo cambió ruido se restaura igualmente; si
#       la copia del disco solo trae ruido y aquí hay cambios reales, se mantiene lo local.
#       Cada componente se extrae primero a una carpeta temporal dentro de su volumen y se valida
#       (tar legible, hash igual al del manifiesto, integrity_check de la base); solo entonces se
#       sustituye por renombrado, guardando lo anterior hasta comprobar el resultado. Si algo falla se
#       revierte, no se toca la marca de sincronización, no se arranca nada y sale con código 1.
#   sincronizar-estado.sh levantar [args de docker compose up]
#       restaurar --detener y después 'docker compose up -d [args]', todo bajo el mismo cerrojo.
#       Si la restauración falla NO levanta el stack (sale con error; ver logs/sincronizar.log).
#       Es lo que usan scripts/iniciar.sh y scripts/actualizar.sh en lugar de 'docker compose up'.
#   sincronizar-estado.sh estado
#       Muestra la copia del disco, la última sincronización local y si hay conflicto.
#
# Variables (para pruebas con volúmenes desechables; los valores por defecto son los del stack real):
#   D2_ESTADO_DIR, D2_SINCRO_LOCAL, D2_PROYECTO, D2_VOL_BACKEND, D2_VOL_CADDY_DATA,
#   D2_VOL_CADDY_CONFIG, D2_BACKEND_CONTAINER, D2_SINCRO_IMAGEN, D2_SINCRO_COPIAS (por defecto 12),
#   D2_SINCRO_LOG (por defecto logs/sincronizar.log), D2_COMPOSE (por defecto 'docker compose').
#   Pruebas: scripts/tests/sincronizar-estado.test.sh.
set -euo pipefail

export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TOOL="${ROOT_DIR}/scripts/sincro-sqlite.js"

# --- Configuración ---
env_file_value() {
  # Lee una variable de .env (sin interpretar el archivo).
  [ -f "${ROOT_DIR}/.env" ] || return 0
  sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "${ROOT_DIR}/.env" | tail -n 1 \
    | sed -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
}

FILES_HOST_DIR="${FILES_HOST_DIR:-$(env_file_value FILES_HOST_DIR)}"
FILES_HOST_DIR="${FILES_HOST_DIR:-/mnt/media/Discord2}"
ESTADO_DIR="${D2_ESTADO_DIR:-${FILES_HOST_DIR%/}/.estado}"
SINCRO_LOCAL="${D2_SINCRO_LOCAL:-${ROOT_DIR}/.sincro}"
PROYECTO="${D2_PROYECTO:-${COMPOSE_PROJECT_NAME:-$(env_file_value COMPOSE_PROJECT_NAME)}}"
PROYECTO="${PROYECTO:-discord2}"
VOL_BACKEND="${D2_VOL_BACKEND:-${PROYECTO}_backend_data}"
VOL_CADDY_DATA="${D2_VOL_CADDY_DATA:-${PROYECTO}_caddy_data}"
VOL_CADDY_CONFIG="${D2_VOL_CADDY_CONFIG:-${PROYECTO}_caddy_config}"
BACKEND_CONTAINER="${D2_BACKEND_CONTAINER:-discord2-backend}"
COPIAS="${D2_SINCRO_COPIAS:-12}"
MARCA="${SINCRO_LOCAL}/sincronizado.txt"
CONFLICTO_LOCAL="${SINCRO_LOCAL}/CONFLICTO"
LOG_FILE="${D2_SINCRO_LOG:-${ROOT_DIR}/logs/sincronizar.log}"
COMPONENTES=(db uploads caddy_data caddy_config)

HOST_NAME="$(hostname 2>/dev/null || cat /etc/hostname 2>/dev/null || echo desconocido)"
if grep -qi microsoft /proc/version 2>/dev/null; then SISTEMA="windows-wsl"; else SISTEMA="linux"; fi

mkdir -p "${SINCRO_LOCAL}" "$(dirname "${LOG_FILE}")"

CMD="${1:-}"
[ $# -gt 0 ] && shift

log() {
  local line
  line="$(date -Iseconds) [${CMD:-?}] $*"
  printf '%s\n' "${line}" >&2
  printf '%s\n' "${line}" >> "${LOG_FILE}" 2>/dev/null || true
}
die() { log "ERROR: $*"; exit 1; }
# (El código 3 es "conflicto, no se sobrescribe": ya se avisó, no es un error inesperado.)
trap 'rc=$?; [ "${rc}" -eq 3 ] || log "ERROR: falló la orden de la línea ${LINENO} (código ${rc})"' ERR

if [ -f "${LOG_FILE}" ] && [ "$(stat -c '%s' "${LOG_FILE}" 2>/dev/null || echo 0)" -gt 1048576 ]; then
  mv -f "${LOG_FILE}" "${LOG_FILE}.1"
fi

# --- Utilidades ---
kv() { [ -f "$1" ] && sed -n "s/^$2=//p" "$1" | head -n 1 || true; }
utc_stamp() { date -u +%Y%m%dT%H%M%SZ; }
vol_exists() { docker volume inspect "$1" >/dev/null 2>&1; }
backend_running() { [ "$(docker inspect -f '{{.State.Running}}' "${BACKEND_CONTAINER}" 2>/dev/null || true)" = "true" ]; }

imagen() {
  if [ -n "${D2_SINCRO_IMAGEN:-}" ]; then echo "${D2_SINCRO_IMAGEN}"; return; fi
  local img
  img="$(docker inspect -f '{{.Config.Image}}' "${BACKEND_CONTAINER}" 2>/dev/null || true)"
  if [ -z "${img}" ]; then
    local tag="${DISCORD2_TAG:-$(env_file_value DISCORD2_TAG)}"
    img="ghcr.io/alexsnov12/discord2-backend:${tag:-latest}"
  fi
  echo "${img}"
}

ensure_volume() {
  # Si el volumen no existe lo crea con las etiquetas de compose para que 'docker compose up' lo adopte.
  local vol="$1" short="$2"
  vol_exists "${vol}" && return 0
  log "Creando volumen ${vol}."
  docker volume create --label "com.docker.compose.project=${PROYECTO}" \
    --label "com.docker.compose.volume=${short}" "${vol}" >/dev/null
}

disco_disponible() {
  # El disco NTFS debe estar montado: exigimos que exista la carpeta padre de .estado (no la creamos,
  # para no escribir en el punto de montaje vacío si el disco no está).
  local parent
  parent="$(dirname "${ESTADO_DIR}")"
  if [ ! -d "${parent}" ]; then
    log "AVISO: ${parent} no existe (¿disco NTFS sin montar?). Se omite la sincronización."
    return 1
  fi
  mkdir -p "${ESTADO_DIR}/anteriores" "${ESTADO_DIR}/conflictos"
}

copia_disco() {
  # Ruta de la copia vigente del disco ('actual', o la más nueva de 'anteriores' si un corte dejó
  # el cambio a medias). Vacío si no hay ninguna.
  if [ -f "${ESTADO_DIR}/actual/meta.txt" ]; then echo "${ESTADO_DIR}/actual"; return; fi
  local d
  while IFS= read -r d; do
    if [ -f "${d}meta.txt" ]; then echo "${d%/}"; return; fi
  done < <(ls -1d "${ESTADO_DIR}"/anteriores/*/ 2>/dev/null | sort -r)
}

cerrojo() {
  # Un único cerrojo para guardar/restaurar/levantar (y para scripts/actualizar.sh).
  [ "${D2_SINCRO_LOCK_HELD:-0}" = "1" ] && return 0
  exec 8>"${SINCRO_LOCAL}/lock"
  if [ "${1:-}" = "--no-esperar" ]; then
    flock -n 8 || { log "Otra sincronización en curso; se omite."; exit 0; }
  else
    flock -w 900 8 || die "No se pudo obtener el cerrojo de sincronización en 15 min."
  fi
  export D2_SINCRO_LOCK_HELD=1
  # Con el cerrojo en la mano, cualquier tmp-* que quede es nuestro (o de un corte anterior).
  rm -rf "${SINCRO_LOCAL}"/tmp-* 2>/dev/null || true
  trap 'rm -rf "${SINCRO_LOCAL}"/tmp-* 2>/dev/null || true' EXIT
}

# Script (sh, dentro del contenedor) que hace la copia consistente de la base y la emite como tar.
SH_BACKUP='set -e; T=$(mktemp -d); node - backup /data/discord2.db "$T/discord2.db" > "$T/db.txt"; tar -C "$T" -cf - .; rm -rf "$T"'
# Hash del contenido de una carpeta (rutas + sha256 de los archivos, independiente de fechas). Omite
# las carpetas de trabajo de la restauración (.d2-sincro-*), que solo existen mientras se restaura;
# sin ellas el resultado es idéntico al de las copias ya existentes.
SH_MAN='N=.d2-sincro-nuevo; P=.d2-sincro-previo
man() { ( [ -d "$1" ] && cd "$1" && find . \( -path "./$N" -o -path "./$P" \) -prune -o -type f -print0 | xargs -0 -r sha256sum | LC_ALL=C sort ) | sha256sum | cut -c1-64; }
'
# Script (sh, dentro del contenedor) que empaqueta uploads/ y los volúmenes de Caddy, con el hash
# de cada uno.
SH_VOLS='set -e; T=$(mktemp -d)
if [ -d /b/uploads ]; then tar -C /b -cf "$T/uploads.tar" uploads; else tar -cf "$T/uploads.tar" -T /dev/null; fi
echo "uploads_hash=$(man /b/uploads)" > "$T/vols.txt"
for n in caddy_data caddy_config; do
  if [ -d "/$n" ]; then tar -C "/$n" --exclude="./$N" --exclude="./$P" -cf "$T/$n.tar" .; else tar -cf "$T/$n.tar" -T /dev/null; fi
  echo "${n}_hash=$(man "/$n")" >> "$T/vols.txt"
done
tar -C "$T" -cf - .; rm -rf "$T"'
# Solo los hashes de uploads/ y de los volúmenes de Caddy (sin empaquetar).
SH_HASHES='echo "uploads_hash=$(man /b/uploads)"
for n in caddy_data caddy_config; do echo "${n}_hash=$(man "/$n")"; done'

montajes_ro() {
  MOUNTS=()
  vol_exists "${VOL_BACKEND}" && MOUNTS+=(-v "${VOL_BACKEND}:/b:ro")
  vol_exists "${VOL_CADDY_DATA}" && MOUNTS+=(-v "${VOL_CADDY_DATA}:/caddy_data:ro")
  vol_exists "${VOL_CADDY_CONFIG}" && MOUNTS+=(-v "${VOL_CADDY_CONFIG}:/caddy_config:ro")
  return 0
}

instantanea_local() {
  # Vuelca el estado local a la carpeta $1 (discord2.db, *.tar, meta.txt). En caliente si el
  # backend corre (API de backup de SQLite vía docker exec), en frío si no.
  local dir="$1" origen img
  mkdir -p "${dir}"
  img="$(imagen)"
  if backend_running; then
    origen="caliente"
    docker exec -i -w /app "${BACKEND_CONTAINER}" sh -c "${SH_BACKUP}" < "${TOOL}" | tar -C "${dir}" -xf -
  else
    origen="frio"
    if vol_exists "${VOL_BACKEND}"; then
      docker run --rm -i --network none -w /app --entrypoint sh -v "${VOL_BACKEND}:/data" "${img}" \
        -c "${SH_BACKUP}" < "${TOOL}" | tar -C "${dir}" -xf -
    else
      echo "hash=ninguna" > "${dir}/db.txt"
    fi
  fi

  montajes_ro
  docker run --rm --network none --user 0 --entrypoint sh "${MOUNTS[@]}" "${img}" -c "${SH_MAN}${SH_VOLS}" \
    | tar -C "${dir}" -xf -

  local db_hash db_util up_hash cd_hash cc_hash integridad firma
  db_hash="$(kv "${dir}/db.txt" hash)"
  db_util="$(kv "${dir}/db.txt" hash_util)"
  [ "${db_hash}" = "ninguna" ] && db_util="ninguna"
  integridad="$(kv "${dir}/db.txt" integridad)"
  up_hash="$(kv "${dir}/vols.txt" uploads_hash)"
  cd_hash="$(kv "${dir}/vols.txt" caddy_data_hash)"
  cc_hash="$(kv "${dir}/vols.txt" caddy_config_hash)"
  [ -n "${db_hash}" ] && [ -n "${up_hash}" ] || die "La instantánea local salió incompleta (${dir})."
  firma="$(printf '%s|%s|%s|%s' "${db_hash}" "${up_hash}" "${cd_hash}" "${cc_hash}" | sha256sum | cut -c1-64)"
  {
    echo "version=1"
    echo "fecha_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "epoch=$(date -u +%s)"
    echo "host=${HOST_NAME}"
    echo "sistema=${SISTEMA}"
    echo "origen=${origen}"
    echo "db_hash=${db_hash}"
    # Hash sin las tablas de ruido (ver sincro-sqlite.js). No entra en la firma: las copias de
    # versiones anteriores no lo traen y siguen siendo válidas.
    [ -n "${db_util}" ] && echo "db_hash_util=${db_util}"
    echo "integridad=${integridad:-n/a}"
    echo "uploads_hash=${up_hash}"
    echo "caddy_data_hash=${cd_hash}"
    echo "caddy_config_hash=${cc_hash}"
    echo "firma=${firma}"
  } > "${dir}/meta.txt"
  rm -f "${dir}/db.txt" "${dir}/vols.txt"
}

hash_db_local() {
  # Hashes de contenido de la base local (en caliente o en frío), sin copiarla. Imprime
  # 'db_hash=...' y 'db_hash_util=...'.
  local img out
  if backend_running; then
    out="$(docker exec -i -w /app "${BACKEND_CONTAINER}" node - hash /data/discord2.db < "${TOOL}")"
  elif vol_exists "${VOL_BACKEND}"; then
    img="$(imagen)"
    out="$(docker run --rm -i --network none -w /app --entrypoint node -v "${VOL_BACKEND}:/data" "${img}" \
      - hash /data/discord2.db < "${TOOL}")"
  else
    out="hash=ninguna"
  fi
  printf '%s\n' "${out}" | sed -n -e 's/^hash=/db_hash=/p' -e 's/^hash_util=/db_hash_util=/p'
  printf '%s\n' "${out}" | grep -q '^hash=ninguna$' && echo "db_hash_util=ninguna"
  return 0
}

clave_de() {
  # Clave de meta.txt con el hash de cada componente.
  case "$1" in
    db) echo db_hash ;;
    uploads) echo uploads_hash ;;
    caddy_data) echo caddy_data_hash ;;
    caddy_config) echo caddy_config_hash ;;
  esac
}

hashes_locales() {
  # Escribe en $1 el hash de cada componente del estado local (db_hash=, uploads_hash=, ...), sin
  # copiar nada. Mismo cálculo que el de instantanea_local, así se puede comparar con meta.txt.
  local out="$1" db img vols
  db="$(hash_db_local)" || true
  printf '%s\n' "${db}" | grep -q '^db_hash=.' || die "No se pudo calcular el hash de la base local."
  img="$(imagen)"
  montajes_ro
  vols="$(docker run --rm --network none --user 0 --entrypoint sh "${MOUNTS[@]}" "${img}" \
    -c "${SH_MAN}${SH_HASHES}")" || die "No se pudieron calcular los hashes de los volúmenes locales."
  printf '%s\n%s\n' "${db}" "${vols}" > "${out}"
  local c
  for c in "${COMPONENTES[@]}"; do
    [ -n "$(kv "${out}" "$(clave_de "${c}")")" ] || die "Hash local incompleto (${c})."
  done
}

diferencias() {
  # Componentes cuyo hash difiere entre dos archivos clave=valor ($1 local, $2 meta.txt del disco).
  local c k out=()
  for c in "${COMPONENTES[@]}"; do
    k="$(clave_de "${c}")"
    [ "$(kv "$1" "${k}")" = "$(kv "$2" "${k}")" ] || out+=("${c}")
  done
  echo "${out[*]}"
}

validar_copia() {
  # Comprueba, sin tocar nada local, que la copia $1 está completa y es coherente con su manifiesto
  # (meta.txt): todos los hashes presentes, firma correcta y los archivos de los componentes $2...
  # presentes y legibles. Imprime el motivo y devuelve 1 si no.
  local src="$1"; shift
  local m="${src}/meta.txt" c k firma
  for c in "${COMPONENTES[@]}"; do
    k="$(clave_de "${c}")"
    [ -n "$(kv "${m}" "${k}")" ] || { echo "falta ${k} en ${m}"; return 1; }
  done
  firma="$(printf '%s|%s|%s|%s' "$(kv "${m}" db_hash)" "$(kv "${m}" uploads_hash)" \
    "$(kv "${m}" caddy_data_hash)" "$(kv "${m}" caddy_config_hash)" | sha256sum | cut -c1-64)"
  [ "${firma}" = "$(kv "${m}" firma)" ] || { echo "la firma de ${m} no cuadra con sus hashes"; return 1; }
  for c in "$@"; do
    case "${c}" in
      db)
        [ "$(kv "${m}" db_hash)" = "ninguna" ] && continue
        [ -s "${src}/discord2.db" ] || { echo "falta ${src}/discord2.db"; return 1; }
        ;;
      *)
        [ -f "${src}/${c}.tar" ] || { echo "falta ${src}/${c}.tar"; return 1; }
        tar -tf "${src}/${c}.tar" >/dev/null 2>&1 || { echo "${src}/${c}.tar está dañado (no se puede leer)"; return 1; }
        ;;
    esac
  done
}

copiar_a() {
  # Copia una instantánea (carpeta) a otra carpeta, escribiendo meta.txt el último.
  local src="$1" dst="$2" f
  mkdir -p "${dst}"
  for f in "${src}"/*; do
    [ "$(basename "${f}")" = "meta.txt" ] && continue
    cp "${f}" "${dst}/"
  done
  cp "${src}/meta.txt" "${dst}/meta.txt"
  sync
}

rotar() {
  # Conserva las $2 carpetas más nuevas de $1 (los nombres empiezan por la fecha UTC).
  local base="$1" keep="$2"
  ls -1d "${base}"/*/ 2>/dev/null | sort | head -n "-${keep}" | while IFS= read -r d; do
    rm -rf "${d}"
  done || true
}

describir() { echo "$(kv "$1" fecha_utc) por $(kv "$1" host) ($(kv "$1" sistema))"; }

solo_ruido() {
  # ¿Los estados $1 y $2 (archivos clave=valor: meta.txt, la marca o hashes locales) se diferencian
  # como mucho en RUIDO (sesiones de entrada, marcas de leído, subidas a medias; ver
  # sincro-sqlite.js)? Exige el mismo db_hash_util y los mismos uploads; Caddy no cuenta (sus
  # certificados se renuevan solos). Si a alguno le falta db_hash_util (copia de una versión
  # anterior del script) no se puede saber y se trata como cambio real.
  local ua ub
  ua="$(kv "$1" db_hash_util)"
  ub="$(kv "$2" db_hash_util)"
  [ -n "${ua}" ] && [ "${ua}" = "${ub}" ] || return 1
  [ "$(kv "$1" uploads_hash)" = "$(kv "$2" uploads_hash)" ]
}

marcar() {
  # Deja la copia $1 (su meta.txt) como la última sincronizada. Si viene de una versión anterior
  # sin db_hash_util, lo completa con el de $2 (hashes locales) cuando la base local es justo la de
  # la copia, para que la próxima vez se pueda distinguir el ruido.
  cp "$1" "${MARCA}"
  if [ -z "$(kv "$1" db_hash_util)" ] && [ -n "${2:-}" ] && [ -n "$(kv "$2" db_hash_util)" ] \
     && [ "$(kv "$2" db_hash)" = "$(kv "$1" db_hash)" ]; then
    echo "db_hash_util=$(kv "$2" db_hash_util)" >> "${MARCA}"
  fi
}

registrar_conflicto() {
  # Guarda la instantánea local ($1) y la copia del disco ($2) en .estado/conflictos/ y avisa.
  local local_snap="$1" disco="$2" motivo="$3" firma_disco dir
  firma_disco="$(kv "${disco}/meta.txt" firma)"
  if [ -f "${CONFLICTO_LOCAL}" ] && [ "$(kv "${CONFLICTO_LOCAL}" firma_disco)" = "${firma_disco}" ] \
     && [ "$(kv "${CONFLICTO_LOCAL}" db_local)" = "$(kv "${local_snap}/meta.txt" db_hash)" ]; then
    log "CONFLICTO (ya registrado en $(kv "${CONFLICTO_LOCAL}" carpeta)): ${motivo}"
    return 0
  fi
  dir="${ESTADO_DIR}/conflictos/$(utc_stamp)-${HOST_NAME}"
  copiar_a "${local_snap}" "${dir}/local"
  copiar_a "${disco}" "${dir}/disco"
  cat > "${dir}/LEEME.txt" <<EOF
Conflicto de sincronización de Discord 2 detectado en ${HOST_NAME} (${SISTEMA}) el $(date -u +%Y-%m-%dT%H:%M:%SZ).
${motivo}

local/ : estado de este sistema ($(describir "${local_snap}/meta.txt"))
disco/ : copia común del disco   ($(describir "${disco}/meta.txt"))

No se ha sobrescrito nada. El servidor sigue con los datos locales y la copia periódica está en
pausa hasta resolverlo. Para resolverlo, en el sistema que corre el servidor:
  - quedarse con la copia del disco:  scripts/sincronizar-estado.sh restaurar --detener --forzar
  - quedarse con los datos locales:   scripts/sincronizar-estado.sh guardar --forzar
EOF
  {
    echo "carpeta=${dir}"
    echo "firma_disco=${firma_disco}"
    echo "db_local=$(kv "${local_snap}/meta.txt" db_hash)"
    echo "fecha_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  } > "${CONFLICTO_LOCAL}"
  log "CONFLICTO: ${motivo}"
  log "CONFLICTO: no se sobrescribe nada; las dos versiones quedan en ${dir}. Ver LEEME.txt."
}

# --- guardar ---
cmd_guardar() {
  local si_corre=0 forzar=0 arg
  for arg in "$@"; do
    case "${arg}" in
      --si-corre) si_corre=1 ;;
      --forzar) forzar=1 ;;
      *) die "Opción desconocida: ${arg}" ;;
    esac
  done
  docker info >/dev/null 2>&1 || die "Docker no responde."
  if [ "${si_corre}" -eq 1 ] && ! backend_running; then
    return 0
  fi
  disco_disponible || return 0
  if [ "${si_corre}" -eq 1 ]; then cerrojo --no-esperar; else cerrojo; fi

  local tmp
  tmp="$(mktemp -d "${SINCRO_LOCAL}/tmp-XXXXXX")"
  instantanea_local "${tmp}/snap"
  local snap="${tmp}/snap"
  if [ "$(kv "${snap}/meta.txt" db_hash)" = "ninguna" ]; then
    log "No hay base local (${VOL_BACKEND} sin discord2.db); no se guarda nada."
    return 0
  fi

  local disco firma_local firma_disco firma_marca
  disco="$(copia_disco)"
  firma_local="$(kv "${snap}/meta.txt" firma)"
  firma_marca="$(kv "${MARCA}" firma)"
  if [ -n "${disco}" ]; then
    firma_disco="$(kv "${disco}/meta.txt" firma)"
    if [ "${firma_local}" = "${firma_disco}" ]; then
      if [ "${firma_marca}" != "${firma_disco}" ] || [ -z "$(kv "${MARCA}" db_hash_util)" ]; then
        marcar "${disco}/meta.txt" "${snap}/meta.txt"
      fi
      rm -f "${CONFLICTO_LOCAL}"
      log "Sin cambios respecto a la copia del disco ($(describir "${disco}/meta.txt"))."
      return 0
    fi
    if [ "${firma_disco}" != "${firma_marca}" ] && [ "${forzar}" -eq 0 ]; then
      # La copia del disco no es la que este sistema sincronizó por última vez: la escribió el
      # otro sistema y aquí no se ha restaurado.
      if solo_ruido "${disco}/meta.txt" "${MARCA}"; then
        # El otro sistema solo dejó ruido (p. ej. alguien entró y no escribió nada): se pisa.
        log "La copia del disco ($(describir "${disco}/meta.txt")) solo trae ruido (sesiones, leídos) respecto a la última sincronización; se sustituye por el estado local."
      elif solo_ruido "${snap}/meta.txt" "${MARCA}"; then
        # Aquí solo hay ruido y la copia del disco trae cambios de verdad: lo que toca es restaurar
        # (lo hace 'levantar' al arrancar), no pisarla.
        log "AVISO: la copia del disco ($(describir "${disco}/meta.txt")) es más nueva y aquí solo hay ruido desde la última sincronización; no se guarda. Para traerla: scripts/sincronizar-estado.sh restaurar --detener"
        return 0
      else
        # Cambios reales en los dos lados: no se pisa nada.
        registrar_conflicto "${snap}" "${disco}" \
          "La copia del disco ($(describir "${disco}/meta.txt")) cambió desde la última sincronización de este sistema y el estado local también es distinto."
        [ "${si_corre}" -eq 1 ] && return 0
        return 3
      fi
    fi
  fi

  # Escribir la nueva copia: carpeta temporal en el disco y renombrado al final.
  local stamp nueva
  stamp="$(utc_stamp)"
  nueva="${ESTADO_DIR}/.nueva-${stamp}"
  rm -rf "${ESTADO_DIR}"/.nueva-* 2>/dev/null || true
  copiar_a "${snap}" "${nueva}"
  if [ -d "${ESTADO_DIR}/actual" ]; then
    local viejo_stamp viejo_host destino
    viejo_stamp="$(kv "${ESTADO_DIR}/actual/meta.txt" fecha_utc | tr -d ':-')"
    viejo_host="$(kv "${ESTADO_DIR}/actual/meta.txt" host)"
    destino="${ESTADO_DIR}/anteriores/${viejo_stamp:-${stamp}}-${viejo_host:-previa}"
    [ -e "${destino}" ] && destino="${destino}-${stamp}"
    mv "${ESTADO_DIR}/actual" "${destino}"
  fi
  mv "${nueva}" "${ESTADO_DIR}/actual"
  sync
  rotar "${ESTADO_DIR}/anteriores" "${COPIAS}"
  cp "${ESTADO_DIR}/actual/meta.txt" "${MARCA}"
  rm -f "${CONFLICTO_LOCAL}"
  rm -rf "${tmp}"
  log "Copia guardada en ${ESTADO_DIR}/actual ($(kv "${MARCA}" origen), db $(kv "${MARCA}" db_hash | cut -c1-12)…)."
}

# --- restaurar ---
DETENIDOS=()
detener_usuarios_de_volumenes() {
  local ids
  ids="$(for v in "${VOL_BACKEND}" "${VOL_CADDY_DATA}" "${VOL_CADDY_CONFIG}"; do
           docker ps -q --filter "volume=${v}"
         done | sort -u)"
  [ -n "${ids}" ] || return 0
  # shellcheck disable=SC2206
  DETENIDOS=(${ids})
  log "Parando contenedores que usan los volúmenes: $(docker inspect -f '{{.Name}}' "${DETENIDOS[@]}" | tr -d / | tr '\n' ' ')"
  docker stop "${DETENIDOS[@]}" >/dev/null
}

volumenes_en_uso() {
  local v
  for v in "${VOL_BACKEND}" "${VOL_CADDY_DATA}" "${VOL_CADDY_CONFIG}"; do
    [ -n "$(docker ps -q --filter "volume=${v}")" ] && return 0
  done
  return 1
}

# Script (sh, dentro del contenedor, con los tres volúmenes montados en /b, /caddy_data y
# /caddy_config) que aplica una copia en tres pasos. ACCION=preparar:
#   1. Extrae cada componente pedido (COMPS) a <volumen>/.d2-sincro-nuevo y lo valida contra el
#      manifiesto (EXP_*): hash del contenido de uploads/Caddy y, para la base, integrity_check + hash.
#      Si algo falla no se ha tocado nada del estado vivo.
#   2. Sustituye por renombrado (mismo sistema de archivos): lo anterior va a <volumen>/.d2-sincro-previo
#      (con la lista de lo que entra) y lo nuevo ocupa su sitio. Si un paso falla, revierte todo.
#   3. Deja .d2-sincro-previo hasta que el anfitrión compruebe el resultado: ACCION=confirmar lo borra,
#      ACCION=revertir vuelve al estado anterior. Si un corte deja un .d2-sincro-previo, el siguiente
#      'preparar' revierte primero (la marca de sincronización no se actualizó, así que se reintenta).
SH_VOLCAR='set -u
ROOTS="/b /caddy_data /caddy_config"
entradas() {
  for e in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    { [ -e "$e" ] || [ -L "$e" ]; } || continue
    b=${e##*/}
    case "$b" in "$N"|"$P"|.d2-entrantes|.d2-fase2) continue ;; esac
    echo "$b"
  done
}
revertir() {
  r=$1
  [ -d "$r/$P" ] || { rm -rf "$r/$N"; return 0; }
  if [ -f "$r/$P/.d2-fase2" ] && [ -f "$r/$P/.d2-entrantes" ]; then
    while IFS= read -r b; do [ -n "$b" ] && rm -rf "$r/$b"; done < "$r/$P/.d2-entrantes"
  fi
  L=$(mktemp) || return 1
  entradas "$r/$P" > "$L" || return 1
  while IFS= read -r b; do
    [ -n "$b" ] || continue
    { rm -rf "$r/$b" && mv "$r/$P/$b" "$r/$b"; } || { rm -f "$L"; return 1; }
  done < "$L"
  rm -rf "$r/$P" "$r/$N" "$L"
}
revertir_todo() { ok=0; for r in $ROOTS; do revertir "$r" || { echo "ERROR: no se pudo revertir $r" >&2; ok=1; }; done; return $ok; }
tiene() { case " $COMPS " in *" $1 "*) return 0 ;; esac; return 1; }
fallo() { echo "ERROR: $*" >&2; for r in $ROOTS; do rm -rf "$r/$N"; done; rm -rf "${I:-/nonexistent}"; exit 1; }
cambiar() {
  # $1 raíz; por stdin, los nombres de lo que se sustituye en ella.
  r=$1
  mkdir "$r/$P" || return 1
  entradas "$r/$N" > "$r/$P/.d2-entrantes" || return 1
  while IFS= read -r b; do
    [ -n "$b" ] || continue
    if [ -e "$r/$b" ] || [ -L "$r/$b" ]; then mv "$r/$b" "$r/$P/$b" || return 1; fi
  done
  : > "$r/$P/.d2-fase2" || return 1
  while IFS= read -r b; do
    [ -n "$b" ] || continue
    mv "$r/$N/$b" "$r/$b" || return 1
  done < "$r/$P/.d2-entrantes"
  rm -rf "$r/$N"
}
case "$ACCION" in
  confirmar) for r in $ROOTS; do rm -rf "$r/$P" "$r/$N"; done; exit 0 ;;
  revertir) revertir_todo; exit $? ;;
  preparar) ;;
  *) echo "ERROR: ACCION desconocida" >&2; exit 2 ;;
esac
for r in $ROOTS; do
  [ -d "$r/$P" ] && echo "AVISO: restos de una restauración interrumpida en $r; se vuelve primero al estado anterior." >&2
done
revertir_todo || exit 1
I=$(mktemp -d)
tar -C "$I" -xf - || fallo "no se pudo leer el paquete de la copia"
# 1. Extraer y validar.
if tiene db; then
  mkdir -p "/b/$N" || fallo "no se pudo preparar /b"
  if [ "$EXP_DB" != ninguna ]; then
    [ -s "$I/discord2.db" ] || fallo "la copia no trae discord2.db"
    cp "$I/discord2.db" "/b/$N/discord2.db" || fallo "no se pudo copiar la base"
    out=$(cd /app && node - verificar "/b/$N/discord2.db" < "$I/sincro-sqlite.js") \
      || fallo "la base de la copia no pasa integrity_check"
    h=$(printf "%s\n" "$out" | sed -n "s/^hash=//p")
    [ "$h" = "$EXP_DB" ] || fallo "la base de la copia no coincide con su manifiesto ($h != $EXP_DB)"
  fi
fi
if tiene uploads; then
  mkdir -p "/b/$N" || fallo "no se pudo preparar /b"
  tar -C "/b/$N" -xf "$I/uploads.tar" || fallo "uploads.tar dañado"
  [ ! -e "/b/$N/discord2.db" ] || tiene db || fallo "uploads.tar trae contenido inesperado"
  h=$(man "/b/$N/uploads")
  [ "$h" = "$EXP_UP" ] || fallo "uploads de la copia no coincide con su manifiesto"
fi
for n in caddy_data caddy_config; do
  tiene "$n" || continue
  mkdir -p "/$n/$N" || fallo "no se pudo preparar /$n"
  tar -C "/$n/$N" -xpf "$I/$n.tar" || fallo "$n.tar dañado"
  if [ "$n" = caddy_data ]; then exp=$EXP_CD; else exp=$EXP_CC; fi
  h=$(man "/$n/$N")
  [ "$h" = "$exp" ] || fallo "$n de la copia no coincide con su manifiesto"
done
rm -rf "$I"
# 2. Sustituir (todo validado).
if [ -d "/b/$N" ]; then
  { if tiene db; then printf "%s\n" discord2.db discord2.db-wal discord2.db-shm discord2.db-journal; fi
    if tiene uploads; then echo uploads; fi; } | cambiar /b \
    || { revertir_todo; echo "ERROR: falló la sustitución en /b; se ha revertido." >&2; exit 1; }
  chown -R 1000:1000 /b || { revertir_todo; echo "ERROR: chown falló; se ha revertido." >&2; exit 1; }
fi
for n in caddy_data caddy_config; do
  [ -d "/$n/$N" ] || continue
  lista=$(entradas "/$n")
  printf "%s\n" "$lista" | cambiar "/$n" \
    || { revertir_todo; echo "ERROR: falló la sustitución en /$n; se ha revertido." >&2; exit 1; }
done
exit 0'

volcar_contenedor() {
  # Ejecuta SH_VOLCAR con ACCION=$1; el resto de argumentos van a docker run (variables -e, etc.).
  local accion="$1"; shift
  docker run --rm -i --network none --user 0 --entrypoint sh -e "ACCION=${accion}" "$@" \
    -v "${VOL_BACKEND}:/b" -v "${VOL_CADDY_DATA}:/caddy_data" -v "${VOL_CADDY_CONFIG}:/caddy_config" \
    "$(imagen)" -c "${SH_MAN}${SH_VOLCAR}"
}

volcar_a_volumenes() {
  # Sustituye en los volúmenes los componentes $2... por los de la copia $1 (con todo parado),
  # validando antes cada archivo contra el manifiesto. Devuelve 1 sin haber cambiado nada (o tras
  # revertir) si algo falla. Deja lo anterior apartado hasta confirmar_volcado/revertir_volcado.
  local src="$1"; shift
  local comps=("$@") m="${src}/meta.txt" motivo
  if ! motivo="$(validar_copia "${src}" "${comps[@]}")"; then
    log "ERROR: copia no válida: ${motivo}"
    return 1
  fi
  ensure_volume "${VOL_BACKEND}" backend_data
  ensure_volume "${VOL_CADDY_DATA}" caddy_data
  ensure_volume "${VOL_CADDY_CONFIG}" caddy_config
  local files=() c
  for c in "${comps[@]}"; do
    case "${c}" in
      db) [ -f "${src}/discord2.db" ] && files+=(discord2.db) ;;
      *) files+=("${c}.tar") ;;
    esac
  done
  local rc=0
  tar -cf - -C "$(dirname "${TOOL}")" "$(basename "${TOOL}")" -C "${src}" "${files[@]}" \
    | volcar_contenedor preparar -e "COMPS=${comps[*]}" \
        -e "EXP_DB=$(kv "${m}" db_hash)" -e "EXP_UP=$(kv "${m}" uploads_hash)" \
        -e "EXP_CD=$(kv "${m}" caddy_data_hash)" -e "EXP_CC=$(kv "${m}" caddy_config_hash)" \
        2> >(while IFS= read -r l; do log "  ${l}"; done) || rc=$?
  if [ "${rc}" -ne 0 ]; then
    revertir_volcado || true
    return 1
  fi
}

confirmar_volcado() { volcar_contenedor confirmar </dev/null >/dev/null; }
revertir_volcado() {
  volcar_contenedor revertir </dev/null >/dev/null 2> >(while IFS= read -r l; do log "  ${l}"; done)
}

fallo_restaurar() {
  # Fallo de la restauración: el estado local anterior sigue en su sitio, la marca no se toca y no
  # se arranca nada (ni lo que se paró): salir con error claro.
  log "ERROR: $*"
  log "ERROR: restauración abortada. El estado local anterior queda intacto, la copia NO se marca como sincronizada y no se arranca el stack."
  if [ "${#DETENIDOS[@]}" -gt 0 ]; then
    log "ERROR: contenedores parados que siguen parados: $(docker inspect -f '{{.Name}}' "${DETENIDOS[@]}" 2>/dev/null | tr -d / | tr '\n' ' ')"
  fi
  log "ERROR: para arrancar igualmente con los datos locales: cd '${ROOT_DIR}' && docker compose up -d"
  exit 1
}

cmd_restaurar() {
  local detener=0 forzar=0 arg
  for arg in "$@"; do
    case "${arg}" in
      --detener) detener=1 ;;
      --forzar) forzar=1 ;;
      *) die "Opción desconocida: ${arg}" ;;
    esac
  done
  docker info >/dev/null 2>&1 || die "Docker no responde."
  disco_disponible || return 0
  cerrojo

  local disco
  disco="$(copia_disco)"
  if [ -z "${disco}" ]; then
    log "No hay copia en ${ESTADO_DIR}; nada que restaurar."
    return 0
  fi
  local m_disco="${disco}/meta.txt"
  local firma_disco db_disco firma_marca db_marca
  firma_disco="$(kv "${m_disco}" firma)"
  db_disco="$(kv "${m_disco}" db_hash)"
  firma_marca="$(kv "${MARCA}" firma)"
  db_marca="$(kv "${MARCA}" db_hash)"

  if [ "${firma_disco}" = "${firma_marca}" ] && [ "${forzar}" -eq 0 ]; then
    log "La copia del disco ($(describir "${m_disco}")) es la ya sincronizada; nada que restaurar."
    return 0
  fi
  local motivo
  motivo="$(validar_copia "${disco}")" || fallo_restaurar "La copia del disco (${disco}) no es válida: ${motivo}"

  # decidir: imprime restaurar | mantener | conflicto según el estado local actual ($1, hashes
  # locales). La base es lo único que se considera conflicto; uploads y Caddy los manda la copia del
  # disco, que es la más nueva. El ruido (ver solo_ruido) no cuenta como cambio:
  #   - si aquí solo hay ruido desde la última sincronización, se restaura;
  #   - si la copia del disco solo trae ruido y aquí hay cambios reales, se mantiene lo local (la
  #     próxima copia periódica lo guardará encima).
  decidir() {
    local f="$1" db_local
    db_local="$(kv "${f}" db_hash)"
    if [ "${forzar}" -eq 1 ] || [ "${db_local}" = "ninguna" ] || [ "${db_local}" = "${db_disco}" ]; then
      echo restaurar; return
    fi
    if [ -n "${db_marca}" ] && [ "${db_local}" = "${db_marca}" ]; then echo restaurar; return; fi
    if solo_ruido "${f}" "${MARCA}"; then echo restaurar-ruido; return; fi
    if solo_ruido "${m_disco}" "${MARCA}"; then echo mantener; return; fi
    echo conflicto
  }

  local tmp accion comps
  tmp="$(mktemp -d "${SINCRO_LOCAL}/tmp-XXXXXX")"
  hashes_locales "${tmp}/local.txt"
  accion="$(decidir "${tmp}/local.txt")"
  comps="$(diferencias "${tmp}/local.txt" "${m_disco}")"

  if [ "${accion#restaurar}" != "${accion}" ] && [ -n "${comps}" ] && volumenes_en_uso; then
    if [ "${detener}" -eq 0 ]; then
      fallo_restaurar "La copia del disco trae cambios (${comps}) pero el stack está corriendo; usa 'restaurar --detener' o para el stack."
    fi
    detener_usuarios_de_volumenes
    # Con todo parado, volver a mirar (la base pudo cambiar entre el hash en caliente y la parada).
    hashes_locales "${tmp}/local.txt"
    accion="$(decidir "${tmp}/local.txt")"
    comps="$(diferencias "${tmp}/local.txt" "${m_disco}")"
  fi

  if [ "${accion}" = "restaurar-ruido" ]; then
    log "Desde la última sincronización ($(kv "${MARCA}" fecha_utc || true)) aquí solo cambió ruido (sesiones, leídos); se restaura la copia del disco ($(describir "${m_disco}"))."
    accion=restaurar
  fi

  if [ "${accion}" = "mantener" ]; then
    log "La copia del disco ($(describir "${m_disco}")) solo trae ruido respecto a la última sincronización y aquí hay cambios reales: se mantiene el estado local (la próxima copia lo guardará)."
  elif [ "${accion}" = "conflicto" ]; then
    instantanea_local "${tmp}/snap"
    registrar_conflicto "${tmp}/snap" "${disco}" \
      "La base local cambió desde la última sincronización ($(kv "${MARCA}" fecha_utc || true)) y la copia del disco también ($(describir "${m_disco}"))."
  elif [ -z "${comps}" ]; then
    log "El estado local ya coincide en todo (base, uploads y Caddy) con la copia del disco ($(describir "${m_disco}"))."
    marcar "${m_disco}" "${tmp}/local.txt"
    rm -f "${CONFLICTO_LOCAL}"
  else
    # Copia de seguridad local previa (en .sincro/previas, se conservan 3) y volcado validado.
    local previa
    previa="${SINCRO_LOCAL}/previas/$(utc_stamp)"
    instantanea_local "${previa}"
    rotar "${SINCRO_LOCAL}/previas" 3
    log "Restaurando de la copia del disco ($(describir "${m_disco}")): ${comps}..."
    # shellcheck disable=SC2086
    volcar_a_volumenes "${disco}" ${comps} \
      || fallo_restaurar "No se pudo aplicar la copia del disco (${disco}); no se ha cambiado nada. Copia local previa en ${previa}."
    hashes_locales "${tmp}/despues.txt"
    local quedan
    quedan="$(diferencias "${tmp}/despues.txt" "${m_disco}")"
    if [ -n "${quedan}" ]; then
      revertir_volcado || fallo_restaurar "Tras restaurar no coincide (${quedan}) y NO se pudo revertir; estado local previo en ${previa}."
      fallo_restaurar "Tras restaurar, ${quedan} no coincide con la copia; se ha vuelto al estado anterior (también en ${previa})."
    fi
    confirmar_volcado || log "AVISO: no se pudieron borrar las carpetas .d2-sincro-previo de los volúmenes."
    marcar "${m_disco}" "${tmp}/despues.txt"
    rm -f "${CONFLICTO_LOCAL}"
    log "Restauración completada y verificada (${comps}; db ${db_disco:0:12}…). Estado local previo en ${previa}."
  fi
  rm -rf "${tmp}"

  if [ "${#DETENIDOS[@]}" -gt 0 ]; then
    log "Arrancando de nuevo los contenedores parados."
    docker start "${DETENIDOS[@]}" >/dev/null || log "AVISO: no se pudieron arrancar todos; 'docker compose up -d' lo hará."
  fi
}

# --- levantar ---
cmd_levantar() {
  cerrojo
  # La restauración corre en su propio proceso (con su set -e intacto y el cerrojo heredado): si
  # falla, no se levanta nada con datos a medias.
  local rc=0
  bash "${BASH_SOURCE[0]}" restaurar --detener || rc=$?
  if [ "${rc}" -ne 0 ]; then
    die "La restauración falló (código ${rc}): NO se levanta el stack. Revisa ${LOG_FILE}."
  fi
  local compose=()
  read -r -a compose <<< "${D2_COMPOSE:-docker compose}"
  cd "${ROOT_DIR}"
  log "${compose[*]} up -d $*"
  "${compose[@]}" up -d "$@"
}

# --- estado ---
cmd_estado() {
  local disco
  echo "Copia común : ${ESTADO_DIR}"
  disco="$( [ -d "$(dirname "${ESTADO_DIR}")" ] && copia_disco || true)"
  if [ -n "${disco}" ]; then
    echo "  vigente   : ${disco} ($(describir "${disco}/meta.txt"), db $(kv "${disco}/meta.txt" db_hash | cut -c1-12))"
    echo "  anteriores: $(ls -1d "${ESTADO_DIR}"/anteriores/*/ 2>/dev/null | wc -l)"
  else
    echo "  (sin copia)"
  fi
  if [ -f "${MARCA}" ]; then
    echo "Última sincronización local: $(describir "${MARCA}") (db $(kv "${MARCA}" db_hash | cut -c1-12))"
  else
    echo "Última sincronización local: nunca"
  fi
  if [ -f "${CONFLICTO_LOCAL}" ]; then
    echo "CONFLICTO pendiente: $(kv "${CONFLICTO_LOCAL}" carpeta)"
  fi
}

case "${CMD}" in
  guardar) cmd_guardar "$@" ;;
  restaurar) cmd_restaurar "$@" ;;
  levantar) cmd_levantar "$@" ;;
  estado) cmd_estado ;;
  *)
    sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed -e '$d' -e 's/^# \{0,1\}//'
    exit 2
    ;;
esac
