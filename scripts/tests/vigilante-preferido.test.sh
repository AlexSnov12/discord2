#!/bin/sh
# Pruebas de infra/vigilante/servidor-preferido.sh (servidor AirVPN preferido con respaldo) sin Docker ni red:
# «docker» y «wget» son funciones falsas que responden con datos de prueba y apuntan cada llamada.
#
# Uso: sh scripts/tests/vigilante-preferido.test.sh   (también con busybox sh)
set -u

RAIZ="$(cd "$(dirname "$0")/../.." && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/d2-preferido.XXXXXX")"
trap 'rm -rf "${T}"' EXIT INT TERM

FALLOS=0
PASOS=0
ok() { PASOS=$((PASOS + 1)); printf '  OK    %s\n' "$1"; }
mal() { FALLOS=$((FALLOS + 1)); printf '  FALLO %s\n' "$1"; }
igual() { if [ "$2" = "$3" ]; then ok "$1"; else mal "$1 (esperado '$3', obtenido '$2')"; fi; }
titulo() { printf '\n== %s ==\n' "$1"; }

CLAVE="claveDePrueba_0123456789abcdefghijklmnop"

cat > "${T}/airvpn.json" <<'JSON'
{
    "servers": [
        {
            "public_name": "Guniibuu",
            "location": "Phoenix, Arizona",
            "ip_v4_in1": "198.51.100.67",
            "ip_v4_in2": "198.51.100.69",
            "ip_v4_in3": "198.51.100.70",
            "ip_v4_in4": "198.51.100.98",
            "health": "@@SALUD_AIRVPN@@"
        },
        {
            "public_name": "Khambalia",
            "location": "Phoenix, Arizona",
            "ip_v4_in1": "198.51.100.83",
            "ip_v4_in4": "198.51.100.130",
            "health": "ok"
        }
    ],
    "result": "ok"
}
JSON

# --- Dobles de prueba -------------------------------------------------------------------------
log() { printf '%s\n' "$*" >> "${T}/log"; }
gluetun_id() { echo "gid123"; }

SALUD=healthy            # salud de gluetun en Docker
NOMBRES='"names":["guniibuu"]'
ENTRADA=198.51.100.98    # IP de entrada del último «Connecting to»
SALUD_AIRVPN=ok
PERSONAS=0               # vacío = métricas caídas
PUT_RC=0

docker() {
  printf '%s\n' "$*" >> "${T}/docker"
  case "$1" in
    inspect) echo "${SALUD}" ;;
    logs) printf 'INFO [wireguard] Connecting to 203.0.113.1:1637\nINFO [wireguard] Connecting to %s:1637\n' "${ENTRADA}" ;;
    exec)
      case "$*" in
        *--method=PUT*)
          # El cuerpo es el argumento que sigue al script.
          shift 7
          printf '%s\n' "$1" >> "${T}/put"
          return "${PUT_RC}" ;;
        */v1/vpn/settings*) [ -n "${NOMBRES}" ] && echo "${NOMBRES}" ;;
        *airvpn*) sed "s/@@SALUD_AIRVPN@@/${SALUD_AIRVPN}/" "${T}/airvpn.json" ;;
        *metrics*)
          [ -n "${PERSONAS}" ] || return 1
          printf '# HELP x\nlivekit_participant_total{node_id="a",node_type="SERVER"} %s\n' "${PERSONAS}" ;;
      esac ;;
  esac
}
wget() { printf '%s\n' "$*" >> "${T}/wget"; }

reiniciar() {
  : > "${T}/docker"; : > "${T}/put"; : > "${T}/log"; : > "${T}/wget"
  PREF_MALO=0; PREF_OK_SEGUIDOS=0; PREF_PROXIMA=0; PREF_ULTIMO_CAMBIO=0; PREF_AVISO_LLAMADA=0
  SALUD=healthy; NOMBRES='"names":["guniibuu"]'; ENTRADA=198.51.100.98; SALUD_AIRVPN=ok; PERSONAS=0; PUT_RC=0
}
puts() { grep -c . "${T}/put" 2>/dev/null || true; }
ultimo_put() { tail -n 1 "${T}/put"; }

# shellcheck source=/dev/null
. "${RAIZ}/infra/vigilante/servidor-preferido.sh"

