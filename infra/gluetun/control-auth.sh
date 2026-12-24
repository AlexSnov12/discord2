#!/bin/sh
# Escribe la autenticación del servidor de control de gluetun (puerto 8000) y arranca gluetun.
# Lo llama infra/gluetun/local-rtc-rules.sh (entrypoint del servicio gluetun) justo antes de arrancar.
#
# Sin GLUETUN_CONTROL_API_KEY no escribe nada: todas las rutas del servidor de control siguen cerradas (401),
# como antes. Con ella, SOLO las rutas que usa el vigilante para elegir servidor
# (infra/vigilante/servidor-preferido.sh) aceptan esa clave en la cabecera X-API-Key; el resto sigue cerrado.
# La clave hace falta porque todos los contenedores de la red de gluetun alcanzan 127.0.0.1:8000: sin ella,
# cualquiera de ellos podría cambiar el servidor VPN.
#
# El archivo va fuera del volumen /gluetun (en un tmpfs del contenedor), así que no sobrevive a la clave:
# quitarla del .env y recrear gluetun vuelve a cerrarlo todo.
set -eu

archivo="${HTTP_CONTROL_SERVER_AUTH_CONFIG_FILEPATH:-/gluetun/auth/config.toml}"
clave="${GLUETUN_CONTROL_API_KEY:-}"

if [ -z "${clave}" ]; then
  rm -f "${archivo}"
  echo "control-auth: sin GLUETUN_CONTROL_API_KEY (servidor de control cerrado; el vigilante no elige servidor)"
elif ! printf '%s' "${clave}" | grep -Eq '^[A-Za-z0-9_-]{32,128}$'; then
  # No se bloquea la VPN por esto: se arranca con el servidor de control cerrado y se avisa.
  rm -f "${archivo}"
  echo "control-auth: GLUETUN_CONTROL_API_KEY no válida (32-128 caracteres [A-Za-z0-9_-]); servidor de control cerrado"
else
  mkdir -p "$(dirname "${archivo}")"
  umask 077
  cat > "${archivo}" <<TOML
# Generado por infra/gluetun/control-auth.sh: rutas que usa el vigilante (servidor VPN preferido).
[[roles]]
name = "vigilante"
routes = ["GET /v1/vpn/status", "GET /v1/vpn/settings", "PUT /v1/vpn/settings", "GET /v1/publicip/ip"]
auth = "apikey"
apikey = "${clave}"
TOML
  echo "control-auth: servidor de control con clave para el vigilante (${archivo})"
fi

exec "${GLUETUN_ENTRYPOINT:-/gluetun-entrypoint}" "$@"
