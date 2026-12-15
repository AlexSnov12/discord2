#!/usr/bin/env bash
# Instalador de Discord 2 para autoalojarlo (Linux, macOS o WSL). En Windows: instalar.cmd / instalar.ps1.
#
# 1. Comprueba Docker y Docker Compose (2.24 o superior).
# 2. Abre el asistente en el navegador (http://127.0.0.1:8099): un contenedor node:22-alpine
#    desechable que escribe el .env a partir de .env.example. Nada más en el equipo necesita Node.
# 3. Crea las carpetas de datos, comprueba que los puertos están libres, descarga las imágenes
#    y levanta el stack con `docker compose up -d`.
#
# Opciones:
#   --respuestas ARCHIVO.json  sin navegador: toma las respuestas de un JSON (ver docs/autoalojar.md)
#   --solo-configurar          escribe el .env y no arranca nada
#   --solo-arrancar            no abre el asistente: usa el .env que ya hay
#   --compilar                 compila las imágenes en este equipo en vez de descargarlas
#   --puerto N                 puerto local del asistente (por defecto 8099)
# Guía completa: docs/autoalojar.md
set -euo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${RAIZ}"

RESPUESTAS=""
SOLO_CONFIGURAR=0
SOLO_ARRANCAR=0
COMPILAR=0
PUERTO=8099
while [ $# -gt 0 ]; do
  case "$1" in
    --respuestas) RESPUESTAS="${2:?Falta el archivo de respuestas}"; shift ;;
    --solo-configurar) SOLO_CONFIGURAR=1 ;;
    --solo-arrancar) SOLO_ARRANCAR=1 ;;
    --compilar) COMPILAR=1 ;;
    --puerto) PUERTO="${2:?Falta el puerto}"; shift ;;
    -h|--help) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Opción desconocida: $1 (usa --help)" >&2; exit 2 ;;
  esac
  shift
done

if [ -t 1 ]; then V=$'\033[32m'; A=$'\033[33m'; R=$'\033[31m'; N=$'\033[1m'; X=$'\033[0m'; else V=''; A=''; R=''; N=''; X=''; fi
paso() { printf '\n%s== %s%s\n' "${N}" "$1" "${X}"; }
bien() { printf '  %sOK%s  %s\n' "${V}" "${X}" "$1"; }
aviso() { printf '  %s!!%s  %s\n' "${A}" "${X}" "$1"; }
fallo() { printf '  %sERROR%s %s\n' "${R}" "${X}" "$1" >&2; exit 1; }

# Valor de una clave del .env (la última, sin comillas).
env_valor() {
  [ -f .env ] || return 0
  grep -E "^$1=" .env | tail -n 1 | cut -d= -f2- | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/" || true
}

# ------------------------------------------------------------------ Docker
paso "Docker"
command -v docker >/dev/null 2>&1 || fallo "No está Docker. Instálalo (https://docs.docker.com/engine/install/) y vuelve a ejecutar ./instalar.sh."
if ! docker info >/dev/null 2>&1; then
  if docker info 2>&1 | grep -qi 'permission denied'; then
    fallo "Tu usuario no puede usar Docker. Añádelo al grupo docker (sudo usermod -aG docker \$USER), cierra sesión y vuelve a entrar."
  fi
  fallo "Docker no responde. Arranca el servicio (sudo systemctl start docker) o Docker Desktop."
fi
bien "Docker $(docker version --format '{{.Server.Version}}' 2>/dev/null)"
COMPOSE_V="$(docker compose version --short 2>/dev/null || true)"
[ -n "${COMPOSE_V}" ] || fallo "Falta el plugin Docker Compose v2 (docker compose)."
IFS=. read -r CMA CMI _ <<<"${COMPOSE_V#v}"
if [ "${CMA:-0}" -lt 2 ] || { [ "${CMA}" -eq 2 ] && [ "${CMI:-0}" -lt 24 ]; }; then
  fallo "Docker Compose ${COMPOSE_V} es antiguo: hace falta 2.24 o superior."
fi
bien "Docker Compose ${COMPOSE_V}"

