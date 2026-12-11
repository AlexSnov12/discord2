#!/usr/bin/env bash
# Diagnóstico rápido del servidor de Discord 2 (sin cambiar nada):
# servicios del sistema, contenedores, web, túnel VPN, versiones publicadas y recursos.
#   scripts/estado-servidor.sh            resumen
#   scripts/estado-servidor.sh --logs     añade las últimas líneas con error de cada contenedor
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RELEASES_DIR="${RELEASES_DIR:-/mnt/media/Discord2}"
URL="${DISCORD2_URL:-https://disc2.duckdns.org:18178}"
LOGS=0; [ "${1:-}" = "--logs" ] && LOGS=1

titulo() { printf '\n== %s\n' "$*"; }

titulo "Servicios del sistema"
for s in docker firewalld tailscaled; do
  printf '%-11s %s\n' "$s" "$(systemctl is-active "$s" 2>/dev/null)"
done
systemctl show tailscaled -p Environment 2>/dev/null | grep -q TS_DEBUG_FIREWALL_MODE=iptables \
  && echo "tailscale en modo iptables (bien)" || echo "AVISO: tailscale sin TS_DEBUG_FIREWALL_MODE=iptables"

titulo "Contenedores"
if docker info >/dev/null 2>&1; then
  docker ps -a --filter name=discord2- --format '{{.Names}}\t{{.Status}}' | sort | column -t -s $'\t'
  docker stats --no-stream --format '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}' \
    $(docker ps -q --filter name=discord2-) 2>/dev/null | column -t -s $'\t'
else
  echo "Docker no responde (ver memoria: receta Tailscale/firewalld)"
fi

titulo "Web"
printf 'Página: %s\n' "$(curl -sk -o /dev/null -w '%{http_code} en %{time_total}s' "${URL}/")"
printf 'API:    %s\n' "$(curl -sk -o /dev/null -w '%{http_code}' "${URL}/api/brand")"

titulo "Túnel VPN (gluetun)"
if docker exec discord2-gluetun true 2>/dev/null; then
  docker exec discord2-gluetun sh -c "awk '/tun0/{printf \"tun0: recibido %.1f MB, enviado %.1f MB\n\", \$2/1048576, \$10/1048576}' /proc/net/dev"
  echo "IP pública: $(docker exec discord2-gluetun cat /tmp/gluetun/ip 2>/dev/null || echo desconocida)"
fi

titulo "Versiones"
echo "main:     $(git -C "${ROOT_DIR}" describe --tags --always main 2>/dev/null) ($(node -p "require('${ROOT_DIR}/desktop/package.json').version"))"
echo "GitHub:   $(git -C "${ROOT_DIR}" describe --tags --always origin/main 2>/dev/null)"
echo "Linux:    $(sed -n 's/^version: //p' "${RELEASES_DIR}/latest-linux.yml" 2>/dev/null)"
echo "Windows:  $(sed -n 's/^version: //p' "${RELEASES_DIR}/latest.yml" 2>/dev/null)"

titulo "Recursos"
uptime
free -h | sed -n '1,3p'
df -h / /mnt/media 2>/dev/null | sed 1d
for d in /sys/class/drm/card*/device/gpu_busy_percent; do
  [ -e "$d" ] && echo "GPU ocupada: $(cat "$d") %"
done

if [ "${LOGS}" -eq 1 ]; then
  for c in $(docker ps --format '{{.Names}}' --filter name=discord2-); do
    titulo "Errores recientes: ${c}"
    docker logs --since 1h "$c" 2>&1 | grep -iE 'error|fatal|panic|fail' | tail -5
  done
fi
