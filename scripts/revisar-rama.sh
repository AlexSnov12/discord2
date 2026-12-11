#!/usr/bin/env bash
# Revisa una rama antes de integrarla en main, sin tocar el checkout actual:
#   1. Commits y archivos cambiados respecto a main.
#   2. Si fusiona sin conflictos (git merge-tree).
#   3. Con --tests: crea un worktree temporal con main + la rama y pasa los tests y el
#      build del frontend, backend y desktop que la rama toque. No ejecuta cargo
#      (usa scripts/build-linux-desktop.sh para el motor nativo).
#
#   scripts/revisar-rama.sh RAMA [RAMA...] [--tests]
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"
RAMAS=(); TESTS=0
for a in "$@"; do
  case "$a" in
    --tests) TESTS=1 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) RAMAS+=("$a") ;;
  esac
done
[ "${#RAMAS[@]}" -gt 0 ] || { echo "Uso: $0 RAMA [RAMA...] [--tests]" >&2; exit 2; }

base=main
for r in "${RAMAS[@]}"; do
  printf '\n== %s\n' "$r"
  git log --oneline "main..$r"
  git diff --stat "main...$r" | tail -15
  if git merge-tree --write-tree "$base" "$r" >/dev/null 2>&1; then
    echo "Fusión: sin conflictos"
  else
    echo "Fusión: CONFLICTOS"; git merge-tree --write-tree --name-only "$base" "$r" | sed 1d | head -20
  fi
  if git diff --name-only "main...$r" | grep -q '^native-client/'; then
    echo "Toca native-client: requiere AppImage (y CI de Windows si toca código de Windows)"
  fi
done

[ "${TESTS}" -eq 1 ] || exit 0

WT="$(mktemp -d "${TMPDIR:-/tmp}/discord2-revisar-XXXXXX")"
trap 'git -C "${ROOT_DIR}" worktree remove --force "${WT}" >/dev/null 2>&1 || rm -rf "${WT}"' EXIT
git worktree add -q --detach "${WT}" main
cd "${WT}"
for r in "${RAMAS[@]}"; do
  git -c user.name=revisar -c user.email=revisar@localhost merge -q --no-edit "$r" \
    || { echo "ERROR: conflicto al fusionar $r" >&2; exit 1; }
done
cambiados="$(git diff --name-only main HEAD)"
FALLOS=0
for pkg in frontend backend desktop; do
  echo "${cambiados}" | grep -q "^${pkg}/" || [ "${pkg}" = frontend ] || continue
  printf '\n== Tests de %s\n' "${pkg}"
  # Reutiliza node_modules del checkout principal si el lockfile no cambió.
  if cmp -s "${ROOT_DIR}/${pkg}/package-lock.json" "${pkg}/package-lock.json"; then
    ln -s "${ROOT_DIR}/${pkg}/node_modules" "${pkg}/node_modules"
  else
    npm --prefix "${pkg}" ci --silent
  fi
  # Sin argumentos extra: frontend/backend ya usan «vitest run» y desktop «node --test».
  if npm --prefix "${pkg}" test --silent >"${WT}/.test-${pkg}.log" 2>&1; then
    grep -E 'Test Files|Tests |^# (pass|fail)' "${WT}/.test-${pkg}.log" || echo "tests ok"
  else
    grep -E 'Test Files|Tests |FAIL|^# (pass|fail)|^not ok' "${WT}/.test-${pkg}.log" | head -20
    echo "ERROR: tests de ${pkg}"; FALLOS=1
  fi
  if node -e "process.exit(require('./${pkg}/package.json').scripts?.build ? 0 : 1)"; then
    npm --prefix "${pkg}" run build >/dev/null 2>&1 && echo "build ok" || { echo "ERROR: build de ${pkg}"; FALLOS=1; }
  fi
done
exit "${FALLOS}"
