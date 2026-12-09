#!/usr/bin/env bash
# Actualiza Discord 2 en el servidor (Windows/WSL2 o cualquier Linux) descargando
# cambios de git y nuevas imágenes desde GHCR, sin compilar localmente.
# Opciones:
#   --dry-run  Hace git fetch y muestra qué haría, sin aplicar git pull ni tocar contenedores.
set -euo pipefail

export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

DRY_RUN=0
for arg in "$@"; do
  case "${arg}" in
    --dry-run) DRY_RUN=1 ;;
    *) echo "Opción desconocida: ${arg}" >&2; exit 2 ;;
  esac
done

LOG_DIR="${ROOT_DIR}/logs"
LOG_FILE="${LOG_DIR}/actualizar.log"
LOCK_FILE="${LOG_DIR}/actualizar.lock"
mkdir -p "${LOG_DIR}"

# Lock no bloqueante para evitar ejecuciones simultáneas.
# Si venimos de una re-ejecución (ACTUALIZAR_REEXEC=1), el descriptor 9 ya sostiene el lock
# y stdout/stderr ya pasan por el filtro de fecha + log.
if [ "${ACTUALIZAR_REEXEC:-0}" != "1" ]; then
  exec 9>"${LOCK_FILE}"
  if ! flock -n 9; then
    printf '%s %s\n' "$(date -Iseconds)" "Otra instancia de actualizar.sh ya está en ejecución; saliendo." | tee -a "${LOG_FILE}"
    exit 0
  fi

  # Rotación simple del log cuando supera 1 MB.
  if [ -f "${LOG_FILE}" ]; then
    LOG_SIZE="$(stat -c '%s' "${LOG_FILE}" 2>/dev/null || wc -c < "${LOG_FILE}")"
    if [ "${LOG_SIZE}" -gt 1048576 ]; then
      mv -f "${LOG_FILE}" "${LOG_FILE}.1"
    fi
  fi

  exec > >(
    while IFS= read -r line || [ -n "${line}" ]; do
      printf '%s %s\n' "$(date -Iseconds)" "${line}"
    done | tee -a "${LOG_FILE}"
  ) 2>&1
fi

