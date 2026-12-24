#!/usr/bin/env bash
# Prueba del modo autoalojado (instalar.sh / infra/autoalojado/) sin arrancar nada:
#   1. tests del generador (node --test),
#   2. el bloque (discord2) de los dos Caddyfile es idéntico y la API de administración va por socket unix,
#   3. para varios escenarios: el asistente (modo sin ventana) escribe un .env en una carpeta temporal,
#      `docker compose config` lo acepta con sus capas, el entorno del backend que sale de ahí pasa
#      loadConfig() de backend/src/config.ts y, si está la imagen, Caddy valida su Caddyfile.
# No toca el .env real ni el stack en marcha: solo lee la configuración con --env-file temporal.
#
# Uso: scripts/tests/autoalojado.test.sh   (necesita docker, node 22 y backend/node_modules)
set -euo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/d2-autoalojado-test.XXXXXX")"
trap 'rm -rf "${T}"' EXIT
CADDY_IMG="${D2_TEST_CADDY:-ghcr.io/alexsnov12/discord2-caddy:latest}"
TSX="${RAIZ}/backend/node_modules/.bin/tsx"
[ -x "${TSX}" ] || { echo "Falta backend/node_modules (npm ci en backend/)." >&2; exit 2; }

FALLOS=0
ok() { printf '  \033[32mOK\033[0m   %s\n' "$1"; }
mal() { FALLOS=$((FALLOS + 1)); printf '  \033[31mFALLO\033[0m %s\n' "$1"; }

