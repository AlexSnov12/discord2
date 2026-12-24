#!/usr/bin/env bash
# Pruebas de la lógica Java pura del cascarón (sin android.* ni JUnit: no hace falta descargar nada).
# Uso: bash mobile/test/run-java-tests.sh   (necesita un JDK: JAVA_HOME o javac en el PATH)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
src="$here/../android/app/src/main/java/com/yoylosx/discord2"
bin="${JAVA_HOME:+$JAVA_HOME/bin/}"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
# Solo las clases que no dependen de android.*
pure=("$src/AudioRoutes.java" "$src/ServerCheck.java" "$src/push/NtfyClient.java" "$src/update/Ed25519.java" "$src/update/UpdateFeed.java")
mapfile -t tests < <(cd "$here/java" && find . -name '*Test.java' | sort)
"${bin}javac" -Xlint:deprecation -d "$out" "${pure[@]}" "${tests[@]/#./$here/java}"
for t in "${tests[@]}"; do
  cls="${t#./}"; cls="${cls%.java}"; cls="${cls//\//.}"
  echo "== $cls"
  "${bin}java" -cp "$out" "$cls"
done
