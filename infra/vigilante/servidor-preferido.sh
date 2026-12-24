# Servidor AirVPN preferido con respaldo. Lo carga infra/vigilante/vigilante.sh (con «.») y lo arranca en
# segundo plano con vigilar_servidor_preferido; usa sus funciones log y gluetun_id.
#
# gluetun no tiene prioridades entre servidores: con SERVER_NAMES=A,B,C elige uno al azar en cada conexión.
# Esto le da una preferencia sin recrear nada, cambiando su lista de servidores en caliente por su servidor de
# control (PUT /v1/vpn/settings, con la clave GLUETUN_CONTROL_API_KEY; ver infra/gluetun/control-auth.sh).
# Cada cambio reconecta el túnel: unos segundos sin red para todo lo que está tras gluetun, y otra IP pública
# (ddns la publica en ~1 min y vigilar_ip_vpn reinicia LiveKit).
#
#  - Respaldo: si gluetun lleva VPN_RESPALDO_TRAS s sin estar sano y su lista es solo el preferido, pasa a
#    los de respaldo. Si tampoco conecta con ellos, vuelve a la lista completa (gluetun reparte solo).
#  - Vuelta: cada VPN_PREFERIDO_COMPROBAR_CADA s, si no está conectado al preferido, mira su estado en la API
#    pública de AirVPN (a través del propio túnel, sin cortar nada). Vuelve a él cuando AirVPN lo da por bueno
#    en VPN_PREFERIDO_CONFIRMACIONES comprobaciones seguidas, no hay nadie en ninguna sala de LiveKit (métricas
#    de LiveKit) y han pasado VPN_PREFERIDO_ESPERA_MINIMA s desde el último cambio.
#  - Cada cambio (o fallo al cambiar) se avisa por ntfy si VIGILANTE_NTFY_URL está definida.
#
# Se desactiva solo (sin tocar nada) si falta VPN_SERVIDOR_PREFERIDO, GLUETUN_CONTROL_API_KEY o algún servidor
# de respaldo (VPN_SERVIDORES_RESPALDO o, si está vacía, el resto de SERVER_NAMES).

PREF_TICK=60
PREF_MALO=0
PREF_OK_SEGUIDOS=0
PREF_PROXIMA=0
PREF_ULTIMO_CAMBIO=0
PREF_AVISO_LLAMADA=0

# Lista separada por comas, en minúsculas, ordenada y sin vacíos ni repetidos (para comparar listas).
pref_normalizar() {
  printf '%s\n' "$1" | tr 'A-Z' 'a-z' | tr ',' '\n' | tr -d ' \t\r"[]' | grep -v '^$' | sort -u |
    tr '\n' ',' | sed 's/,$//'
}

# Lee y valida la configuración. Devuelve 1 (desactivado) si falta algo.
pref_config() {
  PREF="${VPN_SERVIDOR_PREFERIDO:-}"
  PREF_RESPALDO="${VPN_SERVIDORES_RESPALDO:-}"
  VPN_RESPALDO_TRAS="${VPN_RESPALDO_TRAS:-180}"
  VPN_PREFERIDO_COMPROBAR_CADA="${VPN_PREFERIDO_COMPROBAR_CADA:-300}"
  VPN_PREFERIDO_ESPERA_MINIMA="${VPN_PREFERIDO_ESPERA_MINIMA:-1800}"
  VPN_PREFERIDO_CONFIRMACIONES="${VPN_PREFERIDO_CONFIRMACIONES:-2}"
  VPN_PREFERIDO_ESTADO_URL="${VPN_PREFERIDO_ESTADO_URL:-https://airvpn.org/api/status/}"
  VPN_PREFERIDO_METRICAS_URL="${VPN_PREFERIDO_METRICAS_URL:-http://127.0.0.1:6789/metrics}"
  if [ -z "${PREF}" ]; then
    log "servidor preferido: desactivado (VPN_SERVIDOR_PREFERIDO vacío)"
    return 1
  fi
  if ! printf '%s' "${PREF}" | grep -Eq '^[A-Za-z0-9]+$'; then
    log "servidor preferido: desactivado (VPN_SERVIDOR_PREFERIDO debe ser un solo nombre de servidor)"
    return 1
  fi
  if [ -z "${GLUETUN_CONTROL_API_KEY:-}" ]; then
    log "servidor preferido: desactivado (falta GLUETUN_CONTROL_API_KEY para el servidor de control de gluetun)"
    return 1
  fi
  if [ -z "${PREF_RESPALDO}" ]; then
    PREF_RESPALDO="$(printf '%s\n' "${SERVER_NAMES:-}" | tr ',' '\n' | tr -d ' \t\r' |
      grep -v '^$' | grep -ixv "${PREF}" | tr '\n' ',' | sed 's/,$//')"
  fi
  PREF_RESPALDO="$(printf '%s\n' "${PREF_RESPALDO}" | tr ',' '\n' | tr -d ' \t\r' | grep -v '^$' |
    grep -ixv "${PREF}" | tr '\n' ',' | sed 's/,$//')"
  if [ -z "${PREF_RESPALDO}" ] || ! printf '%s' "${PREF_RESPALDO}" | grep -Eq '^[A-Za-z0-9]+(,[A-Za-z0-9]+)*$'; then
    log "servidor preferido: desactivado (sin servidores de respaldo válidos: VPN_SERVIDORES_RESPALDO o SERVER_NAMES)"
    return 1
  fi
  for n in "${VPN_RESPALDO_TRAS}" "${VPN_PREFERIDO_COMPROBAR_CADA}" "${VPN_PREFERIDO_ESPERA_MINIMA}" \
    "${VPN_PREFERIDO_CONFIRMACIONES}"; do
    case "${n}" in '' | *[!0-9]*)
      log "servidor preferido: desactivado (tiempos y confirmaciones deben ser enteros)"
      return 1 ;;
    esac
  done
  PREF_TODOS="${PREF},${PREF_RESPALDO}"
  return 0
}

