# syntax=docker/dockerfile:1

# ---- deps: install all dependencies (build tools only as a fallback for better-sqlite3)
FROM node:22-bookworm-slim AS deps
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

# ---- build: compile TypeScript, then drop devDependencies
FROM deps AS build
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- runtime
FROM node:22-bookworm-slim AS runtime
# Optional yt-dlp for the audio-only relay (AUDIO_PROXY_ENABLED=true).
# YouTube needs a JS runtime to solve its n-challenge; yt-dlp only tries deno by default.
ARG INSTALL_YTDLP=true
# Optional ffmpeg (Debian package) for stickers made from a video; yt-dlp also uses it to cut
# the chosen stretch of a link. Without it the option is hidden in the app.
ARG INSTALL_FFMPEG=true
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates tini curl \
 && if [ "$INSTALL_FFMPEG" = "true" ]; then \
      apt-get install -y --no-install-recommends ffmpeg; \
    fi \
 && if [ "$INSTALL_YTDLP" = "true" ]; then \
      curl -fsSL -o /usr/local/bin/yt-dlp https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux \
      && chmod 0755 /usr/local/bin/yt-dlp \
      && echo '--js-runtimes node' > /etc/yt-dlp.conf; \
    fi \
 && apt-get purge -y curl && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=127.0.0.1 \
    DB_PATH=/data/discord2.db

WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/index.js"]
