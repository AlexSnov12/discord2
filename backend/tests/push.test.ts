import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { createDatabase, type DB } from '../src/db.js';
import { buildApp } from '../src/index.js';
import { PushNotifier, mentionsName, pushExcerpt } from '../src/push.js';
import { RING_PUSH_COOLDOWN_MS } from '../src/ws/roomHub.js';
import { createSession } from '../src/auth.js';
import { registerAndGetCookie, testConfig } from './helpers.js';

const PUSH = { url: 'http://ntfy.interno', publicUrl: 'https://ntfy.example.com', token: 'tok-secreto', topicPrefix: 'd2_' };
const silentLog = { warn: vi.fn() };

type Published = { url: string; auth: string | undefined; body: { topic: string; title: string; message: string; tags: string[]; priority: number } };

function fakeNtfy(ok = true) {
  const published: Published[] = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    published.push({ url, auth: headers.Authorization, body: JSON.parse(String(init.body)) });
    return { ok, status: ok ? 200 : 403 };
  });
  return { published, fetchImpl };
}

function userWithSession(db: DB, name: string) {
  const id = Number(db.prepare("INSERT INTO users (username, password_hash, role, created_at) VALUES (?, 'x', 'member', 0)").run(name).lastInsertRowid);
  return { id, sessionId: createSession(db, id, 3600) };
}

describe('PushNotifier', () => {
  let db: DB;
  beforeEach(() => {
    db = createDatabase(':memory:');
  });
  afterEach(() => db.close());

  it('is disabled without NTFY_URL and then hands out nothing', async () => {
    const push = new PushNotifier(db, { push: { url: null, publicUrl: null, token: null, topicPrefix: 'd2_' } }, silentLog);
    const ana = userWithSession(db, 'ana');
    expect(push.enabled).toBe(false);
    expect(push.registerDevice(ana.id, ana.sessionId)).toBeNull();
    expect(await push.notify([ana.id], { kind: 'mention', title: 't', body: 'b' }, () => false)).toBe(0);
  });

  it('gives each session a stable, unguessable topic on the public server', () => {
    const push = new PushNotifier(db, { push: PUSH }, silentLog);
    const ana = userWithSession(db, 'ana');
    const a = push.registerDevice(ana.id, ana.sessionId)!;
    expect(a.server).toBe('https://ntfy.example.com');
    expect(a.topic).toMatch(/^d2_[A-Za-z0-9_-]{32}$/);
    expect(push.registerDevice(ana.id, ana.sessionId)).toEqual(a);
    const other = createSession(db, ana.id, 3600);
    expect(push.registerDevice(ana.id, other)!.topic).not.toBe(a.topic);
  });

  it('closing the session deletes its topic (no pushes to a signed-out phone)', () => {
    const push = new PushNotifier(db, { push: PUSH }, silentLog);
    const ana = userWithSession(db, 'ana');
    push.registerDevice(ana.id, ana.sessionId);
    db.prepare('DELETE FROM auth_sessions WHERE id = ?').run(ana.sessionId);
    expect((db.prepare('SELECT COUNT(*) AS n FROM push_devices').get() as { n: number }).n).toBe(0);
  });

  it('publishes to every device of the users not watching the app, with the publisher token', async () => {
    const { published, fetchImpl } = fakeNtfy();
    const push = new PushNotifier(db, { push: PUSH }, silentLog, fetchImpl);
    const ana = userWithSession(db, 'ana');
    const beto = userWithSession(db, 'beto');
    const anaTopic = push.registerDevice(ana.id, ana.sessionId)!.topic;
    push.registerDevice(beto.id, beto.sessionId);
    const sent = await push.notify([ana.id, beto.id, ana.id], { kind: 'mention', title: 'T', body: 'B', channelId: 3 }, (id) => id === beto.id);
    expect(sent).toBe(1);
    expect(published).toEqual([
      {
        url: 'http://ntfy.interno/',
        auth: 'Bearer tok-secreto',
        body: { topic: anaTopic, title: 'T', message: 'B', tags: ['d2-mention', 'ch-3'], priority: 4 },
      },
    ]);
  });

  it('never throws when ntfy fails', async () => {
    const warn = vi.fn();
    const failing = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const push = new PushNotifier(db, { push: PUSH }, { warn }, failing);
    const ana = userWithSession(db, 'ana');
    push.registerDevice(ana.id, ana.sessionId);
    expect(await push.notify([ana.id], { kind: 'ring', title: 'T', body: 'B' }, () => false)).toBe(0);
    expect(warn).toHaveBeenCalled();
  });
});

