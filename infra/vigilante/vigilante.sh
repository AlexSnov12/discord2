#!/bin/sh
# Vigilante de gluetun (servicio `vigilante` de docker-compose.yml).
#
# caddy, livekit, neko, backend, frontend y ddns comparten la red de gluetun
# (network_mode: service:gluetun). Si Docker reinicia gluetun por su cuenta (crash, healthcheck,
# reinicio del daemon), esos contenedores pierden la red y salen con código 128. Su política
# `restart` no los recupera, porque intenta arrancarlos mientras gluetun aún no está, y
# `depends_on.restart` solo actúa cuando el reinicio lo hace Compose. Resultado: web caída
# hasta lanzar scripts/iniciar.sh a mano.
#
# Con `docker restart gluetun` pasa algo peor: siguen «running» pero dentro del espacio de red
# viejo, sin conexión.
#
# Este script escucha los eventos de Docker. Cada vez que gluetun vuelve a estar «healthy»
# (y una vez al arrancar), arranca o reinicia los contenedores del proyecto que usan su red y
# arrancaron antes que el gluetun actual. Un contenedor que se pare a mano se queda parado
# hasta el siguiente reinicio de gluetun.
#
# Además, cada minuto compara la IP pública de la VPN (la que gluetun escribe en /tmp/gluetun/ip)
# con la que LiveKit anuncia a los clientes. gluetun puede reconectar a otro servidor de AirVPN sin
# reiniciarse (corte de red, fallo de su comprobación) y cambiar de IP; LiveKit solo la detecta al
# arrancar, así que seguiría anunciando la vieja y las llamadas no conectarían («could not establish
# pc connection»). Si cambia, reinicia solo LiveKit.
#
# Y, si se configura, mantiene a gluetun en un servidor AirVPN preferido con respaldo
# (infra/vigilante/servidor-preferido.sh).
set -u

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) [vigilante] $*"; }

SELF="$(hostname)"
PROJECT="${COMPOSE_PROJECT:-}"
if [ -z "${PROJECT}" ]; then
  PROJECT="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "${SELF}" 2>/dev/null || true)"
fi
if [ -z "${PROJECT}" ]; then
  log "no se pudo saber el proyecto de Compose; define COMPOSE_PROJECT"
  exit 1
fi

gluetun_id() {
  docker ps -aq --no-trunc \
    --filter "label=com.docker.compose.project=${PROJECT}" \
    --filter "label=com.docker.compose.service=gluetun" | head -n 1
}

# Segundos exactos de un timestamp de Docker (2026-12-09T19:22:21.123Z -> 2026-12-09T19:22:21):
# ancho fijo, así que se comparan como texto.
secs() { echo "$1" | cut -c1-19; }

# Arranca (o reinicia) los contenedores que usan la red de gluetun y arrancaron antes que el
# gluetun actual: están parados, o siguen «running» pero dentro del espacio de red viejo, sin
# conexión. Solo actúa si gluetun está sano.
revive() {
  gid="$(gluetun_id)"
  [ -n "${gid}" ] || return 0
  health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "${gid}" 2>/dev/null)"
  [ "${health}" = "healthy" ] || return 0
  gstart="$(secs "$(docker inspect -f '{{.State.StartedAt}}' "${gid}")")"
  for c in $(docker ps -aq --no-trunc --filter "label=com.docker.compose.project=${PROJECT}"); do
    [ "${c}" = "${gid}" ] && continue
    mode="$(docker inspect -f '{{.HostConfig.NetworkMode}}' "${c}" 2>/dev/null)"
    [ "${mode}" = "container:${gid}" ] || continue
    state="$(docker inspect -f '{{.State.Status}}' "${c}")"
    cstart="$(secs "$(docker inspect -f '{{.State.StartedAt}}' "${c}")")"
    name="$(docker inspect -f '{{.Name}}' "${c}")"
    name="${name#/}"
    if [ "${state}" = "running" ]; then
      # Arrancó después que gluetun: comparte su red actual, está bien.
      [ "${cstart}" \> "${gstart}" ] && continue
      log "${name} sigue en la red vieja de gluetun: reiniciándolo"
      docker restart "${c}" >/dev/null 2>&1 || log "no se pudo reiniciar ${name}; ejecuta scripts/iniciar.sh"
    elif [ "${state}" = "exited" ] || [ "${state}" = "created" ]; then
      log "gluetun está sano y ${name} estaba parado: arrancándolo"
      docker start "${c}" >/dev/null 2>&1 || log "no se pudo arrancar ${name}; ejecuta scripts/iniciar.sh"
    fi
  done
}