SO=linux
case "$(uname -s)" in
  Darwin) SO=mac ;;
  Linux) grep -qi microsoft /proc/version 2>/dev/null && SO=windows ;; # WSL con Docker Desktop
esac

# ------------------------------------------------------------------ Asistente
if [ "${SOLO_ARRANCAR}" -eq 0 ]; then
  if [ -f .env ] && [ "$(env_valor DISCORD2_AUTOALOJADO)" != "1" ]; then
    aviso "Ya hay un .env que no creó el asistente. Se guardará una copia (.env.antes-…) y se conservarán sus secretos."
    if [ -t 0 ] && [ -z "${RESPUESTAS}" ]; then
      read -r -p "  ¿Continuar? [s/N] " r
      case "${r}" in s|S|si|sí|y|Y) ;; *) echo "  Sin cambios."; exit 0 ;; esac
    fi
  fi

  RUN=(docker run --rm -i -v "${RAIZ}:/repo" -w /repo -e ASISTENTE_SO="${SO}")
  # Que el .env sea de tu usuario y no de root (en Docker Desktop no hace falta).
  [ "${SO}" = linux ] && RUN+=(--user "$(id -u):$(id -g)")
  if [ -n "${RESPUESTAS}" ]; then
    paso "Configuración (sin navegador)"
    [ -f "${RESPUESTAS}" ] || fallo "No existe ${RESPUESTAS}."
    ABS="$(cd "$(dirname "${RESPUESTAS}")" && pwd)/$(basename "${RESPUESTAS}")"
    "${RUN[@]}" -v "${ABS}:/respuestas.json:ro" node:22-alpine \
      node infra/autoalojado/asistente/servidor.mjs --respuestas /respuestas.json --comprobar || fallo "No se escribió el .env."
  else
    paso "Asistente"
    TOKEN="$(od -An -tx1 -N24 /dev/urandom | tr -d ' \n')"
    URL="http://127.0.0.1:${PUERTO}/?t=${TOKEN}"
    docker pull -q node:22-alpine >/dev/null 2>&1 || true
    echo "  Abre esta dirección en el navegador de este equipo:"
    echo
    echo "    ${N}${URL}${X}"
    echo
    echo "  (En un servidor sin pantalla, desde tu PC: ssh -L ${PUERTO}:127.0.0.1:${PUERTO} usuario@servidor"
    echo "   y abre la misma dirección.) Ctrl+C cancela."
    ( sleep 2; { command -v xdg-open >/dev/null && xdg-open "${URL}"; } || { command -v open >/dev/null && open "${URL}"; } ) >/dev/null 2>&1 &
    set +e
    "${RUN[@]}" --name discord2-asistente -p "127.0.0.1:${PUERTO}:8099" -e ASISTENTE_TOKEN="${TOKEN}" node:22-alpine \
      node infra/autoalojado/asistente/servidor.mjs
    rc=$?
    set -e
    case "${rc}" in
      0) bien ".env guardado" ;;
      3|130|137|143) echo "  Instalación cancelada: no se ha cambiado nada."; exit 0 ;;
      *) fallo "El asistente terminó con error (${rc})." ;;
    esac
  fi
fi

[ -f .env ] || fallo "No hay .env: ejecuta ./instalar.sh sin --solo-arrancar."
[ "$(env_valor DISCORD2_AUTOALOJADO)" = "1" ] || aviso "El .env no lo creó el asistente: se usa tal cual."
[ "${SOLO_CONFIGURAR}" -eq 1 ] && { echo; echo "Configuración lista. Arranca con: ./instalar.sh --solo-arrancar"; exit 0; }

