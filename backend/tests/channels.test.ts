import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createServer } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { TokenVerifier } from 'livekit-server-sdk';
import type { DB } from '../src/db.js';
import { NekoLogins } from '../src/neko.js';
import { buildRestApp, register, registerAndGetCookie, sessionCookie, testConfig } from './helpers.js';

describe('channel & media routes', () => {
  let app: FastifyInstance;
  let db: DB;
  let adminCookie: string;
  let memberCookie: string;
  const config = testConfig();

  beforeEach(async () => {
    ({ app, db } = await buildRestApp(config));
    adminCookie = await registerAndGetCookie(app, 'admin1');
    memberCookie = await registerAndGetCookie(app, 'member1');
  });
  afterEach(async () => {
    await app.close();
  });

  const voiceChannelId = () => (db.prepare("SELECT id FROM channels WHERE type='voice' LIMIT 1").get() as { id: number }).id;
  const textChannelId = () => (db.prepare("SELECT id FROM channels WHERE type='text' LIMIT 1").get() as { id: number }).id;

  it('GET /api/channels requires auth and lists seeded channels', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/channels' })).statusCode).toBe(401);
    const res = await app.inject({ method: 'GET', url: '/api/channels', headers: { cookie: memberCookie } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { channels: { id: number; name: string; type: string }[] };
    expect(body.channels).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'general', type: 'text' }),
        expect.objectContaining({ name: 'Sala Principal', type: 'voice' }),
      ]),
    );
  });

  it('keeps a read marker per user and channel and counts unread messages from others', async () => {
    const channelId = textChannelId();
    const userId = (name: string) => (db.prepare('SELECT id FROM users WHERE username = ?').get(name) as { id: number }).id;
    const insert = db.prepare('INSERT INTO messages (channel_id, user_id, content, created_at) VALUES (?, ?, ?, ?)');
    const post = (name: string, text: string) => Number(insert.run(channelId, userId(name), text, Date.now()).lastInsertRowid);
    const reads = async (cookie: string) => {
      const res = await app.inject({ method: 'GET', url: '/api/channels/reads', headers: { cookie } });
      expect(res.statusCode).toBe(200);
      return (res.json() as { reads: { channelId: number; lastReadId: number; unread: number }[] }).reads.find(
        (r) => r.channelId === channelId,
      )!;
    };
    const old = post('admin1', 'historial viejo');
    // First look: the existing history counts as read.
    expect(await reads(memberCookie)).toEqual({ channelId, lastReadId: old, unread: 0 });
    const a = post('admin1', 'uno');
    post('member1', 'mío, no cuenta');
    const b = post('admin1', 'dos');
    expect((await reads(memberCookie)).unread).toBe(2);

    const put = (messageId: number, cookie = memberCookie) =>
      app.inject({ method: 'PUT', url: `/api/channels/${channelId}/read`, headers: { cookie }, payload: { messageId } });
    expect((await put(a)).json()).toEqual({ channelId, lastReadId: a });
    expect((await reads(memberCookie)).unread).toBe(1);
    // Never moves back; ids past the latest message are rejected.
    expect((await put(old)).json()).toEqual({ channelId, lastReadId: a });
    expect((await put(b + 50)).statusCode).toBe(400);
    expect((await put(b)).json()).toEqual({ channelId, lastReadId: b });
    expect(await reads(memberCookie)).toEqual({ channelId, lastReadId: b, unread: 0 });
    expect((await app.inject({ method: 'PUT', url: `/api/channels/${voiceChannelId()}/read`, headers: { cookie: memberCookie }, payload: { messageId: 1 } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/channels/reads' })).statusCode).toBe(401);
  });

  it('forbids non-admins from creating or deleting channels (403)', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/api/channels',
      headers: { cookie: memberCookie },
      payload: { name: 'musica', type: 'voice' },
    });
    expect(create.statusCode).toBe(403);
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/channels/${textChannelId()}`,
      headers: { cookie: memberCookie },
    });
    expect(del.statusCode).toBe(403);
    expect((db.prepare('SELECT COUNT(*) AS n FROM channels').get() as { n: number }).n).toBe(2);
  });

  it('requires auth (401, not 403) for admin routes when unauthenticated', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/channels', payload: { name: 'x', type: 'text' } });
    expect(res.statusCode).toBe(401);
  });

  it('lets admins create (201) and delete (200) channels', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/api/channels',
      headers: { cookie: adminCookie },
      payload: { name: 'musica', type: 'voice' },
    });
    expect(create.statusCode).toBe(201);
    const { channel } = create.json() as { channel: { id: number; name: string; type: string } };
    expect(channel).toMatchObject({ name: 'musica', type: 'voice' });

    const dup = await app.inject({
      method: 'POST',
      url: '/api/channels',
      headers: { cookie: adminCookie },
      payload: { name: 'musica', type: 'voice' },
    });
    expect(dup.statusCode).toBe(409);

    const del = await app.inject({ method: 'DELETE', url: `/api/channels/${channel.id}`, headers: { cookie: adminCookie } });
    expect(del.statusCode).toBe(200);
    const again = await app.inject({ method: 'DELETE', url: `/api/channels/${channel.id}`, headers: { cookie: adminCookie } });
    expect(again.statusCode).toBe(404);
  });

  it('validates channel payloads (400)', async () => {
    for (const payload of [{ name: '', type: 'text' }, { name: 'ok', type: 'video' }, { name: 'x'.repeat(65), type: 'text' }]) {
      const res = await app.inject({ method: 'POST', url: '/api/channels', headers: { cookie: adminCookie }, payload });
      expect(res.statusCode).toBe(400);
    }
  });

  it('exposes the author avatar as a short URL in history and neko-config', async () => {
    const channelId = textChannelId();
    const userId = (db.prepare("SELECT id FROM users WHERE username='member1'").get() as { id: number }).id;
    db.prepare('UPDATE users SET avatar_url = ? WHERE id = ?').run('data:image/png;base64,iVBORw0KGgo=', userId);
    db.prepare('INSERT INTO messages (channel_id, user_id, content, created_at) VALUES (?, ?, ?, ?)').run(channelId, userId, 'hola', 1);

    const res = await app.inject({ method: 'GET', url: `/api/channels/${channelId}/messages`, headers: { cookie: memberCookie } });
    const [msg] = (res.json() as { messages: Record<string, unknown>[] }).messages;
    expect(msg!.avatarUrl).toMatch(new RegExp(`^/api/users/${userId}/avatar\\?v=[a-f0-9]{10}$`));
    expect(msg).not.toHaveProperty('avatarData');

    const neko = await app.inject({ method: 'GET', url: '/api/media/neko-config', headers: { cookie: memberCookie } });
    expect((neko.json() as { avatarUrl: string }).avatarUrl).toBe(msg!.avatarUrl);
  });

  it('returns paginated message history in chronological order', async () => {
    const channelId = textChannelId();
    const userId = (db.prepare("SELECT id FROM users WHERE username='member1'").get() as { id: number }).id;
    const insert = db.prepare('INSERT INTO messages (channel_id, user_id, content, created_at) VALUES (?, ?, ?, ?)');
    for (let i = 1; i <= 5; i++) insert.run(channelId, userId, `msg ${i}`, i);

    const res = await app.inject({
      method: 'GET',
      url: `/api/channels/${channelId}/messages?limit=3`,
      headers: { cookie: memberCookie },
    });
    expect(res.statusCode).toBe(200);
    const { messages } = res.json() as { messages: { id: number; content: string; username: string }[] };
    expect(messages.map((m) => m.content)).toEqual(['msg 3', 'msg 4', 'msg 5']);
    expect(messages[0]!.username).toBe('member1');

    const older = await app.inject({
      method: 'GET',
      url: `/api/channels/${channelId}/messages?limit=3&before=${messages[0]!.id}`,
      headers: { cookie: memberCookie },
    });
    expect((older.json() as { messages: { content: string }[] }).messages.map((m) => m.content)).toEqual(['msg 1', 'msg 2']);

    expect(
      (await app.inject({ method: 'GET', url: '/api/channels/9999/messages', headers: { cookie: memberCookie } })).statusCode,
    ).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/channels/${channelId}/messages` })).statusCode).toBe(401);
  });

  it('issues a valid LiveKit JWT for an authenticated user and voice channel', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/media/livekit-token',
      headers: { cookie: memberCookie },
      payload: { channelId: voiceChannelId() },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { token: string; room: string; identity: string };
    expect(typeof body.token).toBe('string');
    expect(body.token.split('.')).toHaveLength(3);

    const claims = await new TokenVerifier(config.livekitApiKey, config.livekitApiSecret).verify(body.token);
    expect(claims.name).toBe('member1');
    expect(claims.video).toMatchObject({ roomJoin: true, room: body.room, canPublish: true, canSubscribe: true });
    // Least privilege: nothing uses LiveKit data channels (everything else goes through the WebSocket).
    expect(claims.video?.canPublishData).toBe(false);
  });

  it('POST /api/media/livekit-token issues viewerToken when includeViewer is true', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/media/livekit-token',
      headers: { cookie: memberCookie },
      payload: { channelId: voiceChannelId(), includeViewer: true },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { token: string; viewerToken?: string; identity: string };
    expect(body.viewerToken).toBeTruthy();

    const claims = await new TokenVerifier(config.livekitApiKey, config.livekitApiSecret).verify(body.viewerToken!);
    expect(claims.sub).toBe(`${body.identity}-viewer`);
    expect(claims.video?.canPublish).toBe(false);
    expect(claims.video?.canSubscribe).toBe(true);
    expect(JSON.parse(claims.metadata ?? '{}')).toMatchObject({ isViewer: true });
  });

  it('rejects LiveKit tokens for unauthenticated users, text channels and unknown channels', async () => {
    expect(
      (await app.inject({ method: 'POST', url: '/api/media/livekit-token', payload: { channelId: voiceChannelId() } })).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/media/livekit-token',
          headers: { cookie: memberCookie },
          payload: { channelId: textChannelId() },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/media/livekit-token',
          headers: { cookie: memberCookie },
          payload: { channelId: 9999 },
        })
      ).statusCode,
    ).toBe(404);
  });

  /** Fake Neko API: records calls, keeps each member's current password. */
  const startFakeNeko = async () => {
    const calls: { method: string; url: string; auth?: string; body: Record<string, unknown> }[] = [];
    const passwords = new Map<string, string>();
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        calls.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/login') return void res.end(JSON.stringify({ token: 'tok' }));
        const [, , , id, sub] = req.url!.split('/');
        if (req.method === 'GET') {
          if (!passwords.has(id!)) return void res.writeHead(404).end('{}');
          return void res.end('{}');
        }
        if (req.url === '/api/members') passwords.set(body.username as string, body.password as string);
        if (sub === 'password') passwords.set(id!, body.password as string);
        res.writeHead(req.url === '/api/members' ? 200 : 204).end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    return { calls, passwords, url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) };
  };

  it('provisions a Neko member with name and absolute avatar and a fresh one-time password per request', async () => {
    const neko = await startFakeNeko();
    try {
      await app.close();
      ({ app, db } = await buildRestApp(testConfig({ nekoInternalUrl: neko.url, allowedOrigins: ['https://d2.example:4443'] })));
      await register(app, 'jefe'); // first user = admin; member9 is a plain member
      const cookie = sessionCookie(await register(app, 'member9'));
      const userId = (db.prepare("SELECT id FROM users WHERE username='member9'").get() as { id: number }).id;
      db.prepare('UPDATE users SET avatar_url = ? WHERE id = ?').run('data:image/png;base64,iVBORw0KGgo=', userId);

      const first = await app.inject({ method: 'GET', url: '/api/media/neko-config', headers: { cookie } });
      expect(first.headers['cache-control']).toBe('no-store');
      const cfg = first.json() as { login: { usr: string; pwd: string; expiresInSec: number }; path: string };
      expect(cfg.path).toBe('/neko/');
      expect(cfg.login.usr).toBe(`u${userId}`);
      expect(cfg.login.pwd).toMatch(/^[A-Za-z0-9_-]{32}$/);
      expect(cfg.login.expiresInSec).toBe(60);
      expect(first.json()).not.toHaveProperty('password');
      const create = neko.calls.find((c) => c.method === 'POST' && c.url === '/api/members')!;
      expect(create.auth).toBe('Bearer tok');
      expect(create.body).toMatchObject({ username: cfg.login.usr, password: cfg.login.pwd });
      expect(create.body.profile).toMatchObject({ is_admin: false });
      expect((create.body.profile as { avatar: string; name: string }).avatar).toMatch(
        new RegExp(`^https://d2\\.example:4443/api/users/${userId}/avatar\\?v=[a-f0-9]{10}$`),
      );

      // Second call updates the member and rotates the password: the first one no longer works.
      const second = (await app.inject({ method: 'GET', url: '/api/media/neko-config', headers: { cookie } })).json() as {
        login: { usr: string; pwd: string };
      };
      expect(second.login.usr).toBe(cfg.login.usr);
      expect(second.login.pwd).not.toBe(cfg.login.pwd);
      expect(neko.passwords.get(cfg.login.usr)).toBe(second.login.pwd);
      expect(neko.calls.filter((c) => c.method === 'POST' && c.url === `/api/members/u${userId}`)).toHaveLength(1);
      expect(neko.calls.filter((c) => c.url === `/api/members/u${userId}/password`)).toHaveLength(1);
    } finally {
      await neko.close();
    }
  });

  it('expires the Neko auto-login password after nekoLoginTtlSec', async () => {
    const neko = await startFakeNeko();
    const logins = new NekoLogins(testConfig({ nekoInternalUrl: neko.url, nekoLoginTtlSec: 0.05 }));
    try {
      const login = await logins.issue({ id: 5, username: 'ana', isAdmin: true, avatarUrl: null }, null);
      expect(login).toMatchObject({ usr: 'u5' });
      expect(neko.passwords.get('u5')).toBe(login!.pwd);
      const adminCreate = neko.calls.find((c) => c.url === '/api/members')!;
      expect(adminCreate.body.profile).toMatchObject({ is_admin: true });
      await vi.waitFor(() => expect(neko.passwords.get('u5')).not.toBe(login!.pwd), { timeout: 2000 });
      expect(neko.passwords.get('u5')).toMatch(/^[A-Za-z0-9_-]{32}$/);
    } finally {
      logins.close();
      await neko.close();
    }
  });

  it('returns Neko config without login when Neko is unreachable', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/media/neko-config' })).statusCode).toBe(401);
    await app.close();
    ({ app, db } = await buildRestApp(testConfig({ nekoInternalUrl: 'http://127.0.0.1:1' })));
    const cookie = sessionCookie(await register(app, 'member8'));
    const res = await app.inject({ method: 'GET', url: '/api/media/neko-config', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ path: '/neko/', displayName: 'member8' });
    expect(res.json()).not.toHaveProperty('login');
  });

  it('audio proxy is disabled by default and validates URLs', async () => {
    const disabled = await app.inject({
      method: 'GET',
      url: '/api/media/audio-proxy?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dabc',
      headers: { cookie: memberCookie },
    });
    expect(disabled.statusCode).toBe(503);

    await app.close();
    ({ app, db } = await buildRestApp(testConfig({ audioProxyEnabled: true })));
    const cookie = await registerAndGetCookie(app, 'ana');
    for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'http://127.0.0.1:7880/', 'http://localhost/x', 'http://192.168.1.10/']) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/media/audio-proxy?url=${encodeURIComponent(url)}`,
        headers: { cookie },
      });
      expect(res.statusCode, url).toBe(400);
    }
  });

  it('validates auth and query on GET /api/media/search', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/media/search?q=lofi' })).statusCode).toBe(401);
    const empty = await app.inject({
      method: 'GET',
      url: '/api/media/search?q=   ',
      headers: { cookie: memberCookie },
    });
    expect(empty.statusCode).toBe(400);
  });
});
