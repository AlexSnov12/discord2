#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${ROOT_DIR}/releases"
CACHE_VOL="discord2-linux-build-cache"
BUILDER_IMG="discord2-linux-builder:ubuntu24-v2"
mkdir -p "${OUT_DIR}"

if ! podman image exists "${BUILDER_IMG}"; then
  echo "[0/2] Creating reusable Podman builder image (${BUILDER_IMG}, one-time setup)..."
  podman build -t "${BUILDER_IMG}" -f - "${ROOT_DIR}" <<'DOCKERFILE'
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends \
      ca-certificates curl file patchelf xdg-utils \
      build-essential cmake clang libclang-dev pkg-config \
      libasound2-dev libpipewire-0.3-dev libspa-0.2-dev libssl-dev \
      libx11-dev libxcb1-dev libxrandr-dev libdbus-1-dev \
      libgtk-3-dev libsoup-3.0-dev libwebkit2gtk-4.1-dev \
      libayatana-appindicator3-dev librsvg2-dev \
      libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev \
      gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
      gstreamer1.0-plugins-bad gstreamer1.0-libav gstreamer1.0-nice \
    && curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y -qq nodejs \
    && rm -rf /var/lib/apt/lists/*
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo
ENV PATH="/opt/cargo/bin:${PATH}"
RUN curl --proto "=https" --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal \
    && curl -sSfL -o /usr/local/bin/appimagetool \
      https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage \
    && chmod +x /usr/local/bin/appimagetool
DOCKERFILE
fi

echo "[1/2] Building Linux .AppImage using cached builder (${BUILDER_IMG})..."
podman run --rm \
  -v "${ROOT_DIR}:/src:Z" \
  -v "${CACHE_VOL}:/cache" \
  "${BUILDER_IMG}" bash -lc '
    set -euo pipefail
    export CARGO_HOME=/cache/cargo
    export PATH="/opt/cargo/bin:${PATH}"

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
    if [ -d "${CARGO_TARGET_DIR}/release/bundle/appimage" ]; then
      chmod -R u+rwX "${CARGO_TARGET_DIR}/release/bundle/appimage" 2>/dev/null || true
      rm -rf "${CARGO_TARGET_DIR}/release/bundle/appimage" 2>/dev/null || \
        mv "${CARGO_TARGET_DIR}/release/bundle/appimage" "${CARGO_TARGET_DIR}/release/bundle/appimage.stale.$(date +%s)"
    fi
    export APPIMAGE_EXTRACT_AND_RUN=1
    npm run tauri -- build --bundles appimage

    BUNDLE_DIR="${CARGO_TARGET_DIR}/release/bundle/appimage"
    APPIMAGE="$(ls "${BUNDLE_DIR}"/*.AppImage | head -n1)"
    WORK="$(mktemp -d)"
    (cd "$WORK" && "$APPIMAGE" --appimage-extract >/dev/null)
    mv "$WORK/squashfs-root/AppRun" "$WORK/squashfs-root/AppRun.linuxdeploy"
    install -m 755 /src/desktop/linux/AppRun "$WORK/squashfs-root/AppRun"
    chmod -R a+rX "$WORK/squashfs-root"

    echo "Repacking AppImage (compressing squashfs, ~30s)..."
    ARCH=x86_64 appimagetool --appimage-extract-and-run \
      "$WORK/squashfs-root" /src/releases/discord2.AppImage.tmp
    chmod +x /src/releases/discord2.AppImage.tmp
    mv -f /src/releases/discord2.AppImage.tmp /src/releases/discord2.AppImage
    rm -rf "$WORK" /src/desktop/src-tauri/binaries/discord2-native-client-*
  '

echo "[2/2] Done! Saved to ${OUT_DIR}/discord2.AppImage"
ls -lh "${OUT_DIR}/discord2.AppImage"