# ------------------------------------------------------------------ Carpetas
paso "Carpetas de datos"
for clave in FILES_HOST_DIR BACKUP_HOST_DIR RELEASES_DIR; do
  dir="$(env_valor "${clave}")"
  [ -n "${dir}" ] || continue
  case "${dir}" in /*) ;; *) dir="${RAIZ}/${dir#./}" ;; esac
  mkdir -p "${dir}" 2>/dev/null || fallo "No se pudo crear ${dir} (${clave}). Créala tú y dale permiso de escritura al uid 1000."
  # El backend escribe como el usuario node (uid 1000). Sin sudo: lo cambia un contenedor.
  if [ "${SO}" = linux ] && [ "$(stat -c %u "${dir}")" != "1000" ]; then
    docker run --rm -v "${dir}:/d" alpine:3.22 chown 1000:1000 /d >/dev/null || aviso "No se pudo dar la carpeta ${dir} al uid 1000."
  fi
  bien "${clave}: ${dir}"
done

# ------------------------------------------------------------------ Puertos
paso "Puertos"
if [ -n "$(docker compose ps -q 2>/dev/null)" ]; then
  bien "El servidor ya está en marcha: se actualizará con la nueva configuración."
else
  P_HTTPS="$(env_valor AIRVPN_PORT_HTTPS)"; P_LK="$(env_valor AIRVPN_PORT_LIVEKIT)"; P_NEKO="$(env_valor AIRVPN_PORT_NEKO)"
  PUBLICAR=(-p "${P_HTTPS}:1/tcp" -p "${P_LK}:2/udp" -p "${P_LK}:2/tcp")
  case ",$(env_valor COMPOSE_PROFILES)," in *,neko,*) PUBLICAR+=(-p "${P_NEKO}:3/udp" -p "${P_NEKO}:3/tcp") ;; esac
  [ "$(env_valor TLS_MODE)" = "http" ] && PUBLICAR+=(-p "80:4/tcp")
  if salida="$(docker run --rm "${PUBLICAR[@]}" alpine:3.22 true 2>&1)"; then
    bien "Libres: ${P_HTTPS}/tcp, ${P_LK}/udp+tcp$( case ",$(env_valor COMPOSE_PROFILES)," in *,neko,*) echo ", ${P_NEKO}/udp+tcp";; esac)$( [ "$(env_valor TLS_MODE)" = http ] && echo ", 80/tcp")"
  else
    fallo "Algún puerto ya está ocupado en este equipo: $(echo "${salida}" | tail -n 1). Cierra lo que lo usa o elige otro con ./instalar.sh."
  fi
fi

# ------------------------------------------------------------------ Arranque
if [ "${COMPILAR}" -eq 1 ]; then
  paso "Compilando imágenes (varios minutos)"
  scripts/compose-build-sequential.sh --no-up
else
  paso "Descargando imágenes"
  docker compose pull --quiet || fallo "No se pudieron descargar las imágenes. Revisa la conexión o compílalas aquí con ./instalar.sh --solo-arrancar --compilar."
  bien "Imágenes al día"
fi
paso "Arrancando"
docker compose up -d --remove-orphans
bien "Contenedores en marcha"

# ------------------------------------------------------------------ Comprobación
DOMINIO="$(env_valor SITE_DOMAIN)"; P_HTTPS="$(env_valor AIRVPN_PORT_HTTPS)"
URL_PUB="https://${DOMINIO}$( [ "${P_HTTPS}" = 443 ] || echo ":${P_HTTPS}")"
paso "Esperando al servidor"
listo=0
for _ in $(seq 1 60); do
  if curl -ksf --max-time 4 --resolve "${DOMINIO}:${P_HTTPS}:127.0.0.1" "https://${DOMINIO}:${P_HTTPS}/api/health" >/dev/null 2>&1; then listo=1; break; fi
  sleep 3
done
if [ "${listo}" -eq 1 ]; then
  bien "Responde en ${URL_PUB}"
else
  aviso "Aún no responde por HTTPS (puede estar sacando el certificado). Mira: docker compose logs -f caddy backend"
fi

cat <<FIN

${N}Servidor listo.${X}
  Dirección:             ${URL_PUB}
  Código de invitación:  $(env_valor SERVER_INVITE_CODE)
  Administrador:         $(env_valor ADMIN_USERNAME) (regístrate con ese nombre y el código)

  Estado:      docker compose ps
  Registros:   docker compose logs -f
  Actualizar:  git pull && ./instalar.sh --solo-arrancar
  Cambiar la configuración: ./instalar.sh
FIN
