#!/usr/bin/env bash
# Instala (o quita) en Fedora las unidades systemd de la sincronización de estado de Discord 2:
#   discord2-estado-arranque.service  restaurar + levantar al arrancar
#   discord2-estado-apagado.service   guardar al apagar
#   discord2-estado-guardar.timer     copia cada 5 minutos
# Uso (desde el checkout principal, NO desde un worktree):
#   sudo infra/systemd/sincronizacion/instalar.sh            # instala y activa
#   sudo infra/systemd/sincronizacion/instalar.sh --quitar   # desactiva y borra
# Variables opcionales: D2_USUARIO (por defecto, quien hizo sudo), D2_MONTAJE (por defecto, el
# punto de montaje que contiene FILES_HOST_DIR, p. ej. /mnt/media).
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Ejecuta con sudo." >&2; exit 1; }
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RAIZ="$(cd "${SRC_DIR}/../../.." && pwd)"
UNITS=(discord2-estado-arranque.service discord2-estado-apagado.service discord2-estado-guardar.service discord2-estado-guardar.timer)
DEST=/etc/systemd/system

if [ "${1:-}" = "--quitar" ]; then
  systemctl disable --now discord2-estado-guardar.timer discord2-estado-arranque.service 2>/dev/null || true
  # 'disable' sin --now: parar la de apagado ejecutaría un guardado ahora mismo (inofensivo, pero innecesario).
  systemctl disable discord2-estado-apagado.service 2>/dev/null || true
  for u in "${UNITS[@]}"; do rm -f "${DEST}/${u}"; done
  systemctl daemon-reload
  echo "Unidades de sincronización eliminadas."
  exit 0
fi

case "${RAIZ}" in
  */.claude/worktrees/*) echo "Esto es un worktree (${RAIZ}); ejecútalo desde el checkout principal." >&2; exit 1 ;;
esac

USUARIO="${D2_USUARIO:-${SUDO_USER:-}}"
[ -n "${USUARIO}" ] && [ "${USUARIO}" != "root" ] || { echo "Define D2_USUARIO (usuario del grupo docker)." >&2; exit 1; }

FILES_HOST_DIR="$(sed -n 's/^[[:space:]]*FILES_HOST_DIR[[:space:]]*=[[:space:]]*//p' "${RAIZ}/.env" 2>/dev/null | tail -n 1 | tr -d "\"'")"
FILES_HOST_DIR="${FILES_HOST_DIR:-/mnt/media/Discord2}"
MONTAJE="${D2_MONTAJE:-$(findmnt -n -o TARGET --target "${FILES_HOST_DIR}" 2>/dev/null || echo /mnt/media)}"

echo "Raíz del repo : ${RAIZ}"
echo "Usuario       : ${USUARIO}"
echo "Montaje NTFS  : ${MONTAJE}"

esc() { printf '%s' "$1" | sed -e 's/[\/&|]/\\&/g'; }
for u in "${UNITS[@]}"; do
  sed -e "s|@RAIZ@|$(esc "${RAIZ}")|g" -e "s|@USUARIO@|$(esc "${USUARIO}")|g" -e "s|@MONTAJE@|$(esc "${MONTAJE}")|g" \
    "${SRC_DIR}/${u}" > "${DEST}/${u}"
  chmod 0644 "${DEST}/${u}"
done
systemctl daemon-reload
# La de arranque se habilita sin --now (el stack ya corre); la de apagado se arranca ya para que
# su ExecStop se ejecute en el próximo apagado.
systemctl enable discord2-estado-arranque.service
systemctl enable --now discord2-estado-apagado.service discord2-estado-guardar.timer
echo ""
echo "Instalado. Comprobar:"
echo "  systemctl list-timers discord2-estado-guardar.timer"
echo "  journalctl -u discord2-estado-guardar.service -n 20"
echo "  tail -n 20 \"${RAIZ}/logs/sincronizar.log\""
