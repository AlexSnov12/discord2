#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${ROOT_DIR}/releases"
CACHE_VOL="discord2-linux-build-cache"
mkdir -p "${OUT_DIR}"

echo "[1/2] Building Linux .AppImage inside Podman (ubuntu:24.04)..."
podman run --rm \
  -v "${ROOT_DIR}:/src:Z" \
  -v "${CACHE_VOL}:/cache" \
  ubuntu:24.04 bash -lc '
    set -euo pipefail
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y -qq --no-install-recommends \
      ca-certificates curl file patchelf xdg-utils \
      build-essential cmake clang libclang-dev pkg-config \
      libasound2-dev libpipewire-0.3-dev libspa-0.2-dev libssl-dev \
      libx11-dev libxcb1-dev libxrandr-dev libdbus-1-dev \
      libgtk-3-dev libsoup-3.0-dev libwebkit2gtk-4.1-dev \
      libayatana-appindicator3-dev librsvg2-dev \
      libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev \
      gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
      gstreamer1.0-plugins-bad gstreamer1.0-libav >/dev/null

    if ! command -v node >/dev/null 2>&1; then
      curl -fsSL https://deb.nodesource.com/setup_20.x | bash - >/dev/null
      apt-get install -y -qq nodejs >/dev/null
    fi

    export RUSTUP_HOME=/cache/rustup
    export CARGO_HOME=/cache/cargo
    export PATH="$CARGO_HOME/bin:$PATH"
    if ! command -v rustc >/dev/null 2>&1; then
      curl --proto "=https" --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal >/dev/null
    fi

    cd /src
    export CARGO_TARGET_DIR=/cache/target-native
    cargo test --locked --manifest-path native-client/Cargo.toml
    cargo build --release --locked --manifest-path native-client/Cargo.toml

    TRIPLE="$(rustc -vV | sed -n "s/^host: //p")"
    mkdir -p desktop/src-tauri/binaries
    install -m 755 "${CARGO_TARGET_DIR}/release/discord2-native-client" \
      "desktop/src-tauri/binaries/discord2-native-client-${TRIPLE}"

    cd /src/desktop
    npm ci --silent
    export CARGO_TARGET_DIR=/cache/target-tauri
    npm run tauri -- build --bundles appimage

    BUNDLE_DIR="${CARGO_TARGET_DIR}/release/bundle/appimage"
    APPIMAGE="$(ls "${BUNDLE_DIR}"/*.AppImage | head -n1)"
    WORK="$(mktemp -d)"
    (cd "$WORK" && "$APPIMAGE" --appimage-extract >/dev/null)
    mv "$WORK/squashfs-root/AppRun" "$WORK/squashfs-root/AppRun.linuxdeploy"
    install -m 755 /src/desktop/linux/AppRun "$WORK/squashfs-root/AppRun"
    chmod -R a+rX "$WORK/squashfs-root"

    echo "Repacking AppImage (compressing squashfs, this may take ~30s)..."
    curl -sSfL -o "$WORK/appimagetool" \
      https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage
    chmod +x "$WORK/appimagetool"
    ARCH=x86_64 "$WORK/appimagetool" --appimage-extract-and-run \
      "$WORK/squashfs-root" /src/releases/discord2.AppImage
    chmod +x /src/releases/discord2.AppImage
    rm -rf "$WORK" /src/desktop/src-tauri/binaries/discord2-native-client-*
  '

echo "[2/2] Done! Saved to ${OUT_DIR}/discord2.AppImage"
ls -lh "${OUT_DIR}/discord2.AppImage"
