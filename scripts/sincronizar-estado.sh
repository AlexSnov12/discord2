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
#   sincronizar-estado.sh restaurar [--detener] [--forzar]
#       Si la copia del disco es más nueva que la última sincronizada, la vuelca a los volúmenes.
#       Exige el backend y Caddy parados; con --detener los para y los vuelve a arrancar. Si la base
#       local también cambió desde la última sincronización es un CONFLICTO: no se sobrescribe nada,
#       se guardan las dos y se avisa. --forzar: el disco gana (la local queda en .sincro/previas/).
#   sincronizar-estado.sh levantar [args de docker compose up]
#       restaurar --detener y después 'docker compose up -d [args]', todo bajo el mismo cerrojo.
#       Es lo que usan iniciar.sh y scripts/actualizar.sh en lugar de 'docker compose up'.
#   sincronizar-estado.sh estado
#       Muestra la copia del disco, la última sincronización local y si hay conflicto.
#
# Variables (para pruebas con volúmenes desechables; los valores por defecto son los del stack real):
#   D2_ESTADO_DIR, D2_SINCRO_LOCAL, D2_PROYECTO, D2_VOL_BACKEND, D2_VOL_CADDY_DATA,
#   D2_VOL_CADDY_CONFIG, D2_BACKEND_CONTAINER, D2_SINCRO_IMAGEN, D2_SINCRO_COPIAS (por defecto 12).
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
LOG_FILE="${ROOT_DIR}/logs/sincronizar.log"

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
# Script (sh, dentro del contenedor) que empaqueta uploads/ y los volúmenes de Caddy, con un hash
# del contenido de cada uno (rutas + sha256 de los archivos, independiente de fechas).
SH_VOLS='set -e; T=$(mktemp -d)
man() { ( [ -d "$1" ] && cd "$1" && find . -type f -print0 | xargs -0 -r sha256sum | LC_ALL=C sort ) | sha256sum | cut -c1-64; }
if [ -d /b/uploads ]; then tar -C /b -cf "$T/uploads.tar" uploads; else tar -cf "$T/uploads.tar" -T /dev/null; fi
echo "uploads_hash=$(man /b/uploads)" > "$T/vols.txt"
for n in caddy_data caddy_config; do
  if [ -d "/$n" ]; then tar -C "/$n" -cf "$T/$n.tar" .; else tar -cf "$T/$n.tar" -T /dev/null; fi
  echo "${n}_hash=$(man "/$n")" >> "$T/vols.txt"
done
tar -C "$T" -cf - .; rm -rf "$T"'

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

  local mounts=()
  vol_exists "${VOL_BACKEND}" && mounts+=(-v "${VOL_BACKEND}:/b:ro")
  vol_exists "${VOL_CADDY_DATA}" && mounts+=(-v "${VOL_CADDY_DATA}:/caddy_data:ro")
  vol_exists "${VOL_CADDY_CONFIG}" && mounts+=(-v "${VOL_CADDY_CONFIG}:/caddy_config:ro")
  docker run --rm --network none --user 0 --entrypoint sh "${mounts[@]}" "${img}" -c "${SH_VOLS}" \
    | tar -C "${dir}" -xf -

  local db_hash up_hash cd_hash cc_hash integridad firma
  db_hash="$(kv "${dir}/db.txt" hash)"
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
    echo "integridad=${integridad:-n/a}"
    echo "uploads_hash=${up_hash}"
    echo "caddy_data_hash=${cd_hash}"
    echo "caddy_config_hash=${cc_hash}"
    echo "firma=${firma}"
  } > "${dir}/meta.txt"
  rm -f "${dir}/db.txt" "${dir}/vols.txt"
}

