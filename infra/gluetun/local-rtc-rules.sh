#!/bin/sh
# Genera /iptables/post-rules.txt (gluetun lo aplica cada vez que monta su firewall) y arranca gluetun
# (a través de infra/gluetun/control-auth.sh, que antes escribe la autenticación de su servidor de control).
#
# LiveKit solo escucha su puerto RTC en la IP de tun0 (infra/livekit/livekit.yaml), así que lo que
# entra por eth0 (el puerto que Docker publica en 127.0.0.1 del host) no tiene socket que lo reciba.
# Estas reglas redirigen eth0:<puerto RTC> a <IP de tun0>:<puerto RTC>, para que el AppImage del mismo
# PC pueda publicar en local (candidato ICE 127.0.0.1) sin pasar por la VPN. Desde internet no cambia
# nada: LiveKit sigue anunciando solo la IP de AirVPN. Ver docs/historico/propuesta-publicar-local.md.
set -eu

port="${AIRVPN_PORT_LIVEKIT:-}"
# WIREGUARD_ADDRESSES puede traer varias direcciones separadas por comas; usamos la primera IPv4.
tun_ip="$(printf '%s' "${WIREGUARD_ADDRESSES:-}" | tr ',' '\n' | sed 's/[[:space:]]//g; s#/.*##' | grep -m1 -E '^[0-9]+(\.[0-9]+){3}$' || true)"

mkdir -p /iptables
if [ -n "$port" ] && [ -n "$tun_ip" ] && [ "${DISCORD2_LOCAL_RTC:-1}" != "0" ]; then
  cat > /iptables/post-rules.txt <<RULES
iptables -t nat -A PREROUTING -i eth0 -p udp --dport $port -j DNAT --to-destination $tun_ip:$port
iptables -t nat -A PREROUTING -i eth0 -p tcp --dport $port -j DNAT --to-destination $tun_ip:$port
iptables -A INPUT -i eth0 -d $tun_ip -p udp --dport $port -j ACCEPT
iptables -A INPUT -i eth0 -d $tun_ip -p tcp --dport $port -j ACCEPT
RULES
  echo "local-rtc-rules: eth0:$port -> $tun_ip:$port"
else
  rm -f /iptables/post-rules.txt
  echo "local-rtc-rules: desactivado (puerto='$port' ip='$tun_ip')"
fi

# control-auth.sh termina arrancando gluetun; sin él montado (compose antiguo), se arranca directamente.
if [ -f /control-auth.sh ]; then
  exec /bin/sh /control-auth.sh "$@"
fi
exec /gluetun-entrypoint "$@"
