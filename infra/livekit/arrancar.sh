#!/bin/sh
# Arranque de LiveKit con los webhooks hacia el backend (registros de diagnóstico, docs/registros-diagnostico.md).
#
# LiveKit no sustituye variables dentro de su YAML y su `webhook.api_key` tiene que ser el nombre de la clave
# (la de LIVEKIT_KEYS), que no va escrita en el repo. Este script copia la configuración montada (la que diga
# `--config`), le añade el bloque `webhook` con LIVEKIT_WEBHOOK_KEY y LIVEKIT_WEBHOOK_URL y arranca LiveKit con
# esa copia y el resto de argumentos tal cual. Sin esas variables, o si no son válidas, o si la configuración ya
# trae su propio `webhook:`, arranca con la configuración original: un webhook nunca deja la voz sin servidor.
#
# Variables para las pruebas: LIVEKIT_BIN (por defecto /livekit-server) y LIVEKIT_CONFIG_COPY (/tmp/livekit.yaml).
set -eu

BIN="${LIVEKIT_BIN:-/livekit-server}"
COPY="${LIVEKIT_CONFIG_COPY:-/tmp/livekit.yaml}"
KEY="${LIVEKIT_WEBHOOK_KEY:-}"
URL="${LIVEKIT_WEBHOOK_URL:-}"

# La configuración que se pasó con --config.
CONF=""
prev=""
for a in "$@"; do
  [ "$prev" = "--config" ] && CONF="$a"
  prev="$a"
done

valid() {
  case "$KEY" in '' | *[!A-Za-z0-9_.-]*) return 1 ;; esac
  case "$URL" in http://* | https://*) ;; *) return 1 ;; esac
  case "$URL" in *[!A-Za-z0-9:/._~%?=\&-]*) return 1 ;; esac
  [ -n "$CONF" ] && [ -r "$CONF" ] || return 1
  ! grep -q '^webhook:' "$CONF"
}

if [ -z "$KEY$URL" ]; then
  exec "$BIN" "$@"
fi
if ! valid; then
  echo "arrancar.sh: sin webhooks (LIVEKIT_WEBHOOK_KEY/URL no válidas, sin --config legible o la configuración ya trae webhook:)" >&2
  exec "$BIN" "$@"
fi

cp "$CONF" "$COPY"
printf '\n# Añadido por arrancar.sh (registros de diagnóstico)\nwebhook:\n  api_key: "%s"\n  urls:\n    - "%s"\n' "$KEY" "$URL" >> "$COPY"

# Los mismos argumentos, con la copia en lugar de la configuración original.
swap=0
for a in "$@"; do
  shift
  if [ "$swap" = 1 ]; then
    set -- "$@" "$COPY"
    swap=0
    continue
  fi
  [ "$a" = "--config" ] && swap=1
  set -- "$@" "$a"
done
exec "$BIN" "$@"