hash_db_local() {
  # Hash de contenido de la base local (en caliente o en frío), sin copiarla.
  local img
  if backend_running; then
    docker exec -i -w /app "${BACKEND_CONTAINER}" node - hash /data/discord2.db < "${TOOL}" | sed -n 's/^hash=//p'
  elif vol_exists "${VOL_BACKEND}"; then
    img="$(imagen)"
    docker run --rm -i --network none -w /app --entrypoint node -v "${VOL_BACKEND}:/data" "${img}" \
      - hash /data/discord2.db < "${TOOL}" | sed -n 's/^hash=//p'
  else
    echo "ninguna"
  fi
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
      [ "${firma_marca}" = "${firma_disco}" ] || cp "${disco}/meta.txt" "${MARCA}"
      rm -f "${CONFLICTO_LOCAL}"
      log "Sin cambios respecto a la copia del disco ($(describir "${disco}/meta.txt"))."
      return 0
    fi
    if [ "${firma_disco}" != "${firma_marca}" ] && [ "${forzar}" -eq 0 ]; then
      # La copia del disco no es la que este sistema sincronizó por última vez: la escribió el
      # otro sistema y aquí no se ha restaurado. No se pisa.
      registrar_conflicto "${snap}" "${disco}" \
        "La copia del disco ($(describir "${disco}/meta.txt")) cambió desde la última sincronización de este sistema y el estado local también es distinto."
      [ "${si_corre}" -eq 1 ] && return 0
      return 3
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

volcar_a_volumenes() {
  # Sustituye el contenido de los volúmenes por la copia $1 (con todo parado).
  local src="$1" img
  img="$(imagen)"
  ensure_volume "${VOL_BACKEND}" backend_data
  ensure_volume "${VOL_CADDY_DATA}" caddy_data
  ensure_volume "${VOL_CADDY_CONFIG}" caddy_config
  local files=(uploads.tar caddy_data.tar caddy_config.tar)
  [ -f "${src}/discord2.db" ] && files=(discord2.db "${files[@]}")
  tar -C "${src}" -cf - "${files[@]}" | docker run --rm -i --network none --user 0 --entrypoint sh \
    -v "${VOL_BACKEND}:/b" -v "${VOL_CADDY_DATA}:/caddy_data" -v "${VOL_CADDY_CONFIG}:/caddy_config" \
    "${img}" -c 'set -e; I=$(mktemp -d); tar -C "$I" -xf -
      rm -rf /b/discord2.db /b/discord2.db-wal /b/discord2.db-shm /b/discord2.db-journal /b/uploads
      if [ -f "$I/discord2.db" ]; then cp "$I/discord2.db" /b/discord2.db; fi
      tar -C /b -xf "$I/uploads.tar"
      chown -R 1000:1000 /b
      for n in caddy_data caddy_config; do find "/$n" -mindepth 1 -delete; tar -C "/$n" -xpf "$I/$n.tar"; done
      rm -rf "$I"'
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

  # decidir: imprime restaurar | al-dia | conflicto según la base local actual.
  decidir() {
    local db_local="$1"
    if [ "${forzar}" -eq 1 ] || [ "${db_local}" = "ninguna" ]; then echo restaurar; return; fi
    if [ "${db_local}" = "${db_disco}" ]; then echo al-dia; return; fi
    if [ -n "${db_marca}" ] && [ "${db_local}" = "${db_marca}" ]; then echo restaurar; return; fi
    echo conflicto
  }

  local db_local accion
  db_local="$(hash_db_local)"
  [ -n "${db_local}" ] || die "No se pudo calcular el hash de la base local."
  accion="$(decidir "${db_local}")"

  if [ "${accion}" = "restaurar" ] && volumenes_en_uso; then
    if [ "${detener}" -eq 0 ]; then
      die "La copia del disco es más nueva pero el stack está corriendo; usa 'restaurar --detener' o para el stack."
    fi
    detener_usuarios_de_volumenes
    # Con todo parado, volver a mirar la base (pudo cambiar entre el hash en caliente y la parada).
    db_local="$(hash_db_local)"
    accion="$(decidir "${db_local}")"
  fi

  local tmp
  tmp="$(mktemp -d "${SINCRO_LOCAL}/tmp-XXXXXX")"
  case "${accion}" in
    al-dia)
      # Mismos datos de base (p. ej. solo cambió Caddy en el otro sistema, o ya se restauró a mano).
      if ! volumenes_en_uso; then
        log "La base local ya coincide con el disco; se actualizan los volúmenes desde la copia."
        volcar_a_volumenes "${disco}"
      else
        log "La base local ya coincide con la copia del disco."
      fi
      cp "${m_disco}" "${MARCA}"
      rm -f "${CONFLICTO_LOCAL}"
      ;;
    conflicto)
      instantanea_local "${tmp}/snap"
      registrar_conflicto "${tmp}/snap" "${disco}" \
        "La base local cambió desde la última sincronización ($(kv "${MARCA}" fecha_utc || true)) y la copia del disco también ($(describir "${m_disco}"))."
      ;;
    restaurar)
      # Copia de seguridad local previa (en .sincro/previas, se conservan 3) y volcado.
      local previa="(no había base local)"
      if [ "${db_local}" != "ninguna" ]; then
        previa="${SINCRO_LOCAL}/previas/$(utc_stamp)"
        instantanea_local "${previa}"
        rotar "${SINCRO_LOCAL}/previas" 3
      fi
      log "Restaurando la copia del disco ($(describir "${m_disco}"))..."
      volcar_a_volumenes "${disco}"
      local db_nueva
      db_nueva="$(BACKEND_CONTAINER=__ninguno__ hash_db_local)"
      if [ "${db_nueva}" != "${db_disco}" ] && ! { [ "${db_disco}" = "ninguna" ] && [ -z "${db_nueva}" ]; }; then
        rm -rf "${tmp}"
        die "La base restaurada no coincide con la copia (${db_nueva:0:12} != ${db_disco:0:12}). Copia local previa en ${previa}."
      fi
      cp "${m_disco}" "${MARCA}"
      rm -f "${CONFLICTO_LOCAL}"
      log "Restauración completada (db ${db_disco:0:12}…). Estado local previo en ${previa}."
      ;;
  esac
  rm -rf "${tmp}"

  if [ "${#DETENIDOS[@]}" -gt 0 ]; then
    log "Arrancando de nuevo los contenedores parados."
    docker start "${DETENIDOS[@]}" >/dev/null || log "AVISO: no se pudieron arrancar todos; 'docker compose up -d' lo hará."
  fi
}

# --- levantar ---
cmd_levantar() {
  cerrojo
  ( cmd_restaurar --detener ) || log "AVISO: la restauración falló; se levanta el stack con los datos locales."
  cd "${ROOT_DIR}"
  log "docker compose up -d $*"
  docker compose up -d "$@"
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
