import { cpSync, createReadStream, existsSync, statSync } from 'node:fs';
import { join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

/**
 * Serves Excalidraw's fonts from our own origin under /excalidraw-assets/fonts (see
 * src/whiteboard/excalidrawAssets.ts) instead of its public CDN: copied into dist on build,
 * streamed from node_modules in dev.
 */
function excalidrawAssets(): Plugin {
  const fontsDir = fileURLToPath(new URL('./node_modules/@excalidraw/excalidraw/dist/prod/fonts', import.meta.url));
  return {
    name: 'excalidraw-assets',
    configureServer(server) {
      server.middlewares.use('/excalidraw-assets/fonts', (req, res, next) => {
        let file: string;
        try {
          file = normalize(join(fontsDir, decodeURIComponent((req.url ?? '').split('?')[0]!)));
        } catch {
          return next();
        }
        if (!file.startsWith(fontsDir + sep) || !existsSync(file) || !statSync(file).isFile()) return next();
        res.setHeader('content-type', file.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream');
        createReadStream(file).pipe(res);
      });
    },
    writeBundle(options) {
      if (options.dir && existsSync(fontsDir)) {
        cpSync(fontsDir, join(options.dir, 'excalidraw-assets', 'fonts'), { recursive: true });
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), excalidrawAssets()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://localhost:3000',
        ws: true,
      },
      '/livekit': {
        target: 'http://localhost:7880',
        changeOrigin: true,
        ws: true,
        rewrite: (path) => path.replace(/^\/livekit/, ''),
      },
      '/neko': {
        target: 'http://localhost:8080',
        changeOrigin: true,
        ws: true,
        rewrite: (path) => path.replace(/^\/neko/, ''),
      },
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          // Let the dynamic VoiceStage import own LiveKit; a manual LiveKit chunk can
          // pull shared runtime helpers into it and preload it from the entry/overlay.
          react: ['react', 'react-dom'],
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: false,
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.{ts,tsx}'],
  },
});
