#!/usr/bin/env bash
# Pruebas de la lógica Java pura del cascarón (sin android.* ni JUnit: no hace falta descargar nada).
# Uso: bash mobile/test/run-java-tests.sh   (necesita un JDK: JAVA_HOME o javac en el PATH)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
src="$here/../android/app/src/main/java/com/yoylosx/discord2"
bin="${JAVA_HOME:+$JAVA_HOME/bin/}"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
"${bin}javac" -Xlint:deprecation -d "$out" "$src/ServerCheck.java" "$here"/java/com/yoylosx/discord2/*Test.java
"${bin}java" -cp "$out" com.yoylosx.discord2.ServerCheckTest