# GET al servidor de control de gluetun. La clave viaja como variable de entorno del exec (no en la línea de
# órdenes) y la respuesta se filtra DENTRO de gluetun con el patrón $2: los ajustes completos incluyen la
# clave WireGuard y nunca salen del contenedor.
pref_control_get() {
  docker exec -e GLUETUN_CONTROL_API_KEY "$1" sh -c \
    'wget -q -T 5 -O - --header "X-API-Key: ${GLUETUN_CONTROL_API_KEY}" "http://127.0.0.1:8000$0" | grep -o "$1"' \
    "$2" "$3" 2>/dev/null
}

# Lista de servidores que gluetun tiene configurada ahora (normalizada), o falla.
pref_nombres() {
  crudo="$(pref_control_get "$1" /v1/vpn/settings '"names":\[[^]]*\]')" || return 1
  [ -n "${crudo}" ] || return 1
  pref_normalizar "${crudo#*:}"
}

# Cambia la lista de servidores de gluetun ($2, separada por comas). Reconecta el túnel.
pref_put_nombres() {
  cuerpo="$(printf '%s' "$2" | sed 's/[^,][^,]*/"&"/g')"
  cuerpo="{\"provider\":{\"server_selection\":{\"names\":[${cuerpo}]}}}"
  docker exec -e GLUETUN_CONTROL_API_KEY "$1" sh -c \
    'wget -q -T 20 -O /dev/null --method=PUT --body-data="$0" --header "Content-Type: application/json" --header "X-API-Key: ${GLUETUN_CONTROL_API_KEY}" http://127.0.0.1:8000/v1/vpn/settings' \
    "${cuerpo}" >/dev/null 2>&1
}

# IP de entrada del servidor al que conectó gluetun por última vez (su log «Connecting to IP:puerto»).
pref_ip_entrada() {
  docker logs "$1" 2>&1 | grep -o 'Connecting to [0-9.]*' | tail -n 1 | sed 's/Connecting to //'
}

# Línea del servidor preferido en la API de estado de AirVPN (pedida por el túnel), o vacío.
pref_estado_airvpn() {
  docker exec "$1" wget -q -T 15 -O - "${VPN_PREFERIDO_ESTADO_URL}" 2>/dev/null | tr -d ' \t\r\n' |
    tr '}' '\n' | grep -i "\"public_name\":\"${PREF}\"" | head -n 1
}

# Personas conectadas a LiveKit (todas las salas), o vacío si no se pudo leer.
pref_participantes() {
  metricas="$(docker exec "$1" wget -q -T 5 -O - "${VPN_PREFERIDO_METRICAS_URL}" 2>/dev/null)" || return 0
  printf '%s\n' "${metricas}" | grep -q '^livekit_participant_total' || return 0
  printf '%s\n' "${metricas}" | awk '/^livekit_participant_total[{ ]/ { s += $NF } END { printf "%d\n", s }'
}

# Aviso por ntfy (opcional). Título en ASCII: las cabeceras HTTP no llevan bien los acentos.
pref_avisar() {
  log "$1"
  [ -n "${VIGILANTE_NTFY_URL:-}" ] || return 0
  token=""
  if [ -n "${VIGILANTE_NTFY_TOKEN_FILE:-}" ] && [ -r "${VIGILANTE_NTFY_TOKEN_FILE}" ]; then
    token="$(tr -d ' \t\r\n' < "${VIGILANTE_NTFY_TOKEN_FILE}")"
  fi
  if [ -n "${token}" ]; then
    wget -q -T 10 -O /dev/null --header "Title: Discord 2: servidor VPN" --header "Tags: globe_with_meridians" \
      --header "Authorization: Bearer ${token}" --post-data "$1" "${VIGILANTE_NTFY_URL}" >/dev/null 2>&1 ||
      log "no se pudo avisar por ntfy"
  else
    wget -q -T 10 -O /dev/null --header "Title: Discord 2: servidor VPN" --header "Tags: globe_with_meridians" \
      --post-data "$1" "${VIGILANTE_NTFY_URL}" >/dev/null 2>&1 || log "no se pudo avisar por ntfy"
  fi
}

