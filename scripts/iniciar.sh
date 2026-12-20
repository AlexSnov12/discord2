#!/usr/bin/env bash
set -e
cd "$(dirname "$0")/.."

echo "Iniciando Discord 2..."
# Antes de levantar, trae el estado del disco compartido si el otro sistema (Fedora/Windows) lo
# dejó más nuevo (scripts/sincronizar-estado.sh). Si la restauración falla NO levanta nada (con
# set -e, scripts/iniciar.sh sale con error): ver logs/sincronizar.log.
./scripts/sincronizar-estado.sh levantar
echo ""
docker compose ps
echo ""
echo "Disponible en: https://yo.jsnov.com:18178"

if [ "${1:-}" = "--pause" ]; then
  echo ""
  read -r -p "Pulsa Enter para cerrar..." _
fi
