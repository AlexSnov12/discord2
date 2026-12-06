import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { TokenVerifier } from 'livekit-server-sdk';
import type { DB } from '../src/db.js';
import { buildRestApp, registerAndGetCookie, testConfig } from './helpers.js';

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

  it('returns Neko config with role-appropriate password', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/media/neko-config' })).statusCode).toBe(401);
    const member = await app.inject({ method: 'GET', url: '/api/media/neko-config', headers: { cookie: memberCookie } });
    expect(member.statusCode).toBe(200);
    expect(member.json()).toMatchObject({ path: '/neko/', displayName: 'member1', password: 'neko-user', isAdmin: false });
    expect(member.json()).not.toHaveProperty('adminPassword');
    const admin = await app.inject({ method: 'GET', url: '/api/media/neko-config', headers: { cookie: adminCookie } });
    expect(admin.json()).toMatchObject({ displayName: 'admin1', password: 'neko-user', adminPassword: 'neko-admin', isAdmin: true });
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
