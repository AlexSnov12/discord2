#!/usr/bin/env bash
set -e
cd "$(dirname "$0")/.."

echo "Apagando Discord 2..."
docker compose down
# Con todo parado, guarda el estado en el disco compartido para el otro sistema del dual boot.
./scripts/sincronizar-estado.sh guardar || echo "AVISO: no se pudo guardar el estado (ver logs/sincronizar.log)."
