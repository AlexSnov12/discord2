#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"

echo "Iniciando Discord 2..."
docker compose up -d
echo ""
docker compose ps
echo ""
echo "Disponible en: https://disc2.duckdns.org:18178"

if [ "${1:-}" = "--pause" ]; then
  echo ""
  read -r -p "Pulsa Enter para cerrar..." _
fi
