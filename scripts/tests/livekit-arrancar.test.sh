#!/bin/sh
# Pruebas de infra/livekit/arrancar.sh con un «livekit-server» falso que apunta sus argumentos.
#
# Uso: sh scripts/tests/livekit-arrancar.test.sh
set -u

RAIZ="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="${RAIZ}/infra/livekit/arrancar.sh"
T="$(mktemp -d "${TMPDIR:-/tmp}/d2-lkarranque.XXXXXX")"
trap 'rm -rf "${T}"' EXIT INT TERM

FALLOS=0
PASOS=0
ok() { PASOS=$((PASOS + 1)); printf '  OK    %s\n' "$1"; }
mal() { FALLOS=$((FALLOS + 1)); printf '  FALLO %s\n' "$1"; }
igual() { if [ "$2" = "$3" ]; then ok "$1"; else mal "$1 (esperado '$3', obtenido '$2')"; fi; }

cat > "${T}/livekit-server" <<'FAKE'
#!/bin/sh
printf '%s\n' "$*" > "$ARGS_OUT"
FAKE
chmod +x "${T}/livekit-server"
printf 'port: 7880\nrtc:\n  udp_port: 1\n' > "${T}/livekit.yaml"

run() {
  ARGS_OUT="${T}/args" LIVEKIT_BIN="${T}/livekit-server" LIVEKIT_CONFIG_COPY="${T}/copia.yaml" "$@" \
    sh "${SCRIPT}" --config "${T}/livekit.yaml" --udp-port 20208 --rtc.tcp_port 20208 2>"${T}/err"
}

printf '\n== Con clave y URL: copia con webhook y mismos argumentos ==\n'
rm -f "${T}/copia.yaml"
run env LIVEKIT_WEBHOOK_KEY=clave_lk LIVEKIT_WEBHOOK_URL=http://127.0.0.1:3000/api/livekit/webhook
igual "argumentos con la copia" "$(cat "${T}/args")" "--config ${T}/copia.yaml --udp-port 20208 --rtc.tcp_port 20208"
grep -q '^port: 7880' "${T}/copia.yaml" && ok "conserva la configuración" || mal "conserva la configuración"
grep -q '^  api_key: "clave_lk"$' "${T}/copia.yaml" && ok "api_key" || mal "api_key"
grep -q '^    - "http://127.0.0.1:3000/api/livekit/webhook"$' "${T}/copia.yaml" && ok "url" || mal "url"
igual "original intacta" "$(grep -c webhook "${T}/livekit.yaml")" "0"

printf '\n== Sin variables: arranca con la original ==\n'
run env -u LIVEKIT_WEBHOOK_KEY -u LIVEKIT_WEBHOOK_URL
igual "argumentos originales" "$(cat "${T}/args")" "--config ${T}/livekit.yaml --udp-port 20208 --rtc.tcp_port 20208"

printf '\n== Valores no válidos: avisa y arranca con la original ==\n'
for par in "LIVEKIT_WEBHOOK_KEY=mal\"clave LIVEKIT_WEBHOOK_URL=http://x/" \
           "LIVEKIT_WEBHOOK_KEY=clave LIVEKIT_WEBHOOK_URL=ftp://x/" \
           "LIVEKIT_WEBHOOK_KEY= LIVEKIT_WEBHOOK_URL=http://x/" \
           "LIVEKIT_WEBHOOK_KEY=clave LIVEKIT_WEBHOOK_URL=http://x/\"y"; do
  # shellcheck disable=SC2086
  run env $par
  igual "original con: $par" "$(cat "${T}/args")" "--config ${T}/livekit.yaml --udp-port 20208 --rtc.tcp_port 20208"
  grep -q 'sin webhooks' "${T}/err" && ok "avisa" || mal "avisa ($par)"
done

printf '\n== La configuración ya trae webhook: no lo duplica ==\n'
printf 'webhook:\n  api_key: otra\n' >> "${T}/livekit.yaml"
run env LIVEKIT_WEBHOOK_KEY=clave_lk LIVEKIT_WEBHOOK_URL=http://127.0.0.1:3000/api/livekit/webhook
igual "argumentos originales" "$(cat "${T}/args")" "--config ${T}/livekit.yaml --udp-port 20208 --rtc.tcp_port 20208"

printf '\n%s pasos, %s fallos\n' "${PASOS}" "${FALLOS}"
[ "${FALLOS}" -eq 0 ]