# Tras un reinicio, los dependientes pueden tardar en salir (sus propios reintentos): repite unas veces.
revive_with_retries() {
  for wait in 0 10 20 30; do
    sleep "${wait}"
    revive
  done
}

service_id() {
  docker ps -q --no-trunc \
    --filter "label=com.docker.compose.project=${PROJECT}" \
    --filter "label=com.docker.compose.service=$1" | head -n 1
}

# IP pública actual de la VPN, o vacío si gluetun no está sano o aún no la sabe.
vpn_ip() {
  gid="$(gluetun_id)"
  [ -n "${gid}" ] || return 0
  health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "${gid}" 2>/dev/null)"
  [ "${health}" = "healthy" ] || return 0
  docker exec "${gid}" cat /tmp/gluetun/ip 2>/dev/null | tr -d ' \r\n' | grep -E '^[0-9a-fA-F.:]+$' || true
}

# IP que anunció LiveKit al arrancar (línea «starting LiveKit server» de su log), o vacío.
livekit_ip() {
  docker logs "$1" 2>&1 | grep 'starting LiveKit server' | tail -n 1 |
    sed -n 's/.*"nodeIP": "\([^"]*\)".*/\1/p'
}

# Cada minuto: si la IP de la VPN ya no es la que anuncia LiveKit, lo reinicia.
watch_vpn_ip() {
  announced=""
  announced_for=""
  last_restart=0
  last_target=""
  while true; do
    sleep 60
    lk="$(service_id livekit)"
    [ -n "${lk}" ] || continue
    current="$(vpn_ip)"
    [ -n "${current}" ] || continue
    # Al arrancar LiveKit (o al cambiar de contenedor) se lee lo que anunció; si su log ya rotó,
    # se da por buena la IP actual.
    if [ "${announced_for}" != "${lk}:$(docker inspect -f '{{.State.StartedAt}}' "${lk}" 2>/dev/null)" ]; then
      announced_for="${lk}:$(docker inspect -f '{{.State.StartedAt}}' "${lk}" 2>/dev/null)"
      announced="$(livekit_ip "${lk}")"
      [ -n "${announced}" ] || announced="${current}"
    fi
    [ "${current}" = "${announced}" ] && continue
    # Como mucho un reinicio cada 10 min por la misma IP, por si LiveKit sigue anunciando otra tras
    # reiniciarlo. Una IP nueva (otro cambio de servidor) sí reinicia enseguida.
    now="$(date +%s)"
    if [ "${current}" = "${last_target}" ] && [ $((now - last_restart)) -lt 600 ]; then
      continue
    fi
    last_restart="${now}"
    last_target="${current}"
    log "la IP de la VPN cambió (${announced} -> ${current}): reiniciando LiveKit para que anuncie la nueva"
    if docker restart "${lk}" >/dev/null 2>&1; then
      announced=""
      announced_for=""
    else
      log "no se pudo reiniciar LiveKit; ejecuta scripts/iniciar.sh"
    fi
  done
}

log "vigilando gluetun del proyecto ${PROJECT}"
revive_with_retries &
watch_vpn_ip &
if [ -f /servidor-preferido.sh ]; then
  . /servidor-preferido.sh
  vigilar_servidor_preferido &
fi

while true; do
  docker events \
    --filter "type=container" \
    --filter "label=com.docker.compose.project=${PROJECT}" \
    --filter "label=com.docker.compose.service=gluetun" \
    --filter "event=health_status" \
    --format '{{.Action}}' |
    while read -r action; do
      if [ "${action}" = "health_status: healthy" ]; then
        log "gluetun vuelve a estar sano"
        revive_with_retries
      fi
    done
  log "se cortó el flujo de eventos de Docker; reintentando en 5 s"
  sleep 5
done
