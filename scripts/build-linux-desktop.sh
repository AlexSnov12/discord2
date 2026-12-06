#!/usr/bin/env bash
# Builds releases/discord2.AppImage: Electron shell (desktop/) + discord2-native-client.
#
# Everything runs inside a reusable Podman builder image (Ubuntu 24.04, Rust, Node 22,
# appimagetool). electron-builder only produces the unpacked app (`--linux dir`);
# scripts/package-appimage.sh wraps it with our own AppRun (sandbox detection).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${RELEASES_DIR:-/mnt/media/Discord2}"
CACHE_VOL="discord2-linux-build-cache"
BUILDER_IMG="discord2-linux-builder:ubuntu24-v4"
mkdir -p "${OUT_DIR}"

if ! podman image exists "${BUILDER_IMG}"; then
  echo "[0/2] Creating reusable Podman builder image (${BUILDER_IMG}, one-time setup)..."
  podman build -t "${BUILDER_IMG}" -f - "${ROOT_DIR}" <<'DOCKERFILE'
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends \
      ca-certificates curl file patchelf xdg-utils xz-utils git \
      build-essential cmake clang libclang-dev pkg-config \
      libasound2-dev libpipewire-0.3-dev libspa-0.2-dev libssl-dev \
      libx11-dev libxcb1-dev libxrandr-dev libdbus-1-dev libgtk-3-dev \
      libva-dev libdrm-dev \
    && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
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
# Public resolvers: the host may use a resolver containers cannot reach (e.g. Tailscale
# MagicDNS at 100.100.100.100), which breaks the libwebrtc / Electron downloads.
podman run --rm \
  --dns 1.1.1.1 --dns 9.9.9.9 \
  -v "${ROOT_DIR}:/src:Z" \
  -v "${OUT_DIR}:/out:Z" \
  -v "${CACHE_VOL}:/cache" \
  "${BUILDER_IMG}" bash -lc '
    set -euo pipefail
    export CARGO_HOME=/cache/cargo
    export PATH="/opt/cargo/bin:${PATH}"
    export ELECTRON_CACHE=/cache/electron
    export ELECTRON_BUILDER_CACHE=/cache/electron-builder
    export npm_config_cache=/cache/npm

    cd /src
    # Own target dir per builder image: webrtc-sys only enables VAAPI when libva is found at build time.
    export CARGO_TARGET_DIR=/cache/target-native-v4
    # Reuse a cached libwebrtc when present: its GitHub download has been flaky from inside
    # the container (DNS errors). Seeded automatically after the first successful download.
    WEBRTC_CACHE="$(ls -d /cache/webrtc-prebuilt/linux-x64-release-* 2>/dev/null | tail -n1 || true)"
    if [ -n "${WEBRTC_CACHE}" ]; then
      export LK_CUSTOM_WEBRTC="${WEBRTC_CACHE}"
      echo "Using cached libwebrtc: ${LK_CUSTOM_WEBRTC}"
    fi
    cargo test --locked --manifest-path native-client/Cargo.toml
    cargo build --release --locked --manifest-path native-client/Cargo.toml
    if [ -z "${WEBRTC_CACHE}" ]; then
      SEED="$(find "${CARGO_TARGET_DIR}" -path "*livekit_webrtc*" -name webrtc.ninja | head -n1 || true)"
      if [ -n "${SEED}" ]; then
        SEED_DIR="$(dirname "${SEED}")"
        mkdir -p /cache/webrtc-prebuilt
        cp -a "${SEED_DIR}" "/cache/webrtc-prebuilt/$(basename "$(dirname "${SEED_DIR}")")"
      fi
    fi

    mkdir -p desktop/binaries
    install -m 755 "${CARGO_TARGET_DIR}/release/discord2-native-client" \
      desktop/binaries/discord2-native-client

    cd /src/desktop
    npm ci --no-audit --no-fund --silent
    npm test
    rm -rf dist
    npx electron-builder --linux dir --publish never

    /src/scripts/package-appimage.sh /src/desktop/dist/linux-unpacked /out/discord2.AppImage
    rm -rf /src/desktop/binaries /src/desktop/dist
  '

echo "[2/2] Done! Saved to ${OUT_DIR}/discord2.AppImage"
ls -lh "${OUT_DIR}/discord2.AppImage"