echo "== Generador"
if node --test "${RAIZ}"/infra/autoalojado/asistente/tests/*.test.mjs >"${T}/node-test.log" 2>&1; then ok "node --test"; else mal "node --test"; cat "${T}/node-test.log"; fi

echo "== Caddyfile"
bloque() { sed -n '/^(discord2) {/,/^}/p' "$1"; }
if diff <(bloque "${RAIZ}/infra/caddy/Caddyfile") <(bloque "${RAIZ}/infra/autoalojado/caddy/Caddyfile") >/dev/null; then
  ok "el bloque (discord2) coincide con infra/caddy/Caddyfile"
else
  mal "el bloque (discord2) de infra/autoalojado/caddy/Caddyfile se ha separado del original"
fi

# La API de administración de Caddy no puede quedar en 127.0.0.1:2019 (la red de gluetun es compartida):
# los dos Caddyfile la llevan a un socket unix y el compose monta su carpeta como tmpfs.
for f in "${RAIZ}/infra/caddy/Caddyfile" "${RAIZ}/infra/autoalojado/caddy/Caddyfile"; do
  if grep -Eq '^[[:space:]]*admin unix//run/caddy/admin\.sock$' "${f}"; then
    ok "admin por socket unix en ${f#"${RAIZ}"/}"
  else
    mal "${f#"${RAIZ}"/} no pone la API de administración en unix//run/caddy/admin.sock"
  fi
done
if grep -q -- '- /run/caddy' "${RAIZ}/docker-compose.yml"; then ok "tmpfs /run/caddy en docker-compose.yml"; else mal "falta el tmpfs /run/caddy del servicio caddy"; fi

ZONA=0123456789abcdef0123456789abcdef
CF=abcdefghijABCDEFGHIJabcdefghijABCDEFGHIJ
declare -A ESCENARIOS=(
  [directa-cloudflare]="{\"red\":\"directa\",\"tls\":\"cloudflare\",\"dominio\":\"chat.ejemplo.com\",\"cloudflareToken\":\"${CF}\",\"cloudflareZona\":\"${ZONA}\",\"ddns\":true}"
  [directa-http-sin-neko]='{"red":"directa","tls":"http","dominio":"chat.ejemplo.com","puertoHttps":"8443","neko":false,"audioProxy":false}'
  [directa-duckdns-gpu]='{"red":"directa","tls":"duckdns","dominio":"miserver","duckdnsToken":"tok","gpu":true,"gpuDriver":"iHD"}'
  [lan]='{"red":"lan","dominio":"192.168.1.20"}'
  [vpn-cloudflare-jellyfin]="{\"red\":\"vpn\",\"tls\":\"cloudflare\",\"dominio\":\"chat.ejemplo.com\",\"cloudflareToken\":\"${CF}\",\"cloudflareZona\":\"${ZONA}\",\"ddns\":true,\"puertoHttps\":\"20001\",\"puertoLivekit\":\"20002\",\"puertoNeko\":\"20003\",\"wgClavePrivada\":\"k\",\"wgDirecciones\":\"10.128.0.2/32\",\"jellyfinUrl\":\"http://192.168.1.50:8096\",\"jellyfinClave\":\"j\"}"
  [vpn-windows]='{"red":"vpn","tls":"duckdns","dominio":"miserver","duckdnsToken":"tok","puertoHttps":"20001","puertoLivekit":"20002","puertoNeko":"20003","wgClavePrivada":"k","wgDirecciones":"10.128.0.2/32"}'
)

# Entorno del backend (lo que Compose le pasaría) -> loadConfig().
cat > "${T}/validar.ts" <<EOF
import { readFileSync } from 'node:fs';
import { loadConfig } from '${RAIZ}/backend/src/config.ts';
const cfg = JSON.parse(readFileSync(process.argv[2]!, 'utf8'));
const env = { ...cfg.services.backend.environment, NODE_ENV: 'production' };
const c = loadConfig(env);
console.log(JSON.stringify({ origins: c.allowedOrigins, invite: c.inviteBaseUrl, livekit: c.livekitPublicUrl, neko: c.nekoAdminPassword !== null, jellyfin: c.jellyfinUrl }));
EOF

for nombre in "${!ESCENARIOS[@]}"; do
  echo "== ${nombre}"
  so=linux; [[ "${nombre}" == *windows* ]] && so=windows
  printf '%s' "${ESCENARIOS[${nombre}]}" > "${T}/${nombre}.json"
  envf="${T}/${nombre}.env"
  if ! node "${RAIZ}/infra/autoalojado/asistente/servidor.mjs" --respuestas "${T}/${nombre}.json" --salida "${envf}" --so "${so}" >"${T}/${nombre}.gen.log" 2>&1; then
    mal "el asistente no generó el .env"; cat "${T}/${nombre}.gen.log"; continue
  fi
  ok "asistente: .env generado"
  if grep -q 'replace-with' "${envf}"; then mal "quedan marcadores replace-with en el .env"; else ok "sin marcadores de .env.example"; fi
  if (cd "${RAIZ}" && docker compose --env-file "${envf}" config --format json >"${T}/${nombre}.cfg.json" 2>"${T}/${nombre}.cfg.err"); then
    ok "docker compose config acepta las capas"
  else
    mal "docker compose config"; cat "${T}/${nombre}.cfg.err"; continue
  fi
  if grep -qi 'level=warning' "${T}/${nombre}.cfg.err"; then mal "avisos de Compose: $(grep -i warning "${T}/${nombre}.cfg.err" | head -3)"; fi
  if salida="$("${TSX}" "${T}/validar.ts" "${T}/${nombre}.cfg.json" 2>&1)"; then
    ok "loadConfig() del backend: ${salida}"
  else
    mal "loadConfig() rechaza la configuración: ${salida}"
  fi
  servicios="$(node -e 'const c=require(process.argv[1]);console.log(Object.keys(c.services).sort().join(" "))' "${T}/${nombre}.cfg.json")"
  ok "servicios: ${servicios}"
  # Caddy valida su Caddyfile con el entorno que le daría Compose.
  if docker image inspect "${CADDY_IMG}" >/dev/null 2>&1; then
    args=()
    neko_on="$(node -e 'console.log(require(process.argv[1]).services.backend.environment.NEKO_ENABLED ?? "true")' "${T}/${nombre}.cfg.json")"
    while IFS= read -r linea; do args+=(-e "${linea}"); done < <(node -e '
      const c=require(process.argv[1]).services.caddy;
      for (const [k,v] of Object.entries(c.environment)) console.log(`${k}=${v ?? ""}`);' "${T}/${nombre}.cfg.json")
    if docker run --rm "${args[@]}" \
      -v "${RAIZ}/infra/autoalojado/caddy/Caddyfile:/etc/caddy/Caddyfile:ro" \
      -v "${RAIZ}/infra/autoalojado/caddy/tls:/etc/caddy/tls:ro" \
      -v "${RAIZ}/infra/caddy/neko-${neko_on}.caddy:/etc/caddy/neko.caddy:ro" \
      -v "${RAIZ}/infra/caddy/http3-true.caddy:/etc/caddy/http3.caddy:ro" \
      "${CADDY_IMG}" caddy validate --config /etc/caddy/Caddyfile >"${T}/${nombre}.caddy.log" 2>&1; then
      ok "caddy validate"
    else
      mal "caddy validate: $(tail -1 "${T}/${nombre}.caddy.log")"
    fi
  fi
done

echo
if [ "${FALLOS}" -eq 0 ]; then echo "Todo bien."; else echo "${FALLOS} fallo(s)."; exit 1; fi
