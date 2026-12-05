#!/bin/sh
# Mantiene el registro A de DuckDNS apuntando a la IP pública de salida de la VPN.
#
# Corre dentro de la red de gluetun (network_mode: service:gluetun), así que la IP
# que ven los servicios externos es la del servidor AirVPN actual. Cada
# DUCKDNS_INTERVAL segundos compara esa IP con la que publica el DNS autoritativo
# de DuckDNS y solo llama a la API de actualización si son distintas.
#
# Variables: DUCKDNS_DOMAIN (p. ej. disc2.duckdns.org o disc2), DUCKDNS_TOKEN,
# DUCKDNS_INTERVAL (opcional, 300 por defecto), DUCKDNS_DRY_RUN=1 (no llama a la API).
# El token nunca se imprime.

set -u

: "${DUCKDNS_DOMAIN:?DUCKDNS_DOMAIN no definido}"
: "${DUCKDNS_TOKEN:?DUCKDNS_TOKEN no definido}"
INTERVAL="${DUCKDNS_INTERVAL:-300}"
DRY_RUN="${DUCKDNS_DRY_RUN:-0}"

SUBDOMAIN="${DUCKDNS_DOMAIN%.duckdns.org}"
FQDN="${SUBDOMAIN}.duckdns.org"

log() { echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') [duckdns] $*"; }

is_ipv4() {
  echo "$1" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$'
}

public_ip() {
  for url in https://api.ipify.org https://ipv4.icanhazip.com https://ifconfig.co/ip; do
    ip="$(curl -4 -fsS -m 10 "$url" 2>/dev/null | tr -d '[:space:]')"
    if is_ipv4 "$ip"; then
      echo "$ip"
      return 0
    fi
  done
  return 1
}

# Consulta directamente a los NS de DuckDNS para evitar cachés intermedias.
dns_ip() {
  for ns in ns1.duckdns.org ns2.duckdns.org ns3.duckdns.org; do
    ip="$(nslookup "$FQDN" "$ns" 2>/dev/null | awk '/^Address/ && $2 !~ /:53$/ && $2 !~ /#53$/ {print $2}' | tail -n1)"
    if is_ipv4 "$ip"; then
      echo "$ip"
      return 0
    fi
  done
  return 1
}

update_duckdns() {
  # El token va por stdin (config de curl) para que no aparezca en la línea de comandos ni en logs.
  printf 'url = "https://www.duckdns.org/update?domains=%s&token=%s&ip=%s"\n' \
    "$SUBDOMAIN" "$DUCKDNS_TOKEN" "$1" | curl -fsS -m 20 -K - 2>/dev/null
}

log "vigilando $FQDN cada ${INTERVAL}s$( [ "$DRY_RUN" = 1 ] && echo ' (modo prueba, sin llamar a la API)')"
last_logged=""

while :; do
  if ! current="$(public_ip)"; then
    log "no se pudo obtener la IP pública (¿VPN caída?); reintento en ${INTERVAL}s"
  else
    published="$(dns_ip || echo desconocida)"
    if [ "$current" = "$published" ]; then
      if [ "$current" != "$last_logged" ]; then
        log "IP pública $current coincide con el DNS; nada que hacer"
        last_logged="$current"
      fi
    elif [ "$DRY_RUN" = 1 ]; then
      log "IP pública $current != DNS $published; (modo prueba) se habría actualizado"
    else
      result="$(update_duckdns "$current")"
      if [ "$result" = "OK" ]; then
        log "actualizado $FQDN: $published -> $current"
        last_logged="$current"
      else
        log "fallo al actualizar DuckDNS (respuesta: ${result:-sin respuesta}); reintento en ${INTERVAL}s"
      fi
    fi
  fi
  sleep "$INTERVAL"
done
