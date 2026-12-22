#!/usr/bin/env bash
# Falla si un binario ELF pide versiones de glibc o libstdc++ más nuevas que las permitidas.
#
#   scripts/comprobar-glibc.sh <binario> <glibc máx.> [GLIBCXX máx.]
#   p. ej.: scripts/comprobar-glibc.sh discord2-native-client 2.35 3.4.30
#
# Mira los símbolos dinámicos que el binario importa (`objdump -T`, entradas *UND*): son los que
# el cargador exige al arrancar («version `GLIBC_2.38' not found»). Las referencias débiles (`w`)
# no impiden arrancar, pero también se cuentan: un símbolo débil ausente vale NULL y el código que
# lo llama sin comprobarlo se cae más tarde, así que es más seguro no aceptarlas.
set -euo pipefail

BIN="${1:?binario}"
MAX_GLIBC="${2:?versión máxima de glibc, p. ej. 2.35}"
MAX_GLIBCXX="${3:-}"

test -f "${BIN}" || { echo "No existe ${BIN}" >&2; exit 2; }
SYMS="$(objdump -T "${BIN}")"

# Versión más alta de <prefijo>_x.y[.z] entre los símbolos importados.
max_version() {
  printf '%s\n' "${SYMS}" | awk '/\*UND\*/' \
    | grep -oE "\\b$1_[0-9]+(\\.[0-9]+)+\\b" | sed "s/^$1_//" | sort -uV | tail -n1
}

# true si $1 > $2 en orden de versiones.
version_gt() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -n1)" = "$1" ]; }

check() {
  local prefix="$1" max="$2" found
  found="$(max_version "${prefix}")"
  if [ -z "${found}" ]; then
    echo "${prefix}: ninguno"
    return 0
  fi
  if version_gt "${found}" "${max}"; then
    echo "ERROR: $(basename "${BIN}") pide ${prefix}_${found}; el máximo permitido es ${max}." >&2
    printf '%s\n' "${SYMS}" | awk '/\*UND\*/' | grep -E "\\b${prefix}_" \
      | awk '{print $(NF-1), $NF}' | while read -r ver sym; do
        v="${ver#*_}"; v="${v%)}"
        if version_gt "${v}" "${max}"; then echo "  ${sym} ${ver}" >&2; fi
      done
    return 1
  fi
  echo "${prefix}: máximo ${found} (≤ ${max})"
}

status=0
check GLIBC "${MAX_GLIBC}" || status=1
if [ -n "${MAX_GLIBCXX}" ]; then check GLIBCXX "${MAX_GLIBCXX}" || status=1; fi
exit "${status}"