titulo "Configuración"
VPN_SERVIDOR_PREFERIDO=Guniibuu SERVER_NAMES=Guniibuu,Khambalia,Sheratan GLUETUN_CONTROL_API_KEY="" pref_config
igual "sin clave del servidor de control se desactiva" "$?" "1"
VPN_SERVIDOR_PREFERIDO="" GLUETUN_CONTROL_API_KEY="${CLAVE}" pref_config
igual "sin preferido se desactiva" "$?" "1"
VPN_SERVIDOR_PREFERIDO=Guniibuu SERVER_NAMES=Guniibuu GLUETUN_CONTROL_API_KEY="${CLAVE}" pref_config
igual "sin servidores de respaldo se desactiva" "$?" "1"
VPN_SERVIDOR_PREFERIDO="Guniibuu,Khambalia" SERVER_NAMES=Sheratan GLUETUN_CONTROL_API_KEY="${CLAVE}" pref_config
igual "el preferido debe ser uno solo" "$?" "1"

export VPN_SERVIDOR_PREFERIDO=Guniibuu SERVER_NAMES="Guniibuu, Khambalia,Sheratan" GLUETUN_CONTROL_API_KEY="${CLAVE}"
pref_config
igual "con todo, se activa" "$?" "0"
igual "el respaldo sale de SERVER_NAMES sin el preferido" "${PREF_RESPALDO}" "Khambalia,Sheratan"
igual "tiempos por defecto" "${VPN_RESPALDO_TRAS}/${VPN_PREFERIDO_COMPROBAR_CADA}/${VPN_PREFERIDO_ESPERA_MINIMA}" "180/300/1800"
igual "normaliza listas para compararlas" "$(pref_normalizar ' Sheratan,"guniibuu",KHAMBALIA,')" "guniibuu,khambalia,sheratan"

titulo "Respaldo cuando el preferido no conecta"
reiniciar
SALUD=unhealthy
pref_tick 1000; pref_tick 1060
igual "antes de VPN_RESPALDO_TRAS no cambia nada" "$(puts)" "0"
pref_tick 1120
igual "a los 180 s pasa al respaldo" "$(ultimo_put)" '{"provider":{"server_selection":{"names":["Khambalia","Sheratan"]}}}'
igual "anota la hora del cambio" "${PREF_ULTIMO_CAMBIO}" "1120"
grep -q "paso a los servidores de respaldo" "${T}/log" && ok "lo registra" || mal "lo registra"

reiniciar
SALUD=unhealthy; NOMBRES='"names":["khambalia","sheratan"]'
pref_tick 1000; pref_tick 1060; pref_tick 1120
igual "si tampoco conectan los de respaldo, vuelve a la lista completa" "$(ultimo_put)" \
  '{"provider":{"server_selection":{"names":["Guniibuu","Khambalia","Sheratan"]}}}'

reiniciar
SALUD=starting; NOMBRES='"names":["guniibuu","khambalia","sheratan"]'
pref_tick 1000; pref_tick 1060; pref_tick 1120; pref_tick 1180
igual "con la lista completa no toca nada (gluetun reparte solo)" "$(puts)" "0"

reiniciar
SALUD=unhealthy
pref_tick 1000; pref_tick 1060; SALUD=healthy; pref_tick 1120; SALUD=unhealthy; pref_tick 1180; pref_tick 1240
igual "un minuto sano reinicia la cuenta" "$(puts)" "0"

titulo "Vuelta al preferido"
reiniciar
NOMBRES='"names":["khambalia","sheratan"]'; ENTRADA=198.51.100.130
pref_tick 5000
igual "una sola comprobación buena no basta" "$(puts)" "0"
pref_tick 5060
igual "entre comprobaciones espera VPN_PREFERIDO_COMPROBAR_CADA" "$(grep -c airvpn "${T}/docker")" "1"
pref_tick 5300
igual "con dos comprobaciones buenas y sin llamadas vuelve" "$(ultimo_put)" \
  '{"provider":{"server_selection":{"names":["Guniibuu"]}}}'
grep -q "vuelvo a él" "${T}/log" && ok "lo registra" || mal "lo registra"

reiniciar
ENTRADA=198.51.100.130; PERSONAS=2
pref_tick 5000; pref_tick 5300; pref_tick 5600; pref_tick 5900
igual "con gente en llamada no vuelve" "$(puts)" "0"
igual "y lo dice una sola vez" "$(grep -c 'en llamada' "${T}/log")" "1"
PERSONAS=0; pref_tick 6200
igual "cuando termina la llamada, vuelve" "$(puts)" "1"

reiniciar
ENTRADA=198.51.100.130; PERSONAS=""
pref_tick 5000; pref_tick 5300; pref_tick 5600
igual "si no se pueden leer las métricas de LiveKit, no se arriesga" "$(puts)" "0"

reiniciar
ENTRADA=198.51.100.130; SALUD_AIRVPN=warning
pref_tick 5000; pref_tick 5300; pref_tick 5600
igual "si AirVPN no lo da por bueno, no vuelve" "$(puts)" "0"

reiniciar
ENTRADA=198.51.100.98; NOMBRES='"names":["guniibuu","khambalia","sheratan"]'
pref_tick 5000; pref_tick 5300; pref_tick 5600
igual "si ya está conectado al preferido (aunque con la lista completa), no reconecta" "$(puts)" "0"

