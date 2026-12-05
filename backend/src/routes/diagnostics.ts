import { statSync } from 'node:fs';
import os from 'node:os';
import type { FastifyInstance } from 'fastify';
import { RoomServiceClient } from 'livekit-server-sdk';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { requireAdmin } from '../auth.js';

interface CountRow {
  count: number;
}

function getDbFileSize(dbPath: string): number | null {
  if (dbPath === ':memory:') return null;
  try {
    return statSync(dbPath).size;
  } catch {
    return null;
  }
}

async function fetchLiveKitSnapshot(config: AppConfig) {
  const timeoutMs = 2500;
  const withTimeout = <T>(promise: Promise<T>): Promise<T> =>
    Promise.race([
      promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('LiveKit API timeout')), timeoutMs),
      ),
    ]);

  try {
    const client = new RoomServiceClient(
      config.livekitInternalUrl,
      config.livekitApiKey,
      config.livekitApiSecret,
    );
    const rooms = await withTimeout(client.listRooms());
    const detailedRooms = await Promise.all(
      rooms.map(async (room) => {
        const participants = await withTimeout(client.listParticipants(room.name)).catch(() => []);
        return {
          name: room.name,
          sid: room.sid,
          numParticipants: room.numParticipants,
          maxParticipants: room.maxParticipants,
          activeRecording: room.activeRecording,
          participants: participants.map((p) => ({
            identity: p.identity,
            name: p.name,
            state: p.state,
            tracks: p.tracks.map((t) => ({
              sid: t.sid,
              type: t.type,
              source: t.source,
              mimeType: t.mimeType,
              width: t.width,
              height: t.height,
              muted: t.muted,
              simulcast: t.simulcast,
            })),
          })),
        };
      }),
    );
    return { ok: true, rooms: detailedRooms };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to reach LiveKit',
      rooms: [],
    };
  }
}

/** Registers admin-only `/api/diagnostics` for live server & WebRTC inspection. */
export function registerDiagnosticsRoutes(
  app: FastifyInstance,
  db: DB,
  config: AppConfig,
): void {
  app.get(
    '/api/diagnostics',
    { preHandler: requireAdmin(db, config) },
    async () => {
      const mem = process.memoryUsage();
      const users = (db.prepare('SELECT COUNT(*) AS count FROM users').get() as CountRow).count;
      const channels = (db.prepare('SELECT COUNT(*) AS count FROM channels').get() as CountRow)
        .count;
      const messages = (db.prepare('SELECT COUNT(*) AS count FROM messages').get() as CountRow)
        .count;
      const playlistItems = (
        db.prepare('SELECT COUNT(*) AS count FROM playlist_items').get() as CountRow
      ).count;

      const playlist = app.hub.getPlaylistState();
      const presence = app.hub.getPresence();
      const livekit = await fetchLiveKitSnapshot(config);

      return {
        timestamp: new Date().toISOString(),
        process: {
          uptimeSec: Math.round(process.uptime()),
          nodeVersion: process.version,
          loadAvg: os.loadavg().map((n) => Number(n.toFixed(2))),
          memoryMB: {
            rss: Math.round(mem.rss / 1024 / 1024),
            heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
            heapTotal: Math.round(mem.heapTotal / 1024 / 1024),
          },
        },
        database: {
          dbPath: config.dbPath,
          fileSizeBytes: getDbFileSize(config.dbPath),
          counts: {
            users,
            channels,
            messages,
            playlistItems,
          },
        },
        wsHub: {
          onlineUsers: presence,
          playlist: {
            queueLength: playlist.queue.length,
            currentIndex: playlist.currentIndex,
            isPlaying: playlist.isPlaying,
            positionSec: playlist.positionSec,
          },
        },
        livekit,
      };
    },
  );
}
