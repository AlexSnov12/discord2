import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { loadConfig, type AppConfig } from './config.js';
import { createDatabase, type DB } from './db.js';
import { migrateLegacySessionCookie, visibleName } from './auth.js';
import { registerCsrfGuard } from './csrf.js';
import { removeLivekitParticipant, renameLivekitParticipant } from './livekitNames.js';
import { livekitRoomName } from './routes/media.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerChannelRoutes } from './routes/channels.js';
import { registerDiagnosticsRoutes } from './routes/diagnostics.js';
import { registerMediaRoutes } from './routes/media.js';
import { registerPlaylistRoutes } from './routes/playlists.js';
import { registerUploadRoutes } from './routes/uploads.js';
import { registerFileRoutes } from './routes/files.js';
import { registerStickerRoutes } from './routes/stickers.js';
import { registerStickerCollectionRoutes } from './routes/stickerCollections.js';
import { registerStickerVideoRoutes } from './routes/stickerVideo.js';
import { registerWhiteboardRoutes } from './routes/whiteboard.js';
import { registerBrandRoutes } from './routes/brand.js';
import { registerServerRoutes } from './routes/server.js';
import { registerMentionRoutes } from './routes/mentions.js';
import { registerJellyfinRoutes } from './routes/jellyfin.js';
import { Whiteboard } from './whiteboard.js';
import { BackupScheduler } from './backup.js';
import { resolveFilesDir } from './routes/files.js';
import { attachWebSocketHub, type RoomHub } from './ws/roomHub.js';
import { RingTone } from './ringTone.js';
import { registerRingSoundRoutes } from './routes/ringSound.js';
import { registerClientLogRoutes } from './routes/clientLogs.js';
import { registerLiveKitWebhookRoutes } from './routes/livekitWebhook.js';
import { ClientLogStore } from './clientLogs.js';
import { PushNotifier } from './push.js';
import { registerPushRoutes } from './routes/push.js';
import { registerVoiceRoutes } from './routes/voice.js';

declare module 'fastify' {
  interface FastifyInstance {
    db: DB;
    hub: RoomHub;
  }
}

/**
 * Builds the Fastify app with REST routes and the `/ws` hub attached.
 * The database is closed automatically when the app closes.
 */
export function buildApp(config: AppConfig, dbPath: string = config.dbPath): FastifyInstance {
  const db = createDatabase(dbPath);
  const app = Fastify({
    logger: config.isProduction ? { level: 'info' } : false,
    // A hop count becomes a function (proxy-addr semantics: trust the first `n` hops from the socket).
    trustProxy:
      typeof config.trustProxy === 'number'
        ? ((hops: number) => (_addr: string, i: number) => i < hops)(config.trustProxy)
        : config.trustProxy,
    bodyLimit: 6 * 1024 * 1024,
  });

  app.decorate('db', db);
  app.register(cookie);
  registerCsrfGuard(app, config);
  // Sessions opened before the `__Host-` cookie move to it on their next request (same token, no sign-out).
  app.addHook('onRequest', async (request, reply) => migrateLegacySessionCookie(request, reply, config));

  let hub: RoomHub | null = null;

  /**
   * A revoked session must not stay in a call: its LiveKit token outlives the login session. Takes the user out
   * of every voice room except those where `keepChannels` says another, still valid session is in.
   */
  const kickFromVoice = (userId: number, keepChannels: ReadonlySet<number>) => {
    void removeLivekitParticipant(config, db, userId, new Set([...keepChannels].map(livekitRoomName))).catch((err) =>
      app.log.warn({ err }, 'could not remove a revoked session from LiveKit'),
    );
  };

  app.get('/api/health', async () => ({ ok: true }));
  registerAuthRoutes(app, db, config, {
    onSessionRevoked: (sessionId, userId) => {
      if (!hub) return;
      const elsewhere = hub.leaveVoiceSession(userId, sessionId);
      hub.closeSession(sessionId);
      kickFromVoice(userId, elsewhere);
    },
    onOtherSessionsRevoked: (userId, keepSessionId) => {
      if (!hub) return;
      const kept = hub.voiceChannelsOfSession(keepSessionId);
      hub.closeUserSessions(userId, keepSessionId);
      kickFromVoice(userId, kept);
    },
    onProfileUpdated: (user) => {
      hub?.updateUser(user);
      void renameLivekitParticipant(config, db, user.id, visibleName(user)).catch((err) =>
        app.log.warn({ err }, 'could not rename the LiveKit participant'),
      );
    },
  });
  registerChannelRoutes(app, db, config, { onChannelsChanged: () => hub?.broadcastChannels() });
  // One ring cache for the hub (`voice:ring`) and the route that serves it.
  const ring = new RingTone(config, app.log);
  registerMediaRoutes(app, db, config, ring);
  registerRingSoundRoutes(app, db, config, ring);
  // One store for every writer (apps and LiveKit), so the day's size cap and the per-user limit hold.
  const clientLogs = new ClientLogStore(config.clientLogs);
  registerClientLogRoutes(app, db, config, clientLogs);
  if (config.clientLogs.enabled) registerLiveKitWebhookRoutes(app, config, clientLogs);
  registerPlaylistRoutes(app, db, config);
  registerUploadRoutes(app, db, config);
  registerFileRoutes(app, db, config);
  registerStickerRoutes(app, db, config);
  registerStickerCollectionRoutes(app, db, config);
  registerStickerVideoRoutes(app, db, config);
  registerDiagnosticsRoutes(app, db, config);
  registerBrandRoutes(app, db, config, {
    onBrandChanged: (brand) => hub?.broadcast({ type: 'brand:updated', brand }),
  });
  registerServerRoutes(app, db, config);
  registerMentionRoutes(app, db, config, {
    onEveryoneWordsChanged: (everyone) => hub?.broadcast({ type: 'mentions:updated', everyone }),
  });
  registerJellyfinRoutes(app, db, config, {
    onSelect: (item, username) => hub?.selectJellyfin(item, username),
    onEnqueue: (items, actor) => hub?.enqueueJellyfin(items, actor) ?? 0,
  });
  const whiteboard = new Whiteboard(db, config);
  registerWhiteboardRoutes(app, db, config, whiteboard);
  const push = new PushNotifier(db, config, app.log);
  registerPushRoutes(app, db, config, push);

  hub = attachWebSocketHub(app, db, config, whiteboard, ring, push);
  registerVoiceRoutes(app, db, config, hub);
  // Production fetches the ring song at start, so the first call already plays it.
  if (config.isProduction) app.addHook('onReady', async () => void ring.ensure());
  app.decorate('hub', hub);

  // Automatic backups (BACKUP_DIR); never for the in-memory test database.
  const backupDir = config.backup.dir;
  const backups =
    backupDir && dbPath !== ':memory:'
      ? new BackupScheduler(db, { ...config.backup, dir: backupDir }, resolveFilesDir(config), app.log)
      : null;
  if (backups) app.addHook('onReady', async () => backups.start());

  // Close WebSockets before the HTTP server stops, then the DB last (after any running backup).
  app.addHook('preClose', async () => {
    await backups?.stop();
    await hub?.close();
  });
  app.addHook('onClose', async () => {
    db.close();
  });

  return app;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const app = buildApp(config);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'shutting down');
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    try {
      await app.close();
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'error during shutdown');
      process.exit(1);
    }
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ port: config.port, host: config.host });
}

function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
