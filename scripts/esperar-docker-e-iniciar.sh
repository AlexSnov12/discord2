#!/usr/bin/env bash
# Espera a que Docker responda (Docker Desktop tarda en arrancar tras iniciar sesión en Windows) y
# luego ejecuta scripts/iniciar.sh, que restaura el estado del disco compartido si toca y levanta el stack.
# Lo usa la tarea "Discord2-Iniciar" de scripts/windows/programar-sincronizacion.ps1.
# Uso: esperar-docker-e-iniciar.sh [minutos máximos de espera, por defecto 15]
set -uo pipefail
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_FILE="${ROOT_DIR}/logs/iniciar.log"
mkdir -p "${ROOT_DIR}/logs"
MAX_MIN="${1:-15}"

exec >> "${LOG_FILE}" 2>&1
echo "$(date -Iseconds) === Arranque de Discord 2: esperando a Docker (máx. ${MAX_MIN} min) ==="
deadline=$(( $(date +%s) + MAX_MIN * 60 ))
until docker info >/dev/null 2>&1; do
  if [ "$(date +%s)" -ge "${deadline}" ]; then
    echo "$(date -Iseconds) ERROR: Docker no respondió en ${MAX_MIN} min. ¿Está Docker Desktop configurado para iniciarse con Windows?"
    exit 1
  fi
  sleep 5
done
# Unos segundos más: Docker Desktop responde antes de terminar de recuperar sus contenedores.
sleep 10
echo "$(date -Iseconds) Docker responde; ejecutando scripts/iniciar.sh"
"${ROOT_DIR}/scripts/iniciar.sh"
rc=$?
echo "$(date -Iseconds) scripts/iniciar.sh terminó con código ${rc}"
exit "${rc}"
