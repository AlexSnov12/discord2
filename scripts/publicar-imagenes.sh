#!/usr/bin/env bash
# Sube a GitHub Container Registry (GHCR) las imágenes ya compiladas de
# caddy, backend y frontend con los tags :latest y :<sha-12>.
# No compila imágenes; usar antes scripts/compose-build-sequential.sh (o scripts/rearmar.sh o scripts/publicar.sh con --push).
# Opciones:
#   --allow-dirty  Permite subir aunque haya cambios locales sin commitear.
#   --check        Solo comprueba que el árbol git está limpio y sale (lo usan
#                  scripts/rearmar.sh o scripts/publicar.sh con --push antes de compilar).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

ALLOW_DIRTY=0
CHECK_ONLY=0
for arg in "$@"; do
  case "${arg}" in
    --allow-dirty) ALLOW_DIRTY=1 ;;
    --check) CHECK_ONLY=1 ;;
    *) echo "Opción desconocida: ${arg}" >&2; exit 2 ;;
  esac
done

REGISTRY="ghcr.io/alexsnov12"
SERVICES=(caddy backend frontend)

# Comprobar que el árbol git está limpio para que el tag :<sha> corresponda al código compilado.
if [ "${ALLOW_DIRTY}" -eq 0 ]; then
  UNTRACKED="$(git ls-files --others --exclude-standard)"
  if ! git diff --quiet HEAD || [ -n "${UNTRACKED}" ]; then
    echo "Error: el árbol git tiene cambios sin commitear o archivos sin seguimiento." >&2
    echo "Haz commit primero para que el tag del commit coincida con las imágenes," >&2
    echo "o repite con --allow-dirty si quieres publicar de todos modos." >&2
    git status --short >&2
    exit 1
  fi
fi

if [ "${CHECK_ONLY}" -eq 1 ]; then
  exit 0
fi

SHA="$(git rev-parse --short=12 HEAD)"

run_push() {
  local log_file status=0
  log_file="$(mktemp)"
  set +e
  "$@" 2>&1 | tee "${log_file}"
  status="${PIPESTATUS[0]}"
  set -e
  if [ "${status}" -ne 0 ]; then
    if grep -qiE 'unauthorized|denied|authentication required|unauthenticated|401|403' "${log_file}"; then
      echo "" >&2
      echo "Error de autenticación al subir imágenes a ghcr.io." >&2
      echo "Inicia sesión antes con un PAT classic que tenga permiso 'write:packages':" >&2
      echo "  docker login ghcr.io -u AlexSnov12   (pega el PAT cuando pida la contraseña)" >&2
    fi
    rm -f "${log_file}"
    return "${status}"
  fi
  rm -f "${log_file}"
}

echo "==> Subiendo tags :latest a ${REGISTRY}..."
run_push env DISCORD2_TAG=latest docker compose push "${SERVICES[@]}"

for service in "${SERVICES[@]}"; do
  latest_img="${REGISTRY}/discord2-${service}:latest"
  sha_img="${REGISTRY}/discord2-${service}:${SHA}"
  echo "==> Etiquetando y subiendo ${sha_img}..."
  docker tag "${latest_img}" "${sha_img}"
  run_push docker push "${sha_img}"
done

echo ""
echo "Tags subidos a GHCR:"
for service in "${SERVICES[@]}"; do
  echo " - ${REGISTRY}/discord2-${service}:latest"
  echo " - ${REGISTRY}/discord2-${service}:${SHA}"
done
