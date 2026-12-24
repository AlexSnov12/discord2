#!/usr/bin/env bash
# Wraps electron-builder's unpacked Linux app into an AppImage with our own AppRun
# (desktop/linux/AppRun: Chromium sandbox detection, electron-updater install hook).
# electron-updater's AppImageUpdater works with it: it replaces the file at $APPIMAGE and runs
# the new image once with APPIMAGE_EXIT_AFTER_INSTALL=true, which AppRun answers by exiting.
#
# Usage: scripts/package-appimage.sh <linux-unpacked dir> <output .AppImage> [appimagetool]
# APPIMAGE_RUNTIME=<file> is the type2-runtime to embed (the builder image sets a pinned, checked
# one). It is required: without it appimagetool downloads the 'continuous' runtime.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNPACKED="$(readlink -f "${1:?linux-unpacked dir}")"
OUTPUT="${2:?output .AppImage path}"
APPIMAGETOOL="${3:-appimagetool}"

RUNTIME="${APPIMAGE_RUNTIME:?APPIMAGE_RUNTIME: ruta del type2-runtime fijado (ver build-linux-desktop.sh)}"
test -f "${RUNTIME}"
test -x "${UNPACKED}/discord2"
test -x "${UNPACKED}/resources/bin/discord2-native-client"

WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT
APPDIR="${WORK}/AppDir"
mkdir -p "${APPDIR}/usr/lib" "${APPDIR}/usr/share/icons/hicolor/512x512/apps"
cp -a "${UNPACKED}" "${APPDIR}/usr/lib/discord2"
install -m 755 "${ROOT_DIR}/desktop/linux/AppRun" "${APPDIR}/AppRun"
install -m 644 "${ROOT_DIR}/desktop/icons/icon.png" "${APPDIR}/discord2.png"
install -m 644 "${ROOT_DIR}/desktop/icons/icon.png" "${APPDIR}/usr/share/icons/hicolor/512x512/apps/discord2.png"
ln -s discord2.png "${APPDIR}/.DirIcon"
cat > "${APPDIR}/discord2.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=Concord
Comment=Voz, video, chat, pantalla compartida y actividades compartidas con amigos
Exec=discord2 %U
Icon=discord2
Terminal=false
Categories=Network;Chat;
StartupWMClass=discord2-desktop
DESKTOP
chmod -R a+rX "${APPDIR}"

echo "Packing AppImage (compressing squashfs, ~30s)..."
ARCH=x86_64 "${APPIMAGETOOL}" --appimage-extract-and-run --no-appstream \
  --runtime-file "${RUNTIME}" "${APPDIR}" "${OUTPUT}.tmp"
chmod +x "${OUTPUT}.tmp"
mv -f "${OUTPUT}.tmp" "${OUTPUT}"
ls -lh "${OUTPUT}"
