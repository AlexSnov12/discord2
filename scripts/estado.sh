#!/usr/bin/env bash
set -e
cd "$(dirname "$0")/.."

docker compose ps
echo ""
echo "IP pública VPN actual:"
docker logs discord2-gluetun 2>/dev/null | grep -i "Public IP address" | tail -n 1 || echo "(gluetun no está corriendo)"