pref_cambiar() { # gid lista ahora mensaje
  PREF_ULTIMO_CAMBIO="$3"
  PREF_OK_SEGUIDOS=0
  if pref_put_nombres "$1" "$2"; then
    pref_avisar "$4 (servidores: $2)"
  else
    pref_avisar "no se pudo cambiar a $2 por el servidor de control de gluetun; se reintentará más tarde"
  fi
}

# Una vuelta (cada PREF_TICK s). $1 = hora actual en segundos (se pasa para poder probarla).
pref_tick() {
  ahora="$1"
  gid="$(gluetun_id)"
  [ -n "${gid}" ] || return 0
  salud="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "${gid}" 2>/dev/null)"

  if [ "${salud}" != "healthy" ]; then
    PREF_MALO=$((PREF_MALO + PREF_TICK))
    PREF_OK_SEGUIDOS=0
    [ "${PREF_MALO}" -ge "${VPN_RESPALDO_TRAS}" ] || return 0
    PREF_MALO=0
    # El servidor de control responde aunque el túnel esté caído.
    nombres="$(pref_nombres "${gid}")" || { log "gluetun sin conexión y su servidor de control no responde"; return 0; }
    if [ "${nombres}" = "$(pref_normalizar "${PREF}")" ]; then
      pref_cambiar "${gid}" "${PREF_RESPALDO}" "${ahora}" \
        "${PREF} no conecta desde hace ${VPN_RESPALDO_TRAS} s: paso a los servidores de respaldo"
    elif [ "${nombres}" = "$(pref_normalizar "${PREF_RESPALDO}")" ]; then
      pref_cambiar "${gid}" "${PREF_TODOS}" "${ahora}" \
        "tampoco conectan los de respaldo: gluetun vuelve a elegir entre todos"
    fi
    return 0
  fi

  PREF_MALO=0
  [ "${ahora}" -ge "${PREF_PROXIMA}" ] || return 0
  PREF_PROXIMA=$((ahora + VPN_PREFERIDO_COMPROBAR_CADA))

  entrada="$(pref_ip_entrada "${gid}")"
  [ -n "${entrada}" ] || return 0
  estado="$(pref_estado_airvpn "${gid}")"
  if [ -z "${estado}" ]; then
    log "no se pudo leer el estado de ${PREF} en AirVPN"
    return 0
  fi
  # ¿Ya está en el preferido? (su IP de entrada es una de las suyas)
  if printf '%s' "${estado}" | grep -q "\"ip_v4_in[0-9]*\":\"${entrada}\""; then
    PREF_OK_SEGUIDOS=0
    return 0
  fi
  [ $((ahora - PREF_ULTIMO_CAMBIO)) -ge "${VPN_PREFERIDO_ESPERA_MINIMA}" ] || return 0
  if ! printf '%s' "${estado}" | grep -q '"health":"ok"'; then
    PREF_OK_SEGUIDOS=0
    return 0
  fi
  PREF_OK_SEGUIDOS=$((PREF_OK_SEGUIDOS + 1))
  [ "${PREF_OK_SEGUIDOS}" -ge "${VPN_PREFERIDO_CONFIRMACIONES}" ] || return 0

  personas="$(pref_participantes "${gid}")"
  if [ -z "${personas}" ] || [ "${personas}" -gt 0 ]; then
    # Un solo mensaje por tanda de espera, no uno cada comprobación.
    if [ "${PREF_AVISO_LLAMADA}" = 0 ]; then
      PREF_AVISO_LLAMADA=1
      if [ -z "${personas}" ]; then
        log "${PREF} vuelve a estar bien, pero no se pudo saber si hay llamadas en LiveKit: espero"
      else
        log "${PREF} vuelve a estar bien, pero hay ${personas} persona(s) en llamada: espero a que terminen"
      fi
    fi
    return 0
  fi
  PREF_AVISO_LLAMADA=0
  pref_cambiar "${gid}" "${PREF}" "${ahora}" "${PREF} vuelve a estar bien y no hay llamadas: vuelvo a él"
}

vigilar_servidor_preferido() {
  pref_config || return 0
  log "servidor preferido: ${PREF}; respaldo: ${PREF_RESPALDO} (tras ${VPN_RESPALDO_TRAS} s sin conexión);" \
    "comprueba la vuelta cada ${VPN_PREFERIDO_COMPROBAR_CADA} s, como mucho un cambio cada ${VPN_PREFERIDO_ESPERA_MINIMA} s"
  while true; do
    sleep "${PREF_TICK}"
    pref_tick "$(date +%s)"
  done
}