describe('push text helpers', () => {
  it('detects @name like the client does (any case, not inside code, whole name)', () => {
    expect(mentionsName('hola @Beto ¿vienes?', 'beto')).toBe(true);
    expect(mentionsName('hola @betox', 'beto')).toBe(false);
    expect(mentionsName('mail@beto.com', 'beto')).toBe(false);
    expect(mentionsName('`@beto`', 'beto')).toBe(false);
    expect(mentionsName('hola', null)).toBe(false);
  });

  it('makes a one-line excerpt and names attachments', () => {
    expect(pushExcerpt('  hola\n\nmundo ', null)).toBe('hola mundo');
    expect(pushExcerpt('', '/api/files/abc')).toBe('📎 Adjunto');
    expect(pushExcerpt('a'.repeat(500), null)).toHaveLength(180);
  });
});

type Msg = { type: string; [k: string]: unknown };

describe('push from the hub', () => {
  let app: FastifyInstance;
  let db: DB;
  let baseUrl: string;
  let anaCookie: string;
  let betoCookie: string;
  let published: Published[];
  const sockets: WebSocket[] = [];

  const connect = async (cookie: string) => {
    const ws = new WebSocket(`${baseUrl}/ws`, { headers: { cookie } });
    sockets.push(ws);
    const messages: Msg[] = [];
    ws.on('message', (d) => messages.push(JSON.parse(d.toString()) as Msg));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    await vi.waitFor(() => expect(messages.some((m) => m.type === 'hello')).toBe(true));
    return { ws, messages };
  };
  const textChannel = () => db.prepare("SELECT id, name FROM channels WHERE type='text' LIMIT 1").get() as { id: number; name: string };
  const voiceChannel = () => db.prepare("SELECT id, name FROM channels WHERE type='voice' LIMIT 1").get() as { id: number; name: string };
  const say = async (sender: { ws: WebSocket; messages: Msg[] }, content: string, extra: Record<string, unknown> = {}) => {
    const before = sender.messages.length;
    sender.ws.send(JSON.stringify({ type: 'chat:send', channelId: textChannel().id, content, ...extra }));
    await vi.waitFor(() => expect(sender.messages.slice(before).some((m) => m.type === 'chat:message')).toBe(true));
    const msg = sender.messages.slice(before).find((m) => m.type === 'chat:message')!;
    return (msg.message as { id: number }).id;
  };
  const settle = () => new Promise((r) => setTimeout(r, 50));

  beforeEach(async () => {
    const fake = fakeNtfy();
    published = fake.published;
    vi.stubGlobal('fetch', fake.fetchImpl);
    app = buildApp(testConfig({ push: PUSH }), ':memory:');
    await app.listen({ port: 0, host: '127.0.0.1' });
    baseUrl = `ws://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    db = (app as unknown as { db: DB }).db;
    anaCookie = await registerAndGetCookie(app, 'ana');
    betoCookie = await registerAndGetCookie(app, 'beto');
  });
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.terminate();
    await app.close();
    vi.unstubAllGlobals();
  });

  const registerBeto = async () => {
    const res = await app.inject({ method: 'POST', url: '/api/push/devices', headers: { cookie: betoCookie } });
    expect(res.statusCode).toBe(200);
    return res.json() as { server: string; topic: string };
  };

  it('needs a session and says whether push is on', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/push/devices' })).statusCode).toBe(401);
    const cfg = await app.inject({ method: 'GET', url: '/api/push/config', headers: { cookie: anaCookie } });
    expect(cfg.json()).toEqual({ enabled: true });
  });

  it('a mention reaches the mentioned user only while they are not watching the app', async () => {
    const { topic } = await registerBeto();
    const ana = await connect(anaCookie);

    await say(ana, 'hola @beto, ¿juegas?');
    await vi.waitFor(() => expect(published).toHaveLength(1));
    expect(published[0]!.body).toMatchObject({
      topic,
      title: `ana te mencionó en #${textChannel().name}`,
      message: 'hola @beto, ¿juegas?',
      tags: ['d2-mention', `ch-${textChannel().id}`],
    });

    // Connected but never said it is on screen (tray, hidden tab, old client): still pushes.
    const beto = await connect(betoCookie);
    await say(ana, '@beto ¿estás?');
    await vi.waitFor(() => expect(published).toHaveLength(2));

    // Beto has the app in front: the message shows in the chat, no push.
    beto.ws.send(JSON.stringify({ type: 'client:visibility', visible: true }));
    await settle();
    await say(ana, 'otra vez @beto');
    await settle();
    expect(published).toHaveLength(2);

    // Minimized / sent to the tray / phone app in the background: pushes again.
    beto.ws.send(JSON.stringify({ type: 'client:visibility', visible: false }));
    await settle();
    await say(ana, '@beto ¿sigues?');
    await vi.waitFor(() => expect(published).toHaveLength(3));

    // Messages without a mention do not push; the author is never notified.
    await say(ana, 'nada para nadie @ana');
    await settle();
    expect(published).toHaveLength(3);
  });

  it('one visible client is enough, whatever the others say', async () => {
    await registerBeto();
    const ana = await connect(anaCookie);
    const desktop = await connect(betoCookie);
    const hiddenTab = await connect(betoCookie);
    desktop.ws.send(JSON.stringify({ type: 'client:visibility', visible: true }));
    hiddenTab.ws.send(JSON.stringify({ type: 'client:visibility', visible: false }));
    await settle();
    await say(ana, '@beto mira');
    await settle();
    expect(published).toHaveLength(0);
    desktop.ws.terminate();
    await settle();
    await say(ana, '@beto ¿y ahora?');
    await vi.waitFor(() => expect(published).toHaveLength(1));
  });

  it('replies and @all notify too, each once', async () => {
    const { topic } = await registerBeto();
    const beto = await connect(betoCookie);
    const original = await say(beto, 'mi mensaje');
    beto.ws.terminate();
    const ana = await connect(anaCookie);

    await say(ana, 'te respondo', { replyTo: original });
    await vi.waitFor(() => expect(published).toHaveLength(1));
    expect(published[0]!.body.title).toBe(`ana te respondió en #${textChannel().name}`);

    await say(ana, '@all a cenar @beto', { replyTo: original });
    await vi.waitFor(() => expect(published).toHaveLength(2));
    await settle();
    expect(published).toHaveLength(2); // mention wins over reply and @all
    expect(published[1]!.body).toMatchObject({ topic, tags: ['d2-mention', `ch-${textChannel().id}`] });
  });

  it('«Llamar a todos» pushes a call to whoever is not in that voice channel', async () => {
    const { topic } = await registerBeto();
    const ana = await connect(anaCookie);
    ana.ws.send(JSON.stringify({ type: 'voice:ring-all', channelId: voiceChannel().id }));
    await vi.waitFor(() => expect(published).toHaveLength(1));
    expect(published[0]!.body).toMatchObject({
      topic,
      title: 'ana llama a todos',
      message: `Únete a la sala ${voiceChannel().name}`,
      tags: ['d2-ring'],
      priority: 5,
    });

    // Ringing again right away still rings in the app, but does not flood the phones.
    ana.ws.send(JSON.stringify({ type: 'voice:ring-all', channelId: voiceChannel().id }));
    await settle();
    expect(published).toHaveLength(1);
  });

  it('«Llamar a todos» pushes again once the cooldown is over', async () => {
    await registerBeto();
    const ana = await connect(anaCookie);
    const t0 = Date.now();
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(t0);
    ana.ws.send(JSON.stringify({ type: 'voice:ring-all', channelId: voiceChannel().id }));
    await vi.waitFor(() => expect(published).toHaveLength(1));
    now.mockReturnValue(t0 + RING_PUSH_COOLDOWN_MS - 1);
    ana.ws.send(JSON.stringify({ type: 'voice:ring-all', channelId: voiceChannel().id }));
    await settle();
    expect(published).toHaveLength(1);
    now.mockReturnValue(t0 + RING_PUSH_COOLDOWN_MS);
    ana.ws.send(JSON.stringify({ type: 'voice:ring-all', channelId: voiceChannel().id }));
    await vi.waitFor(() => expect(published).toHaveLength(2));
    now.mockRestore();
  });

  it('DELETE /api/push/devices/current forgets this phone', async () => {
    await registerBeto();
    const res = await app.inject({ method: 'DELETE', url: '/api/push/devices/current', headers: { cookie: betoCookie } });
    expect(res.statusCode).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM push_devices').get()).toEqual({ n: 0 });
    const ana = await connect(anaCookie);
    await say(ana, '@beto hola');
    await settle();
    expect(published).toHaveLength(0);
  });

  it('logging out stops the pushes for that phone', async () => {
    await registerBeto();
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: betoCookie } });
    const ana = await connect(anaCookie);
    await say(ana, '@beto hola');
    await settle();
    // Logging out also asks LiveKit (same stubbed fetch) to drop the session from calls: only ntfy counts here.
    expect(published.filter((p) => !String(p.url).includes('/twirp/livekit.'))).toHaveLength(0);
  });
});