reiniciar
ENTRADA=""
pref_tick 5000; pref_tick 5300
igual "sin saber a qué servidor está conectado, no hace nada" "$(puts)" "0"

titulo "Como mucho un cambio cada VPN_PREFERIDO_ESPERA_MINIMA"
reiniciar
SALUD=unhealthy
pref_tick 1000; pref_tick 1060; pref_tick 1120
NOMBRES='"names":["khambalia","sheratan"]'; ENTRADA=198.51.100.130; SALUD=healthy
t=1180
while [ "${t}" -lt 2920 ]; do pref_tick "${t}"; t=$((t + 60)); done
igual "no vuelve antes de 30 min desde el respaldo" "$(puts)" "1"
pref_tick 3000; pref_tick 3300
igual "pasados 30 min (y dos comprobaciones), vuelve" "$(ultimo_put)" '{"provider":{"server_selection":{"names":["Guniibuu"]}}}'

reiniciar
ENTRADA=198.51.100.130; PUT_RC=1
pref_tick 5000; pref_tick 5300
grep -q "no se pudo cambiar" "${T}/log" && ok "si el PUT falla, lo dice" || mal "si el PUT falla, lo dice"
pref_tick 5600; pref_tick 5900
igual "y no reintenta hasta pasada la espera mínima" "$(puts)" "1"

titulo "Secretos y avisos"
if grep -q "${CLAVE}" "${T}/docker"; then mal "la clave no va en la línea de órdenes de docker"; else ok "la clave no va en la línea de órdenes de docker"; fi
grep -q -- "-e GLUETUN_CONTROL_API_KEY gid123" "${T}/docker" && ok "la clave pasa como variable del exec" ||
  mal "la clave pasa como variable del exec"
igual "sin VIGILANTE_NTFY_URL no avisa por ntfy" "$(grep -c . "${T}/wget")" "0"

reiniciar
echo "tk_prueba" > "${T}/token"
VIGILANTE_NTFY_URL=http://ntfy:8080/alertas VIGILANTE_NTFY_TOKEN_FILE="${T}/token" pref_avisar "prueba de aviso"
grep -q "http://ntfy:8080/alertas" "${T}/wget" && ok "avisa al tema de ntfy" || mal "avisa al tema de ntfy"
grep -q "Authorization: Bearer tk_prueba" "${T}/wget" && ok "con el token del archivo" || mal "con el token del archivo"

titulo "Autenticación del servidor de control de gluetun (infra/gluetun/control-auth.sh)"
AUTH="${T}/control/config.toml"
salida="$(HTTP_CONTROL_SERVER_AUTH_CONFIG_FILEPATH="${AUTH}" GLUETUN_CONTROL_API_KEY="${CLAVE}" GLUETUN_ENTRYPOINT=true \
  sh "${RAIZ}/infra/gluetun/control-auth.sh")"
igual "con clave escribe el archivo" "$(test -f "${AUTH}" && echo si)" "si"
igual "solo legible por su dueño" "$(ls -l "${AUTH}" | cut -c1-10)" "-rw-------"
grep -q 'auth = "apikey"' "${AUTH}" && ok "las rutas piden la clave" || mal "las rutas piden la clave"
igual "solo las rutas del vigilante" "$(grep '^routes' "${AUTH}")" \
  'routes = ["GET /v1/vpn/status", "GET /v1/vpn/settings", "PUT /v1/vpn/settings", "GET /v1/publicip/ip"]'
case "${salida}" in *"${CLAVE}"*) mal "no imprime la clave" ;; *) ok "no imprime la clave" ;; esac
HTTP_CONTROL_SERVER_AUTH_CONFIG_FILEPATH="${AUTH}" GLUETUN_CONTROL_API_KEY="" GLUETUN_ENTRYPOINT=true \
  sh "${RAIZ}/infra/gluetun/control-auth.sh" >/dev/null
igual "sin clave lo borra (todo cerrado, como antes)" "$(test -f "${AUTH}" && echo si || echo no)" "no"
HTTP_CONTROL_SERVER_AUTH_CONFIG_FILEPATH="${AUTH}" GLUETUN_CONTROL_API_KEY="corta" GLUETUN_ENTRYPOINT=true \
  sh "${RAIZ}/infra/gluetun/control-auth.sh" >/dev/null
igual "con una clave no válida tampoco lo escribe (y gluetun arranca igual)" "$(test -f "${AUTH}" && echo si || echo no)" "no"

printf '\n%s pruebas, %s fallos\n' "$((PASOS + FALLOS))" "${FALLOS}"
[ "${FALLOS}" -eq 0 ]
