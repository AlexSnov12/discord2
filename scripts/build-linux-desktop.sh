#!/usr/bin/env bash
# Builds the Linux AppImage: Electron shell (desktop/) + discord2-native-client.
#
# Everything runs inside a reusable Podman builder image (Ubuntu 22.04, Rust, Node 22,
# appimagetool).
#
# Base: Ubuntu 22.04 (glibc 2.35, libstdc++ GLIBCXX_3.4.30, PipeWire 0.3.48), so the engine starts
# on Ubuntu/Mint/Pop!_OS 22.04, Debian 12, Fedora 36+ and later. Older bases do not fit: Debian 11
# ships PipeWire 0.3.19 and Ubuntu 20.04 none, and the engine needs libpipewire-0.3 at run time.
# The PipeWire/SPA headers come from 24.04 (see the Dockerfile); the library is 22.04's. PipeWire
# is linked dynamically (stable ABI) and the portal is plain D-Bus, so the user's newer versions
# are used at run time. The build fails if the engine asks for more than ENGINE_MAX_GLIBC /
# ENGINE_MAX_GLIBCXX (scripts/comprobar-glibc.sh). electron-builder only produces the unpacked app (`--linux dir`);
# scripts/package-appimage.sh wraps it with our own AppRun (sandbox detection, update hooks).
#
# Output (NOT published: scripts/publicar-linux.sh signs and copies it to /download):
#   $APPIMAGE_OUT_DIR/Discord2-<version>.AppImage
#   $APPIMAGE_OUT_DIR/latest-linux.yml   (electron-updater feed, unsigned)
# APPIMAGE_OUT_DIR defaults to releases/linux in the checkout.
# Engine debug info (not published, never in releases/):
#   $DEBUG_SYMBOLS_DIR/discord2-native-client-<version>.debug
# DEBUG_SYMBOLS_DIR defaults to ~/.local/state/discord2/debug-symbols (shared by every checkout and
# worktree); only the DEBUG_SYMBOLS_KEEP newest files are kept (default 3). To symbolize a crash,
# copy it next to the extracted engine (gdb follows the debuglink) or `symbol-file <file>.debug`.
# APPIMAGE_VERSION=<x.y.z> overrides desktop/package.json's version (only for update tests:
# docs/actualizaciones-firmadas.md, «Prueba manual»).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${APPIMAGE_OUT_DIR:-${ROOT_DIR}/releases/linux}"
VERSION="${APPIMAGE_VERSION:-$(node -p "require('${ROOT_DIR}/desktop/package.json').version")}"
if ! [[ "${VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$ ]]; then
  echo "Versión no válida: ${VERSION}" >&2
  exit 2
fi
APPIMAGE_NAME="Discord2-${VERSION}.AppImage"
CACHE_VOL="discord2-linux-build-cache"
ENGINE_MAX_GLIBC="2.35"
ENGINE_MAX_GLIBCXX="3.4.30"
DEBUG_DIR="${DEBUG_SYMBOLS_DIR:-${XDG_STATE_HOME:-${HOME}/.local/state}/discord2/debug-symbols}"
DEBUG_KEEP="${DEBUG_SYMBOLS_KEEP:-3}"
[[ "${DEBUG_KEEP}" =~ ^[1-9][0-9]*$ ]] || { echo "DEBUG_SYMBOLS_KEEP no válido: ${DEBUG_KEEP}" >&2; exit 2; }
mkdir -p "${OUT_DIR}" "${DEBUG_DIR}"
# Older builds left the debug info next to the AppImage: move it out of releases/.
find "${OUT_DIR}" -maxdepth 1 -name 'discord2-native-client-*.debug' -exec mv -f -t "${DEBUG_DIR}" {} +

# The image tag follows the Dockerfile's content: changing it builds a new image instead of
# silently reusing a stale one.
BUILDER_DOCKERFILE="$(cat <<'DOCKERFILE'
# PipeWire/SPA headers from Ubuntu 24.04 (PipeWire 1.0.5, signed apt packages): the pipewire 0.8
# crate (libspa 0.8.0) does not compile against 22.04's 0.3.48 headers. SPA is header-only and its
# pods are a stable wire format; the engine still links against 22.04's libpipewire-0.3.so, so a
# function missing from 0.3.48 fails the link instead of the user's start-up.
FROM ubuntu:24.04 AS pipewire-headers
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends libpipewire-0.3-dev libspa-0.2-dev

FROM ubuntu:22.04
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
COPY --from=pipewire-headers /usr/include/pipewire-0.3 /opt/pipewire-headers/include/pipewire-0.3
COPY --from=pipewire-headers /usr/include/spa-0.2 /opt/pipewire-headers/include/spa-0.2
RUN mkdir -p /opt/pipewire-headers/pkgconfig \
    && printf '%s\n' 'includedir=/opt/pipewire-headers/include' 'Name: libspa' 'Description: SPA headers (PipeWire 1.0.5)' \
      'Version: 0.2' 'Cflags: -I${includedir}/spa-0.2 -D_REENTRANT' > /opt/pipewire-headers/pkgconfig/libspa-0.2.pc \
    && printf '%s\n' 'includedir=/opt/pipewire-headers/include' 'Name: libpipewire' 'Description: PipeWire 1.0.5 headers, 22.04 library' \
      'Version: 1.0.5' 'Libs: -lpipewire-0.3' 'Cflags: -I${includedir}/pipewire-0.3 -I${includedir}/spa-0.2 -D_REENTRANT' \
      > /opt/pipewire-headers/pkgconfig/libpipewire-0.3.pc
ENV PKG_CONFIG_PATH=/opt/pipewire-headers/pkgconfig
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo
ENV PATH="/opt/cargo/bin:${PATH}"
RUN curl --proto "=https" --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
# appimagetool and the AppImage runtime (type2-runtime) at fixed releases, checked against their
# SHA-256 (GitHub release digests). Without --runtime-file appimagetool would download the
# 'continuous' runtime on every build. To update: new tags + `gh api repos/AppImage/<repo>/releases/tags/<tag>`.
RUN curl -sSfL -o /usr/local/bin/appimagetool \
      https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage \
    && echo "ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0  /usr/local/bin/appimagetool" | sha256sum -c - \
    && chmod +x /usr/local/bin/appimagetool \
    && mkdir -p /opt/appimage \
    && curl -sSfL -o /opt/appimage/runtime-x86_64 \
      https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64 \
    && echo "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d  /opt/appimage/runtime-x86_64" | sha256sum -c -
ENV APPIMAGE_RUNTIME=/opt/appimage/runtime-x86_64
DOCKERFILE
)"
BUILDER_IMG="discord2-linux-builder:ubuntu22-$(printf '%s' "${BUILDER_DOCKERFILE}" | sha256sum | cut -c1-12)"

if ! podman image exists "${BUILDER_IMG}"; then
  echo "[0/2] Creating reusable Podman builder image (${BUILDER_IMG}, one-time setup)..."
  printf '%s\n' "${BUILDER_DOCKERFILE}" | podman build -t "${BUILDER_IMG}" -f - "${ROOT_DIR}"
fi

echo "[1/2] Building Linux .AppImage using cached builder (${BUILDER_IMG})..."
# Public resolvers: the host may use a resolver containers cannot reach (e.g. Tailscale
# MagicDNS at 100.100.100.100), which breaks the libwebrtc / Electron downloads.
# CARGO_BUILD_JOBS=<n> limits cargo's parallelism (e.g. while a VM holds most of the RAM).
JOBS_ENV=()
if [ -n "${CARGO_BUILD_JOBS:-}" ]; then JOBS_ENV=(-e "CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS}"); fi
podman run --rm \
  "${JOBS_ENV[@]}" \
  -e "APPIMAGE_VERSION=${APPIMAGE_VERSION:-}" \
  -e "APPIMAGE_NAME=${APPIMAGE_NAME}" \
  -e "VERSION=${VERSION}" \
  -e "ENGINE_MAX_GLIBC=${ENGINE_MAX_GLIBC}" \
  -e "ENGINE_MAX_GLIBCXX=${ENGINE_MAX_GLIBCXX}" \
  --dns 1.1.1.1 --dns 9.9.9.9 \
  -v "${ROOT_DIR}:/src:Z" \
  -v "${OUT_DIR}:/out:Z" \
  -v "${DEBUG_DIR}:/debug:Z" \
  -v "${CACHE_VOL}:/cache" \
  "${BUILDER_IMG}" bash -lc '
    set -euo pipefail
    export CARGO_HOME=/cache/cargo
    export PATH="/opt/cargo/bin:${PATH}"
    export ELECTRON_CACHE=/cache/electron
    export ELECTRON_BUILDER_CACHE=/cache/electron-builder
    export npm_config_cache=/cache/npm

    cd /src
    # Own target dir per builder base: webrtc-sys only enables VAAPI when libva is found at build
    # time, and C objects built against a newer glibc would pull its symbols back in.
    export CARGO_TARGET_DIR=/cache/target-native-ubuntu22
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
    /src/scripts/comprobar-glibc.sh desktop/binaries/discord2-native-client \
      "${ENGINE_MAX_GLIBC}" "${ENGINE_MAX_GLIBCXX}"
    # The release profile keeps line tables for readable backtraces (~113 MB, ~32 MB without
    # them). Ship the engine stripped and keep its debug info in DEBUG_DIR, outside the
    # package and outside releases/, to symbolize a crash later (gdb finds it through the debuglink).
    DEBUG_FILE="/debug/discord2-native-client-${VERSION}.debug"
    objcopy --only-keep-debug --compress-debug-sections=zlib \
      desktop/binaries/discord2-native-client "${DEBUG_FILE}"
    strip --strip-debug --strip-unneeded desktop/binaries/discord2-native-client
    objcopy --add-gnu-debuglink="${DEBUG_FILE}" desktop/binaries/discord2-native-client
    ls -lh desktop/binaries/discord2-native-client "${DEBUG_FILE}"

    cd /src/desktop
    npm ci --no-audit --no-fund --silent
    npm test
    rm -rf dist
    EXTRA=()
    if [ -n "${APPIMAGE_VERSION}" ]; then EXTRA+=("-c.extraMetadata.version=${APPIMAGE_VERSION}"); fi
    npx electron-builder --linux dir --publish never "${EXTRA[@]}"

    /src/scripts/package-appimage.sh /src/desktop/dist/linux-unpacked "/out/${APPIMAGE_NAME}"
    node /src/scripts/generar-latest-linux.js "/out/${APPIMAGE_NAME}" "${VERSION}"
    rm -rf /src/desktop/binaries /src/desktop/dist
  '

# Keep only the newest DEBUG_KEEP debug files.
find "${DEBUG_DIR}" -maxdepth 1 -name 'discord2-native-client-*.debug' -printf '%T@ %p\n' \
  | sort -rn | tail -n +"$((DEBUG_KEEP + 1))" | cut -d' ' -f2- | xargs -r -d '\n' rm -f --
echo "Debug info: ${DEBUG_DIR}/discord2-native-client-${VERSION}.debug (se guardan las ${DEBUG_KEEP} últimas)"

echo "[2/2] Done! ${OUT_DIR}/${APPIMAGE_NAME} + latest-linux.yml (sin firmar; publica con scripts/publicar-linux.sh)"
ls -lh "${OUT_DIR}/${APPIMAGE_NAME}"