# Dado un listado de archivos modificados (por líneas), devuelve en FORCE_RECREATE_SERVICES
# los servicios cuyos archivos de configuración montados por bind mount cambiaron.
detect_force_recreate_services() {
  local changed="$1"
  local recreate_gluetun=0
  local recreate_caddy=0
  local recreate_livekit=0
  local recreate_duckdns=0
  local file

  FORCE_RECREATE_SERVICES=()

  while IFS= read -r file; do
    [ -n "${file}" ] || continue
    case "${file}" in
      infra/gluetun/*)
        recreate_gluetun=1
        ;;
      infra/caddy/Dockerfile)
        # Llega como imagen nueva, no requiere recrear por bind mount.
        ;;
      infra/caddy/*)
        recreate_caddy=1
        ;;
      infra/livekit/*)
        recreate_livekit=1
        ;;
      infra/duckdns/*)
        recreate_duckdns=1
        ;;
    esac
  done <<< "${changed}"

  # Si se recrea gluetun, sus dependientes se reinician solos por depends_on.gluetun.restart: true.
  if [ "${recreate_gluetun}" -eq 1 ]; then
    FORCE_RECREATE_SERVICES=(gluetun)
  else
    [ "${recreate_caddy}" -eq 1 ] && FORCE_RECREATE_SERVICES+=(caddy)
    [ "${recreate_livekit}" -eq 1 ] && FORCE_RECREATE_SERVICES+=(livekit)
    [ "${recreate_duckdns}" -eq 1 ] && FORCE_RECREATE_SERVICES+=(duckdns)
  fi
  return 0
}

# Todo 'docker compose up' pasa por sincronizar-estado.sh levantar: toma el cerrojo de la
# sincronización (nunca levanta el backend a mitad de una restauración) y antes restaura el estado
# del disco compartido si el otro sistema del dual boot lo dejó más nuevo.
SINCRO="${ROOT_DIR}/scripts/sincronizar-estado.sh"

echo "=== Inicio de actualización de Discord 2 (dry-run=${DRY_RUN}) ==="

# Comprobar que el demonio de Docker responde (Docker Desktop encendido).
if ! docker info >/dev/null 2>&1; then
  echo "ERROR: Docker no responde. Comprueba que Docker Desktop está encendido."
  exit 1
fi

# --- Modo simulación (--dry-run) ---
if [ "${DRY_RUN}" -eq 1 ]; then
  OLD_HEAD="$(git rev-parse HEAD)"
  echo "[dry-run] Commit local actual: ${OLD_HEAD:0:12}"

  if ! git fetch --quiet; then
    echo "ERROR: Falló 'git fetch'. Revisa la conexión o la deploy key SSH."
    exit 1
  fi

  UPSTREAM="$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null || true)"
  if [ -z "${UPSTREAM}" ]; then
    echo "ERROR: La rama actual no tiene upstream configurado (usa 'git branch -u origin/<rama>')."
    exit 1
  fi

  UPSTREAM_HEAD="$(git rev-parse "${UPSTREAM}")"
  if [ "${OLD_HEAD}" = "${UPSTREAM_HEAD}" ]; then
    echo "[dry-run] Git: sin cambios respecto a ${UPSTREAM}."
  else
    echo "[dry-run] Git: hay cambios en ${UPSTREAM} (${OLD_HEAD:0:12} -> ${UPSTREAM_HEAD:0:12})."
    if ! git merge-base --is-ancestor "${OLD_HEAD}" "${UPSTREAM_HEAD}"; then
      echo "[dry-run] AVISO: El historial divergió; 'git pull --ff-only' fallaría."
    fi
    if ! git diff --quiet HEAD; then
      echo "[dry-run] AVISO: Hay cambios locales sin commitear; 'git pull --ff-only' podría fallar."
    fi
    echo "[dry-run] Commits pendientes:"
    git log --oneline "${OLD_HEAD}..${UPSTREAM_HEAD}"
    PENDING_FILES="$(git diff --name-only "${OLD_HEAD}" "${UPSTREAM_HEAD}")"
    echo "[dry-run] Archivos modificados:"
    printf '%s\n' "${PENDING_FILES}"
    if printf '%s\n' "${PENDING_FILES}" | grep -qx 'scripts/actualizar.sh'; then
      echo "[dry-run] Nota: cambió scripts/actualizar.sh; en ejecución real se re-ejecutaría tras el pull."
    fi
    detect_force_recreate_services "${PENDING_FILES}"
    if [ "${#FORCE_RECREATE_SERVICES[@]}" -gt 0 ]; then
      echo "[dry-run] Recrearía por cambio de config (bind mount): ${FORCE_RECREATE_SERVICES[*]}"
    fi
  fi

  echo "[dry-run] Imágenes: haría 'docker compose pull --quiet' para comprobar nuevas versiones en GHCR."
  echo "[dry-run] Si hubiese cambios (git o imágenes), ejecutaría 'sincronizar-estado.sh levantar --no-build --remove-orphans' (restaurar si toca + docker compose up) y 'docker image prune -f'."
  echo "[dry-run] Si no hubiese cambios, verificaría que todos los servicios estén corriendo."
  exit 0
fi

# --- Actualización de git ---
CHANGED_FILES=""
if [ "${ACTUALIZAR_REEXEC:-0}" = "1" ]; then
  OLD_HEAD="${ACTUALIZAR_OLD_HEAD}"
  NEW_HEAD="$(git rev-parse HEAD)"
  echo "Continuando tras auto-actualización de scripts/actualizar.sh (${OLD_HEAD:0:12} -> ${NEW_HEAD:0:12})."
  if [ "${OLD_HEAD}" != "${NEW_HEAD}" ]; then
    CHANGED_FILES="$(git diff --name-only "${OLD_HEAD}" "${NEW_HEAD}")"
  fi
else
  OLD_HEAD="$(git rev-parse HEAD)"
  if ! git fetch --quiet; then
    echo "ERROR: Falló 'git fetch'. No se tocó el stack."
    exit 1
  fi
  if ! git pull --ff-only --quiet; then
    echo "ERROR: Falló 'git pull --ff-only' (cambios locales o ramas divergentes). No se tocó el stack."
    exit 1
  fi
  NEW_HEAD="$(git rev-parse HEAD)"
  if [ "${OLD_HEAD}" != "${NEW_HEAD}" ]; then
    echo "Git actualizado: ${OLD_HEAD:0:12} -> ${NEW_HEAD:0:12}"
    CHANGED_FILES="$(git diff --name-only "${OLD_HEAD}" "${NEW_HEAD}")"
    if printf '%s\n' "${CHANGED_FILES}" | grep -qx 'scripts/actualizar.sh'; then
      echo "scripts/actualizar.sh cambió en el pull; re-ejecutando la nueva versión..."
      export ACTUALIZAR_REEXEC=1
      export ACTUALIZAR_OLD_HEAD="${OLD_HEAD}"
      exec bash "${ROOT_DIR}/scripts/actualizar.sh" "$@"
    fi
  fi
fi

GIT_CHANGED=0
if [ "${OLD_HEAD}" != "${NEW_HEAD}" ]; then
  GIT_CHANGED=1
fi

# --- Comprobación y descarga de imágenes ---
mapfile -t COMPOSE_IMAGES < <(docker compose config --images)
if [ "${#COMPOSE_IMAGES[@]}" -eq 0 ]; then
  echo "ERROR: No se pudieron obtener las imágenes de docker compose."
  exit 1
fi

declare -A IMG_BEFORE=()
for img in "${COMPOSE_IMAGES[@]}"; do
  [ -n "${img}" ] || continue
  IMG_BEFORE["${img}"]="$(docker image inspect -f '{{.Id}}' "${img}" 2>/dev/null || echo none)"
done

if ! docker compose pull --quiet; then
  echo "ERROR: Falló 'docker compose pull'. Si es un problema de autenticación con GHCR,"
  echo "inicia sesión con un PAT classic de solo lectura ('read:packages'):"
  echo "  docker login ghcr.io -u AlexSnov12   (pega el PAT cuando pida la contraseña)"
  exit 1
fi

IMAGES_CHANGED=0
CHANGED_IMAGES=()
for img in "${COMPOSE_IMAGES[@]}"; do
  [ -n "${img}" ] || continue
  after_id="$(docker image inspect -f '{{.Id}}' "${img}" 2>/dev/null || echo none)"
  if [ "${IMG_BEFORE["${img}"]}" != "${after_id}" ]; then
    IMAGES_CHANGED=1
    CHANGED_IMAGES+=("${img}")
  fi
done

# --- Sin cambios: comprobar que todos los servicios esperados siguen corriendo ---
if [ "${GIT_CHANGED}" -eq 0 ] && [ "${IMAGES_CHANGED}" -eq 0 ]; then
  mapfile -t EXPECTED_SERVICES < <(docker compose config --services)
  mapfile -t RUNNING_SERVICES < <(docker compose ps --status running --services 2>/dev/null || true)

  MISSING_SERVICES=()
  for svc in "${EXPECTED_SERVICES[@]}"; do
    [ -n "${svc}" ] || continue
    found=0
    for running in "${RUNNING_SERVICES[@]}"; do
      if [ "${svc}" = "${running}" ]; then
        found=1
        break
      fi
    done
    if [ "${found}" -eq 0 ]; then
      MISSING_SERVICES+=("${svc}")
    fi
  done

  if [ "${#MISSING_SERVICES[@]}" -gt 0 ]; then
    echo "Sin cambios en git ni imágenes, pero faltan servicios corriendo (${MISSING_SERVICES[*]}). Levantando stack..."
    # 'levantar' restaura antes el estado del disco compartido si el otro sistema lo dejó más nuevo.
    "${SINCRO}" levantar --no-build --remove-orphans
    echo "Estado actual de los servicios:"
    docker compose ps --format 'table {{.Service}}\t{{.Status}}'
  else
    echo "Sin cambios."
  fi
  exit 0
fi

# --- Aplicar cambios ---
if [ "${IMAGES_CHANGED}" -eq 1 ]; then
  echo "Imágenes actualizadas: ${CHANGED_IMAGES[*]}"
fi

echo "Aplicando cambios con 'docker compose up -d --no-build --remove-orphans' (vía sincronizar-estado.sh levantar)..."
"${SINCRO}" levantar --no-build --remove-orphans

if [ "${GIT_CHANGED}" -eq 1 ] && [ -n "${CHANGED_FILES}" ]; then
  detect_force_recreate_services "${CHANGED_FILES}"
  if [ "${#FORCE_RECREATE_SERVICES[@]}" -gt 0 ]; then
    echo "Recreando servicios por cambios de configuración montada: ${FORCE_RECREATE_SERVICES[*]}"
    "${SINCRO}" levantar --no-build --force-recreate "${FORCE_RECREATE_SERVICES[@]}"
  fi
fi

echo "Limpiando imágenes huérfanas..."
docker image prune -f

echo "Estado de los servicios:"
docker compose ps --format 'table {{.Service}}\t{{.Status}}'
echo "=== Actualización finalizada con éxito ==="
