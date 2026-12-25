import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { buildApp } from '../src/index.js';
import { WS_HARD_BUFFER_BYTES, WS_SOFT_BUFFER_BYTES, shuffleInPlace, validateMediaUrl } from '../src/ws/roomHub.js';
import { FALLBACK_RING_URL } from '../src/ringTone.js';
import type { DB } from '../src/db.js';
import { saveBufferToFiles } from '../src/routes/files.js';
import { registerAndGetCookie, testConfig } from './helpers.js';

type Msg = { type: string; [k: string]: unknown };

/** WebSocket test client that buffers every message so none are missed. */
class TestClient {
  readonly ws: WebSocket;
  readonly messages: Msg[] = [];
  private waiters: Array<{ pred: (m: Msg) => boolean; resolve: (m: Msg) => void }> = [];
  readonly opened: Promise<void>;
  readonly closed: Promise<{ code: number; reason: string }>;

  constructor(url: string, headers: Record<string, string> = {}) {
    this.ws = new WebSocket(url, { headers });
    this.opened = new Promise((resolve, reject) => {
      this.ws.once('open', () => resolve());
      this.ws.once('error', reject);
    });
    this.closed = new Promise((resolve) => {
      this.ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    this.ws.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as Msg;
      this.messages.push(msg);
      this.waiters = this.waiters.filter((w) => {
        if (w.pred(msg)) {
          w.resolve(msg);
          return false;
        }
        return true;
      });
    });
  }

  /** Resolves with the first message (past or future) after `fromIndex` matching the predicate. */
  next(pred: (m: Msg) => boolean, fromIndex = 0, timeoutMs = 3000): Promise<Msg> {
    const existing = this.messages.slice(fromIndex).find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for message')), timeoutMs);
      this.waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  }

  /** Sends a message and waits for the first matching reply received after sending. */
  async request(payload: unknown, pred: (m: Msg) => boolean): Promise<Msg> {
    const mark = this.messages.length;
    this.send(payload);
    return this.next(pred, mark);
  }

  send(payload: unknown) {
    this.ws.send(JSON.stringify(payload));
  }

  close() {
    this.ws.close();
  }
}

const presenceUsernames = (m: Msg) => (m.users as { username: string }[]).map((u) => u.username).sort();

describe('WebSocket hub', () => {
  let app: FastifyInstance;
  let db: DB;
  let baseUrl: string;
  let anaCookie: string;
  let betoCookie: string;
  const clients: TestClient[] = [];

  const connect = async (cookie?: string, extraHeaders: Record<string, string> = {}) => {
    const c = new TestClient(`${baseUrl}/ws`, { ...(cookie ? { cookie } : {}), ...extraHeaders });
    clients.push(c);
    await c.opened;
    return c;
  };

  const connectReady = async (cookie: string) => {
    const c = await connect(cookie);
    await c.next((m) => m.type === 'hello');
    await c.next((m) => m.type === 'playlist:state');
    return c;
  };

  beforeEach(async () => {
    app = buildApp(testConfig({ allowedOrigins: ['https://amigos.duckdns.org:44321'] }), ':memory:');
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    baseUrl = `ws://127.0.0.1:${address.port}`;
    db = (app as unknown as { db: DB }).db;
    anaCookie = await registerAndGetCookie(app, 'ana'); // admin
    betoCookie = await registerAndGetCookie(app, 'beto'); // member
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) c.ws.terminate();
    await app.close();
  });

  const textChannelId = () => (db.prepare("SELECT id FROM channels WHERE type='text' LIMIT 1").get() as { id: number }).id;
  const queueRows = () => (db.prepare('SELECT COUNT(*) AS n FROM playlist_items').get() as { n: number }).n;

  it('closes with 4001 when no session cookie/token is provided', async () => {
    const c = await connect();
    expect((await c.closed).code).toBe(4001);
  });

  it('closes with 4001 for an invalid token', async () => {
    const c = await connect('d2_session=not.a.valid-token');
    expect((await c.closed).code).toBe(4001);
  });

  it('ignores a token in the query string (it would end up in access logs): only the cookie counts', async () => {
    const token = anaCookie.replace('d2_session=', '');
    const c = new TestClient(`${baseUrl}/ws?token=${encodeURIComponent(token)}`);
    clients.push(c);
    expect((await c.closed).code).toBe(4001);
  });

  it('rejects a disallowed browser Origin with 4003', async () => {
    const c = await connect(anaCookie, { origin: 'https://evil.example.com' });
    expect((await c.closed).code).toBe(4003);
    const ok = await connect(anaCookie, { origin: 'https://amigos.duckdns.org:44321' });
    expect((await ok.next((m) => m.type === 'hello')).type).toBe('hello');
  });

  it('sends the words for everyone on hello, live updates, and flags chat messages that use them', async () => {
    const ana = await connectReady(anaCookie);
    const beto = await connect(betoCookie);
    const hello = await beto.next((m) => m.type === 'hello');
    expect(hello.mentionsEveryone).toEqual(['all']);
    await beto.next((m) => m.type === 'playlist:state');
    const channelId = textChannelId();

    let mark = beto.messages.length;
    await ana.request({ type: 'chat:send', channelId, content: 'hola @ALL' }, (m) => m.type === 'chat:message');
    expect((await beto.next((m) => m.type === 'chat:message', mark)).mentionsEveryone).toBe(true);

    mark = beto.messages.length;
    const res = await app.inject({ method: 'PUT', url: '/api/mentions', payload: { everyone: ['todos', 'raza'] }, headers: { cookie: anaCookie } });
    expect(res.statusCode).toBe(200);
    expect((await beto.next((m) => m.type === 'mentions:updated', mark)).everyone).toEqual(['todos', 'raza']);

    mark = beto.messages.length;
    await ana.request({ type: 'chat:send', channelId, content: '@all ya no vale' }, (m) => m.type === 'chat:message');
    expect((await beto.next((m) => m.type === 'chat:message', mark)).mentionsEveryone).toBe(false);
    mark = beto.messages.length;
    await ana.request({ type: 'chat:send', channelId, content: 'a cenar @Raza' }, (m) => m.type === 'chat:message');
    const flagged = await beto.next((m) => m.type === 'chat:message', mark);
    expect(flagged.mentionsEveryone).toBe(true);
    expect((flagged.message as { content: string }).content).toBe('a cenar @Raza'); // the word as typed
  });

  it('persists chat:send and broadcasts chat:message to all clients', async () => {
    const ana = await connectReady(anaCookie);
    const beto = await connectReady(betoCookie);
    const channelId = textChannelId();
    const betoMark = beto.messages.length;

    const echoed = await ana.request({ type: 'chat:send', channelId, content: 'hola' }, (m) => m.type === 'chat:message');
    const received = await beto.next((m) => m.type === 'chat:message', betoMark);

    expect(echoed.message).toMatchObject({ channelId, content: 'hola', username: 'ana' });
    expect(received.message).toEqual(echoed.message);

    const row = db.prepare('SELECT content, channel_id FROM messages').get() as { content: string; channel_id: number };
    expect(row).toEqual({ content: 'hola', channel_id: channelId });
  });

  it('relays chat:typing to the other users only, and marks the sender as having read their message', async () => {
    const ana = await connectReady(anaCookie);
    const beto = await connectReady(betoCookie);
    const channelId = textChannelId();
    const betoMark = beto.messages.length;
    ana.ws.send(JSON.stringify({ type: 'chat:typing', channelId }));
    const typing = await beto.next((m) => m.type === 'chat:typing', betoMark);
    expect(typing).toMatchObject({ channelId, username: 'ana' });
    // Unknown channel: ignored silently.
    ana.ws.send(JSON.stringify({ type: 'chat:typing', channelId: 9999 }));
    const echoed = await ana.request({ type: 'chat:send', channelId, content: 'leído' }, (m) => m.type === 'chat:message');
    expect(ana.messages.some((m) => m.type === 'chat:typing')).toBe(false);
    const read = db.prepare('SELECT last_read_id AS id FROM channel_reads WHERE channel_id = ?').get(channelId) as { id: number };
    expect(read.id).toBe((echoed.message as { id: number }).id);
  });

  it('acks chat:send by clientId and never duplicates a retry, even on a new connection', async () => {
    const channelId = textChannelId();
    const first = await connectReady(anaCookie);
    const payload = { type: 'chat:send', channelId, content: 'con adjunto', attachmentUrl: '/api/uploads/abcdef12', clientId: 'retry-abc-123' };
    const echoed = await first.request(payload, (m) => m.type === 'chat:message');
    expect(echoed.clientId).toBe('retry-abc-123');
    // The network drops before the client saw the ack: it reconnects and retries the same send.
    first.ws.terminate();
    const again = await connectReady(anaCookie);
    const mark = again.messages.length;
    const ack = await again.request(payload, (m) => m.type === 'chat:ack' || m.type === 'chat:message');
    expect(ack).toMatchObject({ type: 'chat:ack', clientId: 'retry-abc-123', messageId: (echoed.message as { id: number }).id, channelId });
    await new Promise((r) => setTimeout(r, 50));
    expect(again.messages.slice(mark).some((m) => m.type === 'chat:message')).toBe(false);
    expect((db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n).toBe(1);

    // Same id from another user is a different message; errors echo the clientId.
    const beto = await connectReady(betoCookie);
    await beto.request({ ...payload, attachmentUrl: undefined }, (m) => m.type === 'chat:message');
    expect((db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n).toBe(2);
    const err = await beto.request({ type: 'chat:send', channelId, content: ' ', clientId: 'empty-msg-1' }, (m) => m.type === 'error');
    expect(err).toMatchObject({ code: 'INVALID_MESSAGE', requestType: 'chat:send', clientId: 'empty-msg-1' });
  });

  it('rejects chat to unknown/voice channels and empty content', async () => {
    const ana = await connectReady(anaCookie);
    const voiceId = (db.prepare("SELECT id FROM channels WHERE type='voice' LIMIT 1").get() as { id: number }).id;
    for (const payload of [
      { type: 'chat:send', channelId: 9999, content: 'x' },
      { type: 'chat:send', channelId: voiceId, content: 'x' },
      { type: 'chat:send', channelId: textChannelId(), content: '   ' },
    ]) {
      const err = await ana.request(payload, (m) => m.type === 'error');
      expect(err.code).toMatch(/INVALID_CHANNEL|INVALID_MESSAGE/);
    }
    expect((db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n).toBe(0);
  });

  it('NSFW channel: content only reaches users who accepted; the rest just get an unread hint', async () => {
    const userId = (name: string) => (db.prepare('SELECT id FROM users WHERE username = ?').get(name) as { id: number }).id;
    const channelId = Number(
      db.prepare("INSERT INTO channels (name, type, position, created_at, nsfw) VALUES ('adultos', 'text', 5, 0, 1)").run()
        .lastInsertRowid,
    );
    db.prepare('INSERT INTO nsfw_acks (user_id, channel_id, accepted_at) VALUES (?, ?, 0)').run(userId('ana'), channelId);
    const ana = await connectReady(anaCookie);
    const beto = await connectReady(betoCookie);

    // Beto has not accepted: he cannot write, type, react or pin there.
    const err = await beto.request({ type: 'chat:send', channelId, content: 'hola', clientId: 'nsfw-send-1' }, (m) => m.type === 'error');
    expect(err).toMatchObject({ code: 'NSFW_NOT_ACCEPTED', clientId: 'nsfw-send-1' });

    const betoMark = beto.messages.length;
    ana.ws.send(JSON.stringify({ type: 'chat:typing', channelId }));
    const echoed = await ana.request({ type: 'chat:send', channelId, content: 'secreto' }, (m) => m.type === 'chat:message');
    const messageId = (echoed.message as { id: number }).id;
    const hint = await beto.next((m) => m.type === 'chat:activity', betoMark);
    expect(hint).toEqual({ type: 'chat:activity', channelId, messageId, userId: userId('ana') });

    const reactErr = await beto.request({ type: 'chat:react', messageId, emoji: '👍' }, (m) => m.type === 'error');
    expect(reactErr.code).toBe('NSFW_NOT_ACCEPTED');
    await ana.request({ type: 'chat:react', messageId, emoji: '🔥' }, (m) => m.type === 'chat:reactions');
    await ana.request({ type: 'chat:edit', messageId, content: 'editado' }, (m) => m.type === 'chat:edited');
    await ana.request({ type: 'chat:pin', messageId }, (m) => m.type === 'chat:pinned');
    await new Promise((r) => setTimeout(r, 50));
    const seen = beto.messages.slice(betoMark);
    expect(seen.map((m) => m.type).filter((t) => t.startsWith('chat:'))).toEqual(['chat:activity']);
    expect(JSON.stringify(seen)).not.toMatch(/secreto|editado|🔥/);

    // After accepting, Beto gets everything.
    db.prepare('INSERT INTO nsfw_acks (user_id, channel_id, accepted_at) VALUES (?, ?, 0)').run(userId('beto'), channelId);
    const mark2 = beto.messages.length;
    await ana.request({ type: 'chat:send', channelId, content: 'ya puedes verlo' }, (m) => m.type === 'chat:message');
    const full = await beto.next((m) => m.type === 'chat:message', mark2);
    expect(full.message).toMatchObject({ content: 'ya puedes verlo' });
    await beto.request({ type: 'chat:send', channelId, content: 'gracias' }, (m) => m.type === 'chat:message');
  });

  it('rejects javascript:/file:// playlist URLs without modifying or broadcasting the queue', async () => {
    const ana = await connectReady(anaCookie);
    const beto = await connectReady(betoCookie);
    const betoMark = beto.messages.length;

    for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi', 'ftp://x.com/a.mp3', 'no es url', 'https://router.lan.test/a.mp3']) {
      const err = await ana.request({ type: 'playlist:add', url }, (m) => m.type === 'error');
      expect(err.code).toBe('INVALID_URL');
    }
    // Round-trip a ping so any (incorrect) broadcast would have arrived by now.
    await beto.request({ type: 'ping' }, (m) => m.type === 'pong');
    expect(beto.messages.slice(betoMark).some((m) => m.type === 'playlist:state')).toBe(false);
    expect(queueRows()).toBe(0);
  });

  describe('incremental playlist (playlist:patch)', () => {
    /** Connects and opts in to patches, like the current frontend does after `hello`. */
    const connectPatch = async (cookie: string) => {
      const c = await connect(cookie);
      const hello = await c.next((m) => m.type === 'hello');
      expect(hello.playlistPatch).toBe(1);
      await c.next((m) => m.type === 'playlist:state');
      const full = await c.request({ type: 'playlist:caps', patch: 1 }, (m) => m.type === 'playlist:state');
      return { c, rev: full.rev as number };
    };

    it('sends ops to clients that opted in and full states to older clients', async () => {
      const { c: ana, rev } = await connectPatch(anaCookie);
      const beto = await connectReady(betoCookie); // older client: never sends playlist:caps
      const betoMark = beto.messages.length;

      const add = await ana.request({ type: 'playlist:add', url: 'https://example.com/a.mp3', title: 'A' }, (m) => m.type.startsWith('playlist:'));
      expect(add).toMatchObject({ type: 'playlist:patch', rev: rev + 1, playback: { currentIndex: 0, isPlaying: false } });
      const ops = add.ops as Array<{ op: string; items: Array<{ id: number; title: string }> }>;
      expect(ops).toHaveLength(1);
      expect(ops[0]).toMatchObject({ op: 'add', items: [{ title: 'A', url: 'https://example.com/a.mp3' }] });
      const id = ops[0]!.items[0]!.id;

      const play = await ana.request({ type: 'playlist:control', action: 'play' }, (m) => m.type === 'playlist:patch');
      expect(play).toMatchObject({ rev: rev + 2, ops: [], playback: { isPlaying: true } });
      expect(JSON.stringify(play).length).toBeLessThan(300);

      const removed = await ana.request({ type: 'playlist:remove', itemId: id }, (m) => m.type === 'playlist:patch');
      expect(removed).toMatchObject({ rev: rev + 3, ops: [{ op: 'remove', id }] });

      // The older client got a whole state for each change.
      await beto.request({ type: 'ping' }, (m) => m.type === 'pong');
      const states = beto.messages.slice(betoMark).filter((m) => m.type === 'playlist:state');
      expect(states).toHaveLength(3);
      expect(beto.messages.slice(betoMark).some((m) => m.type === 'playlist:patch')).toBe(false);

      // After a gap the client asks for everything again.
      const sync = await ana.request({ type: 'playlist:sync' }, (m) => m.type === 'playlist:state');
      expect(sync.rev).toBe(rev + 3);
    });

    it('describes moves, shuffles and clears as ops', async () => {
      const { c: ana } = await connectPatch(anaCookie);
      const items = ['a', 'b', 'c'].map((n) => ({ url: `https://example.com/${n}.mp3`, title: n }));
      const added = await ana.request({ type: 'playlist:addMany', items }, (m) => m.type === 'playlist:patch');
      const ids = (added.ops as Array<{ items: Array<{ id: number }> }>)[0]!.items.map((i) => i.id);
      const moved = await ana.request({ type: 'playlist:move', itemId: ids[2], toIndex: 0 }, (m) => m.type === 'playlist:patch');
      expect(moved.ops).toEqual([{ op: 'move', id: ids[2], toIndex: 0 }]);
      const shuffled = await ana.request({ type: 'playlist:shuffle' }, (m) => m.type === 'playlist:patch');
      expect((shuffled.ops as Array<{ op: string; ids: number[] }>)[0]!.op).toBe('order');
      expect([...(shuffled.ops as Array<{ ids: number[] }>)[0]!.ids].sort()).toEqual([...ids].sort());
      const cleared = await ana.request({ type: 'playlist:clear' }, (m) => m.type === 'playlist:patch');
      expect(cleared).toMatchObject({ ops: [{ op: 'clear' }], playback: { currentIndex: -1 } });
    });

    describe('slow clients', () => {
      const proto = WebSocket.prototype as unknown as object;
      const original = Object.getOwnPropertyDescriptor(proto, 'bufferedAmount')!;
      /** Server-side sockets (by the client's local port) that pretend to have this much pending. */
      const pending = new Map<number, number>();
      const serverPortOf = (c: TestClient) => (c.ws as unknown as { _socket: { localPort: number } })._socket.localPort;

      beforeEach(() => {
        Object.defineProperty(proto, 'bufferedAmount', {
          configurable: true,
          get(this: { _socket?: { remotePort?: number } }) {
            const fake = pending.get(this._socket?.remotePort ?? -1);
            return fake ?? original.get!.call(this);
          },
        });
      });
      afterEach(() => {
        Object.defineProperty(proto, 'bufferedAmount', original);
        pending.clear();
      });

      it('skips intermediate states for a backed-up client and sends the latest once it drains', async () => {
        const ana = await connectReady(anaCookie);
        const beto = await connectReady(betoCookie);
        pending.set(serverPortOf(beto), WS_SOFT_BUFFER_BYTES + 1);
        const betoMark = beto.messages.length;
        for (const n of ['a', 'b', 'c']) {
          await ana.request({ type: 'playlist:add', url: `https://example.com/${n}.mp3`, title: n }, (m) => m.type === 'playlist:state');
        }
        await new Promise((r) => setTimeout(r, 50));
        expect(beto.messages.slice(betoMark).some((m) => m.type === 'playlist:state')).toBe(false);

        pending.delete(serverPortOf(beto));
        const latest = await beto.next((m) => m.type === 'playlist:state', betoMark, 3000);
        expect((latest.state as { queue: unknown[] }).queue).toHaveLength(3);
        expect(beto.messages.slice(betoMark).filter((m) => m.type === 'playlist:state')).toHaveLength(1);
      });

      it('drops a client that is hopelessly behind', async () => {
        const ana = await connectReady(anaCookie);
        const beto = await connectReady(betoCookie);
        pending.set(serverPortOf(beto), WS_HARD_BUFFER_BYTES + 1);
        ana.send({ type: 'chat:typing', channelId: textChannelId() });
        await ana.request({ type: 'playlist:add', url: 'https://example.com/a.mp3', title: 'a' }, (m) => m.type === 'playlist:state');
        const closed = await beto.closed;
        expect(closed.code).toBe(1006);
      });
    });
  });

  it('playlist:addMany adds valid tracks in one broadcast, skips bad URLs and can start playback', async () => {
    const ana = await connectReady(anaCookie);
    const beto = await connectReady(betoCookie);
    const items = [
      { url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'Uno' },
      { url: 'javascript:alert(1)', title: 'Malo' },
      { url: 'https://nas.lan.test/a.mp3', title: 'Red local' },
      { url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb' },
    ];
    await ana.request({ type: 'playlist:add', url: 'https://example.com/previa.mp3', title: 'Previa' }, (m) => m.type === 'playlist:state');
    const res = await ana.request({ type: 'playlist:addMany', items, play: true }, (m) => m.type === 'playlist:state' && (m.state as { queue: unknown[] }).queue.length === 3);
    const state = res.state as { queue: { title: string; addedBy: string }[]; currentIndex: number; isPlaying: boolean };
    expect(state.queue.map((i) => i.title)).toEqual(['Previa', 'Uno', 'https://www.youtube.com/watch?v=bbbbbbbbbbb']);
    expect(state.queue[1]).toMatchObject({ addedBy: 'ana' });
    expect(state.currentIndex).toBe(1);
    expect(state.isPlaying).toBe(true);
    expect(queueRows()).toBe(3);
    const seen = await beto.next((m) => m.type === 'playlist:state' && (m.state as { queue: unknown[] }).queue.length === 3);
    expect((seen.state as { currentIndex: number }).currentIndex).toBe(1);

    for (const bad of [{ items: [] }, { items: 'x' }, { items: [{ url: 'file:///etc/passwd' }] }]) {
      const err = await ana.request({ type: 'playlist:addMany', ...bad }, (m) => m.type === 'error');
      expect(err.code).toMatch(/INVALID_ACTION|INVALID_URL/);
    }
    expect(queueRows()).toBe(3);
  });

  it('playlist:addMany accepts a full 200-track import (> 16 KB frame) without dropping the connection', async () => {
    const ana = await connectReady(anaCookie);
    const beto = await connectReady(betoCookie);
    // Realistic YouTube import: long, non-ASCII titles push one frame well past the old 16 KB limit.
    const items = Array.from({ length: 200 }, (_, i) => ({
      url: `https://www.youtube.com/watch?v=${String(i).padStart(11, 'x')}`,
      title: `${i} · ${'Canción larguísima con acentos ñ — 日本語のタイトル '.repeat(4)}`.slice(0, 200),
    }));
    const payload = JSON.stringify({ type: 'playlist:addMany', items });
    expect(Buffer.byteLength(payload)).toBeGreaterThan(16 * 1024);
    const t0 = Date.now();
    const res = await ana.request({ type: 'playlist:addMany', items }, (m) => m.type === 'playlist:state' || m.type === 'error');
    expect(res.type).toBe('playlist:state');
    expect((res.state as { queue: unknown[] }).queue).toHaveLength(200);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(queueRows()).toBe(200);
    expect(ana.ws.readyState).toBe(WebSocket.OPEN);
    await beto.next((m) => m.type === 'playlist:state' && (m.state as { queue: unknown[] }).queue.length === 200);
    // Exactly one broadcast for the whole batch.
    expect(beto.messages.filter((m) => m.type === 'playlist:state' && (m.state as { queue: unknown[] }).queue.length > 0)).toHaveLength(1);
  });

  it('adds to the playlist and applies play control with authoritative server state', async () => {
    const ana = await connectReady(anaCookie);
    const beto = await connectReady(betoCookie);

    const added = await ana.request(
      { type: 'playlist:add', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Track' },
      (m) => m.type === 'playlist:state',
    );
    const addedState = added.state as { queue: { url: string; title: string; addedBy: string }[]; currentIndex: number };
    expect(addedState.queue).toHaveLength(1);
    expect(addedState.queue[0]).toMatchObject({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Track', addedBy: 'ana' });
    expect(addedState.currentIndex).toBe(0);
    expect(queueRows()).toBe(1);
    // Make sure beto has already received the "add" broadcast before controlling playback.
    await beto.next((m) => m.type === 'playlist:state' && (m.state as { queue: unknown[] }).queue.length === 1);

    const betoMark = beto.messages.length;
    const before = Date.now();
    const played = await beto.request({ type: 'playlist:control', action: 'play', positionSec: 12 }, (m) => m.type === 'playlist:state');
    const state = played.state as { isPlaying: boolean; positionSec: number; updatedAtMs: number; currentIndex: number };
    expect(state).toMatchObject({ isPlaying: true, positionSec: 12, currentIndex: 0 });
    expect(state.updatedAtMs).toBeGreaterThanOrEqual(before);
    expect(state.updatedAtMs).toBeLessThanOrEqual(Date.now());
    expect(typeof played.serverNowMs).toBe('number');

    const anaSaw = await ana.next((m) => m.type === 'playlist:state' && (m.state as { isPlaying: boolean }).isPlaying);
    expect(anaSaw.state).toEqual(played.state);
    expect(betoMark).toBeLessThan(beto.messages.length);

    const paused = await ana.request({ type: 'playlist:control', action: 'pause', positionSec: 20 }, (m) => m.type === 'playlist:state');
    expect(paused.state).toMatchObject({ isPlaying: false, positionSec: 20 });
  });

  it('sends current playlist state to newly connected clients', async () => {
    const ana = await connectReady(anaCookie);
    await ana.request({ type: 'playlist:add', url: 'https://example.com/song.mp3' }, (m) => m.type === 'playlist:state');
    const beto = await connectReady(betoCookie);
    const initial = await beto.next((m) => m.type === 'playlist:state');
    expect((initial.state as { queue: unknown[] }).queue).toHaveLength(1);
  });

  it('persists the playlist queue across restarts (file-backed DB)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'd2-test-'));
    const dbFile = join(dir, 'sub', 'test.db');
    try {
      const first = buildApp(testConfig(), dbFile);
      await first.listen({ port: 0, host: '127.0.0.1' });
      const port = (first.server.address() as { port: number }).port;
      const cookie = await registerAndGetCookie(first, 'carla');
      const c = new TestClient(`ws://127.0.0.1:${port}/ws`, { cookie });
      clients.push(c);
      await c.opened;
      await c.request({ type: 'playlist:add', url: 'https://example.com/persist.mp3', title: 'P' }, (m) => m.type === 'playlist:state');
      await first.close();

      const second = buildApp(testConfig(), dbFile);
      await second.ready();
      expect(second.hub.getPlaylistState().queue.map((q) => q.title)).toEqual(['P']);
      expect(second.hub.getPlaylistState().currentIndex).toBe(0);
      await second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports next/remove and restricts playlist:clear to admins (FORBIDDEN)', async () => {
    const ana = await connectReady(anaCookie);
    const beto = await connectReady(betoCookie);
    await ana.request({ type: 'playlist:add', url: 'https://example.com/a.mp3', title: 'A' }, (m) => m.type === 'playlist:state');
    const s2 = await ana.request({ type: 'playlist:add', url: 'https://example.com/b.mp3', title: 'B' }, (m) => m.type === 'playlist:state');
    const [itemA] = (s2.state as { queue: { id: number }[] }).queue;
    await beto.next((m) => m.type === 'playlist:state' && (m.state as { queue: unknown[] }).queue.length === 2);

    const next = await beto.request({ type: 'playlist:control', action: 'next' }, (m) => m.type === 'playlist:state');
    expect(next.state).toMatchObject({ currentIndex: 1, positionSec: 0 });

    // At the end of the queue it loops back to the first track and keeps playing.
    await beto.request({ type: 'playlist:control', action: 'play' }, (m) => m.type === 'playlist:state');
    const itemB = (s2.state as { queue: { id: number }[] }).queue[1]!;
    const looped = await beto.request({ type: 'playlist:ended', itemId: itemB.id }, (m) => m.type === 'playlist:state');
    expect(looped.state).toMatchObject({ currentIndex: 0, positionSec: 0, isPlaying: true });
    await beto.request({ type: 'playlist:control', action: 'next' }, (m) => m.type === 'playlist:state');

    const forbiddenRemove = await beto.request({ type: 'playlist:remove', itemId: itemA!.id }, (m) => m.type === 'error');
    expect(forbiddenRemove.code).toBe('FORBIDDEN');

    const forbidden = await beto.request({ type: 'playlist:clear' }, (m) => m.type === 'error');
    expect(forbidden).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(queueRows()).toBe(2);

    const queueLen = (n: number) => (m: { type: string; [k: string]: unknown }) =>
      m.type === 'playlist:state' && (m.state as { queue: unknown[] }).queue.length === n;
    const removed = await ana.request({ type: 'playlist:remove', itemId: itemA!.id }, queueLen(1));
    expect(removed.state).toMatchObject({ currentIndex: 0 });
    expect((removed.state as { queue: { title: string }[] }).queue.map((q) => q.title)).toEqual(['B']);

    const cleared = await ana.request({ type: 'playlist:clear' }, queueLen(0));
    expect(cleared.state).toMatchObject({ queue: [], currentIndex: -1, isPlaying: false });
    expect(queueRows()).toBe(0);
  });

  type QueueState = {
    queue: { id: number; title: string }[];
    currentIndex: number;
    isPlaying: boolean;
    positionSec: number;
    updatedAtMs: number;
  };
  const titles = (s: unknown) => (s as QueueState).queue.map((q) => q.title);

  const addTracks = async (c: TestClient, names: string[]) => {
    let last!: Msg;
    for (const [i, title] of names.entries()) {
      last = await c.request(
        { type: 'playlist:add', url: `https://example.com/${title}.mp3`, title },
        (m) => m.type === 'playlist:state' && (m.state as QueueState).queue.length === i + 1,
      );
    }
    return last.state as QueueState;
  };
  const idOf = (s: QueueState, title: string) => s.queue.find((q) => q.title === title)!.id;
  const dbOrder = () =>
    (db.prepare('SELECT title FROM playlist_items ORDER BY position, id').all() as { title: string }[]).map((r) => r.title);

  it('playlist:move reorders before/after the current track keeping currentIndex on the same track', async () => {
    const ana = await connectReady(anaCookie);
    const s = await addTracks(ana, ['A', 'B', 'C', 'D']);
    // Current = A (index 0). Move D to the front: current follows A to index 1.
    const m1 = await ana.request({ type: 'playlist:move', itemId: idOf(s, 'D'), toIndex: 0 }, (m) => m.type === 'playlist:state');
    expect(titles(m1.state)).toEqual(['D', 'A', 'B', 'C']);
    expect((m1.state as QueueState).currentIndex).toBe(1);
    expect(dbOrder()).toEqual(['D', 'A', 'B', 'C']);
    // Move D (before current) to the end: current goes back to index 0.
    const m2 = await ana.request({ type: 'playlist:move', itemId: idOf(s, 'D'), toIndex: 3 }, (m) => m.type === 'playlist:state');
    expect(titles(m2.state)).toEqual(['A', 'B', 'C', 'D']);
    expect((m2.state as QueueState).currentIndex).toBe(0);
    // Move C (after current) to the front position 0: A shifts to index 1.
    const m3 = await ana.request({ type: 'playlist:move', itemId: idOf(s, 'C'), toIndex: 0 }, (m) => m.type === 'playlist:state');
    expect(titles(m3.state)).toEqual(['C', 'A', 'B', 'D']);
    expect((m3.state as QueueState).currentIndex).toBe(1);
    // Move B (after current) to after D: current stays at index 1.
    const m4 = await ana.request({ type: 'playlist:move', itemId: idOf(s, 'B'), toIndex: 3 }, (m) => m.type === 'playlist:state');
    expect(titles(m4.state)).toEqual(['C', 'A', 'D', 'B']);
    expect((m4.state as QueueState).currentIndex).toBe(1);
    expect(dbOrder()).toEqual(['C', 'A', 'D', 'B']);
  });

  it('playlist:move of the current track makes currentIndex follow it', async () => {
    const ana = await connectReady(anaCookie);
    const s = await addTracks(ana, ['A', 'B', 'C']);
    const moved = await ana.request({ type: 'playlist:move', itemId: idOf(s, 'A'), toIndex: 2 }, (m) => m.type === 'playlist:state');
    expect(titles(moved.state)).toEqual(['B', 'C', 'A']);
    expect((moved.state as QueueState).currentIndex).toBe(2);
  });

  it('playlist:move is allowed for a member who is neither admin nor owner', async () => {
    const ana = await connectReady(anaCookie);
    const beto = await connectReady(betoCookie);
    const s = await addTracks(ana, ['A', 'B']);
    const moved = await beto.request({ type: 'playlist:move', itemId: idOf(s, 'B'), toIndex: 0 }, (m) => m.type === 'error' || (m.type === 'playlist:state' && titles(m.state)[0] === 'B'));
    expect(moved.type).toBe('playlist:state');
    expect(titles(moved.state)).toEqual(['B', 'A']);
  });

  it('playlist:move to the same position changes nothing', async () => {
    const ana = await connectReady(anaCookie);
    const s = await addTracks(ana, ['A', 'B', 'C']);
    const same = await ana.request({ type: 'playlist:move', itemId: idOf(s, 'B'), toIndex: 1 }, (m) => m.type === 'error' || m.type === 'playlist:state');
    expect(same.type).toBe('playlist:state');
    expect(titles(same.state)).toEqual(['A', 'B', 'C']);
    expect(dbOrder()).toEqual(['A', 'B', 'C']);
  });

  it('playlist:move rejects unknown items and invalid indexes', async () => {
    const ana = await connectReady(anaCookie);
    const s = await addTracks(ana, ['A', 'B']);
    const err = (payload: unknown) => ana.request(payload, (m) => m.type === 'error');
    expect((await err({ type: 'playlist:move', itemId: 99999, toIndex: 0 })).code).toBe('NOT_FOUND');
    expect((await err({ type: 'playlist:move', toIndex: 0 })).code).toBe('NOT_FOUND');
    const itemId = idOf(s, 'A');
    for (const toIndex of [-1, 2, 0.5, '1', null, undefined, Number.NaN]) {
      expect((await err({ type: 'playlist:move', itemId, toIndex })).code).toBe('INVALID_ACTION');
    }
    expect(dbOrder()).toEqual(['A', 'B']);
    expect(app.hub.getPlaylistState().queue.map((q) => q.title)).toEqual(['A', 'B']);
  });

  it('playlist:move keeps the real playback position and add still appends at the end', async () => {
    const ana = await connectReady(anaCookie);
    const s = await addTracks(ana, ['A', 'B', 'C']);
    const played = await ana.request({ type: 'playlist:control', action: 'play', positionSec: 42 }, (m) => m.type === 'playlist:state');
    const before = played.state as QueueState;
    const moved = await ana.request({ type: 'playlist:move', itemId: idOf(s, 'C'), toIndex: 0 }, (m) => m.type === 'playlist:state');
    const after = moved.state as QueueState;
    expect(after.currentIndex).toBe(1);
    expect(after.isPlaying).toBe(true);
    expect(after.positionSec).toBe(before.positionSec);
    expect(after.updatedAtMs).toBe(before.updatedAtMs);

    const added = await ana.request(
      { type: 'playlist:add', url: 'https://example.com/D.mp3', title: 'D' },
      (m) => m.type === 'playlist:state' && (m.state as QueueState).queue.length === 4,
    );
    expect(titles(added.state)).toEqual(['C', 'A', 'B', 'D']);
    expect(dbOrder()).toEqual(['C', 'A', 'B', 'D']);
  });

  it('playlist:shuffle mixes the queue keeping the current track first and still playing', async () => {
    const ana = await connectReady(anaCookie);
    const names = Array.from({ length: 12 }, (_, i) => `T${i}`);
    const s = await addTracks(ana, names);
    // Current = T5, playing at 42 s.
    await ana.request({ type: 'playlist:control', action: 'select', index: 5 }, (m) => m.type === 'playlist:state');
    const played = await ana.request({ type: 'playlist:control', action: 'play', positionSec: 42 }, (m) => m.type === 'playlist:state');
    const before = played.state as QueueState;
    const shuffled = await ana.request({ type: 'playlist:shuffle' }, (m) => m.type === 'playlist:state');
    const after = shuffled.state as QueueState;
    expect(after.queue[0]!.id).toBe(idOf(s, 'T5'));
    expect(after.currentIndex).toBe(0);
    expect(after.isPlaying).toBe(true);
    expect(after.positionSec).toBe(before.positionSec);
    expect(after.updatedAtMs).toBe(before.updatedAtMs);
    // Same tracks, nothing lost or duplicated, and the new order is persisted.
    expect([...titles(after)].sort()).toEqual([...names].sort());
    expect(dbOrder()).toEqual(titles(after));
  });

  it('playlist:shuffle is allowed for any member and is a no-op on tiny queues', async () => {
    const ana = await connectReady(anaCookie);
    const beto = await connectReady(betoCookie);
    const queueLen = (n: number) => (m: Msg) => m.type === 'playlist:state' && (m.state as QueueState).queue.length === n;
    const one = await addTracks(ana, ['A']);
    expect(one.queue).toHaveLength(1);
    // Beto must have seen Ana's broadcast before asking, or a late copy would answer his request.
    await beto.next(queueLen(1));
    const r1 = await beto.request({ type: 'playlist:shuffle' }, (m) => m.type === 'error' || m.type === 'playlist:state');
    expect(r1.type).toBe('playlist:state');
    expect(titles(r1.state)).toEqual(['A']);
    expect((r1.state as QueueState).currentIndex).toBe(0);
    const betoMark = beto.messages.length;
    const empty = await ana.request({ type: 'playlist:clear' }, queueLen(0));
    expect(titles(empty.state)).toEqual([]);
    await beto.next(queueLen(0), betoMark);
    const r2 = await beto.request({ type: 'playlist:shuffle' }, (m) => m.type === 'error' || m.type === 'playlist:state');
    expect(r2.type).toBe('playlist:state');
    expect((r2.state as QueueState).currentIndex).toBe(-1);
  });

  it('shuffleInPlace keeps every element', () => {
    const list = [1, 2, 3, 4, 5];
    let k = 0;
    const seq = [0.9, 0.1, 0.5, 0.3];
    shuffleInPlace(list, () => seq[k++ % seq.length]!);
    expect([...list].sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('playlist:move order survives recreating the hub with the same database', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'd2-test-'));
    const dbFile = join(dir, 'sub', 'test.db');
    try {
      const first = buildApp(testConfig(), dbFile);
      await first.listen({ port: 0, host: '127.0.0.1' });
      const port = (first.server.address() as { port: number }).port;
      const cookie = await registerAndGetCookie(first, 'carla');
      const c = new TestClient(`ws://127.0.0.1:${port}/ws`, { cookie });
      clients.push(c);
      await c.opened;
      const s = await addTracks(c, ['A', 'B', 'C']);
      await c.request({ type: 'playlist:move', itemId: idOf(s, 'C'), toIndex: 0 }, (m) => m.type === 'playlist:state' && titles(m.state)[0] === 'C');
      await first.close();

      const second = buildApp(testConfig(), dbFile);
      await second.ready();
      expect(second.hub.getPlaylistState().queue.map((q) => q.title)).toEqual(['C', 'A', 'B']);
      await second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns errors for malformed JSON and unknown message types', async () => {
    const ana = await connectReady(anaCookie);
    const mark = ana.messages.length;
    ana.ws.send('{not json');
    expect((await ana.next((m) => m.type === 'error', mark)).code).toBe('BAD_REQUEST');
    expect((await ana.request({ type: 'nope' }, (m) => m.type === 'error')).code).toBe('UNKNOWN_TYPE');
  });

  it('removes users from presence on disconnect without affecting other peers', async () => {
    const ana = await connectReady(anaCookie);
    const anaMark = ana.messages.length;
    const beto = await connectReady(betoCookie);

    const both = await ana.next((m) => m.type === 'presence:state' && presenceUsernames(m).length === 2, anaMark);
    expect(presenceUsernames(both)).toEqual(['ana', 'beto']);

    const afterJoin = ana.messages.length;
    beto.close();
    await beto.closed;
    const onlyAna = await ana.next((m) => m.type === 'presence:state', afterJoin);
    expect(presenceUsernames(onlyAna)).toEqual(['ana']);

    // Ana's connection keeps working.
    const pong = await ana.request({ type: 'ping' }, (m) => m.type === 'pong');
    expect(typeof pong.serverNowMs).toBe('number');
  });

  it('keeps a user present while another of their tabs is still open', async () => {
    const ana = await connectReady(anaCookie);
    const betoTab1 = await connectReady(betoCookie);
    const betoTab2 = await connectReady(betoCookie);
    const mark = ana.messages.length;
    betoTab1.close();
    await betoTab1.closed;
    const pong = await ana.request({ type: 'ping' }, (m) => m.type === 'pong');
    expect(pong).toBeDefined();
    const presenceAfter = ana.messages.slice(mark).filter((m) => m.type === 'presence:state');
    for (const p of presenceAfter) expect(presenceUsernames(p)).toEqual(['ana', 'beto']);
    betoTab2.close();
    const gone = await ana.next((m) => m.type === 'presence:state' && presenceUsernames(m).length === 1, mark);
    expect(presenceUsernames(gone)).toEqual(['ana']);
  });

  it('tracks voice channel membership in presence', async () => {
    const ana = await connectReady(anaCookie);
    const voiceId = (db.prepare("SELECT id FROM channels WHERE type='voice' LIMIT 1").get() as { id: number }).id;
    const state = await ana.request(
      { type: 'voice:join', channelId: voiceId },
      (m) => m.type === 'presence:state' && (m.users as { voiceChannelId: number | null }[])[0]?.voiceChannelId === voiceId,
    );
    expect(state).toBeDefined();
    const left = await ana.request(
      { type: 'voice:leave' },
      (m) => m.type === 'presence:state' && (m.users as { voiceChannelId: number | null }[])[0]?.voiceChannelId === null,
    );
    expect(left).toBeDefined();
  });

  it('POST /api/voice/leave saca de la voz los sockets de esa sesión (app Android cerrada sin colgar)', async () => {
    const ana = await connectReady(anaCookie);
    const voiceId = (db.prepare("SELECT id FROM channels WHERE type='voice' LIMIT 1").get() as { id: number }).id;
    await ana.request(
      { type: 'voice:join', channelId: voiceId },
      (m) => m.type === 'presence:state' && (m.users as { voiceChannelId: number | null }[])[0]?.voiceChannelId === voiceId,
    );
    const mark = ana.messages.length;
    const res = await app.inject({ method: 'POST', url: '/api/voice/leave', headers: { cookie: anaCookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
    const left = await ana.next(
      (m) => m.type === 'presence:state' && (m.users as { voiceChannelId: number | null }[])[0]?.voiceChannelId === null,
      mark,
    );
    expect(left).toBeDefined();
  });

  it('POST /api/voice/leave pide sesión', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/voice/leave' });
    expect(res.statusCode).toBe(401);
  });

  describe('playlist:listening', () => {
    type P = { username: string; playlistListening: boolean };
    const listening = (m: Msg) =>
      (m.users as P[]).filter((u) => u.playlistListening).map((u) => u.username);

    it('marks the user as listening in presence and back', async () => {
      const ana = await connectReady(anaCookie);
      const on = await ana.request(
        { type: 'playlist:listening', listening: true },
        (m) => m.type === 'presence:state' && listening(m).includes('ana'),
      );
      expect((on.users as P[]).find((u) => u.username === 'ana')?.playlistListening).toBe(true);
      const off = await ana.request(
        { type: 'playlist:listening', listening: false },
        (m) => m.type === 'presence:state' && listening(m).length === 0,
      );
      expect(off).toBeDefined();
    });

    it('only rebroadcasts presence when the value changes, and rejects non-booleans', async () => {
      const ana = await connectReady(anaCookie);
      await ana.request(
        { type: 'playlist:listening', listening: true },
        (m) => m.type === 'presence:state' && listening(m).includes('ana'),
      );
      const mark = ana.messages.length;
      ana.send({ type: 'playlist:listening', listening: true });
      const bad = await ana.request({ type: 'playlist:listening', listening: 'yes' }, (m) => m.type === 'error');
      expect(bad.code).toBe('BAD_REQUEST');
      await ana.request({ type: 'ping' }, (m) => m.type === 'pong');
      expect(ana.messages.slice(mark).some((m) => m.type === 'presence:state')).toBe(false);
    });

    it('counts several tabs of the same user once and drops them on disconnect', async () => {
      const ana = await connectReady(anaCookie);
      const betoTab1 = await connectReady(betoCookie);
      const betoTab2 = await connectReady(betoCookie);
      betoTab1.send({ type: 'playlist:listening', listening: true });
      const both = await ana.next((m) => m.type === 'presence:state' && listening(m).includes('beto'));
      expect((both.users as P[]).filter((u) => u.username === 'beto')).toHaveLength(1);
      expect(listening(both)).toEqual(['beto']);

      // La otra pestaña sigue sin escuchar; cerrar la que escuchaba lo quita de la lista.
      const mark = ana.messages.length;
      betoTab1.close();
      await betoTab1.closed;
      const after = await ana.next((m) => m.type === 'presence:state', mark);
      expect(listening(after)).toEqual([]);
      expect((after.users as P[]).map((u) => u.username)).toContain('beto');
      betoTab2.close();
    });
  });

  it('notifies clients when an admin changes channels over REST', async () => {
    const beto = await connectReady(betoCookie);
    const mark = beto.messages.length;
    const res = await app.inject({
      method: 'POST',
      url: '/api/channels',
      headers: { cookie: anaCookie },
      payload: { name: 'musica', type: 'voice' },
    });
    expect(res.statusCode).toBe(201);
    const update = await beto.next((m) => m.type === 'channels:updated', mark);
    expect((update.channels as { name: string }[]).map((c) => c.name)).toContain('musica');
  });
  const seedSticker = () => {
    db.prepare("INSERT INTO sticker_packs (id, name, author, dir, user_id, created_at) VALUES ('pack-1','P',NULL,'p-1',NULL,1)").run();
    db.prepare("INSERT INTO stickers (id, pack_id, position, file_name, mime_type, size, animated) VALUES ('aaaaaaaa-0001','pack-1',0,'a.webp','image/webp',10,0)").run();
    return '/api/stickers/aaaaaaaa-0001/image';
  };

  it('chat:send accepts an existing sticker as attachment and rejects unknown ones', async () => {
    const url = seedSticker();
    const ana = await connectReady(anaCookie);
    const ok = await ana.request(
      { type: 'chat:send', channelId: textChannelId(), content: '', attachmentUrl: url },
      (m) => m.type === 'chat:message' || m.type === 'error',
    );
    expect(ok.type).toBe('chat:message');
    expect((ok.message as { attachmentUrl: string }).attachmentUrl).toBe(url);

    for (const bad of ['/api/stickers/bbbbbbbb-0002/image', '/api/stickers/aaaaaaaa-0001', '/api/stickers/../x/image']) {
      const err = await ana.request(
        { type: 'chat:send', channelId: textChannelId(), content: 'x', attachmentUrl: bad },
        (m) => m.type === 'error',
      );
      expect(err.code).toBe('INVALID_MESSAGE');
    }
  });
  it('rings everyone outside the channel with the built-in ring when no song is cached (no audio relay)', async () => {
    const voiceId = (db.prepare("SELECT id FROM channels WHERE type='voice' LIMIT 1").get() as { id: number }).id;
    const ana = await connectReady(anaCookie);
    const beto = await connectReady(betoCookie);
    ana.send({ type: 'voice:ring-all', channelId: voiceId });
    const ring = await beto.next((m) => m.type === 'voice:ring');
    expect(ring).toMatchObject({ channelId: voiceId, fromUsername: 'ana', audioUrl: FALLBACK_RING_URL });
    expect(String(ring.audioUrl)).not.toContain('audio-proxy');
    expect(existsSync(new URL(`../../frontend/public${FALLBACK_RING_URL}`, import.meta.url))).toBe(true);
  });

  describe('sticker reactions', () => {
    const voiceChannelId = () => (db.prepare("SELECT id FROM channels WHERE type='voice' LIMIT 1").get() as { id: number }).id;
    const isReaction = (m: Msg) => m.type === 'sticker:reaction';
    const reactOrError = (m: Msg) => m.type === 'sticker:reaction' || m.type === 'error';

    it('broadcasts to everybody in the same voice channel, sender included, and nobody else', async () => {
      seedSticker();
      const ana = await connectReady(anaCookie);
      const beto = await connectReady(betoCookie);
      const outsider = await connectReady(await registerAndGetCookie(app, 'cata'));
      ana.send({ type: 'voice:join', channelId: voiceChannelId() });
      beto.send({ type: 'voice:join', channelId: voiceChannelId() });
      await beto.next((m) => m.type === 'presence:state' && (m.users as { voiceChannelId: number | null }[]).filter((u) => u.voiceChannelId).length === 2);

      const mine = await ana.request({ type: 'sticker:react', stickerId: 'aaaaaaaa-0001' }, isReaction);
      expect(mine).toMatchObject({ userId: expect.any(Number), username: 'ana', stickerId: 'aaaaaaaa-0001', hasSound: false, voiceChannelId: voiceChannelId() });
      const theirs = await beto.next(isReaction);
      expect(theirs.reactionId).toBe(mine.reactionId);
      await new Promise((r) => setTimeout(r, 100));
      expect(outsider.messages.some(isReaction)).toBe(false);
    });

    it('forwards a valid streamId to everybody and drops malformed ones', async () => {
      seedSticker();
      const ana = await connectReady(anaCookie);
      const beto = await connectReady(betoCookie);
      ana.send({ type: 'voice:join', channelId: voiceChannelId() });
      beto.send({ type: 'voice:join', channelId: voiceChannelId() });
      await beto.next((m) => m.type === 'presence:state' && (m.users as { voiceChannelId: number | null }[]).filter((u) => u.voiceChannelId).length === 2);
      const mine = await ana.request({ type: 'sticker:react', stickerId: 'aaaaaaaa-0001', streamId: 'user-3:screen_share' }, isReaction);
      expect(mine.streamId).toBe('user-3:screen_share');
      expect((await beto.next(isReaction)).streamId).toBe('user-3:screen_share');
      // Malformed ids are dropped (the reaction still goes out, room-wide); beto's own cooldown is separate.
      for (const [i, bad] of ['a b', '<x>', 'x'.repeat(101), 42].entries()) {
        const r = await beto.request({ type: 'sticker:react', stickerId: 'aaaaaaaa-0001', streamId: bad }, reactOrError);
        if (i === 0) expect(r).toMatchObject({ type: 'sticker:reaction', streamId: null });
        else expect(r.type === 'error' && r.code === 'COOLDOWN').toBe(true);
      }
    });

    it('forwards the playlist video target used by the shared player', async () => {
      seedSticker();
      const ana = await connectReady(anaCookie);
      const beto = await connectReady(betoCookie);
      ana.send({ type: 'voice:join', channelId: voiceChannelId() });
      beto.send({ type: 'voice:join', channelId: voiceChannelId() });
      await beto.next((m) => m.type === 'presence:state' && (m.users as { voiceChannelId: number | null }[]).filter((u) => u.voiceChannelId).length === 2);
      const mine = await ana.request({ type: 'sticker:react', stickerId: 'aaaaaaaa-0001', streamId: 'playlist' }, isReaction);
      expect(mine.streamId).toBe('playlist');
      expect((await beto.next(isReaction)).streamId).toBe('playlist');
    });

    it('playlist and Neko reactions need no call and reach every connected user', async () => {
      seedSticker();
      const ana = await connectReady(anaCookie);
      const beto = await connectReady(betoCookie);
      const inVoice = await connectReady(await registerAndGetCookie(app, 'cata'));
      inVoice.send({ type: 'voice:join', channelId: voiceChannelId() });
      const mine = await ana.request({ type: 'sticker:react', stickerId: 'aaaaaaaa-0001', streamId: 'neko' }, reactOrError);
      expect(mine).toMatchObject({ type: 'sticker:reaction', streamId: 'neko' });
      expect((await beto.next(isReaction)).reactionId).toBe(mine.reactionId);
      expect((await inVoice.next(isReaction)).reactionId).toBe(mine.reactionId);
      const playlist = await beto.request({ type: 'sticker:react', stickerId: 'aaaaaaaa-0001', streamId: 'playlist' }, reactOrError);
      expect(playlist).toMatchObject({ type: 'sticker:reaction', streamId: 'playlist' });
    });

    it('cinema (Jellyfin) reactions are shared like the playlist ones', async () => {
      seedSticker();
      const ana = await connectReady(anaCookie);
      const beto = await connectReady(betoCookie);
      const mine = await ana.request({ type: 'sticker:react', stickerId: 'aaaaaaaa-0001', streamId: 'cine' }, reactOrError);
      expect(mine).toMatchObject({ type: 'sticker:reaction', streamId: 'cine' });
      expect((await beto.next(isReaction)).reactionId).toBe(mine.reactionId);
    });

    it('requires being in a voice channel and a valid sticker', async () => {
      seedSticker();
      const ana = await connectReady(anaCookie);
      const notInVoice = await ana.request({ type: 'sticker:react', stickerId: 'aaaaaaaa-0001' }, reactOrError);
      expect(notInVoice).toMatchObject({ type: 'error', code: 'INVALID_ACTION' });
      ana.send({ type: 'voice:join', channelId: voiceChannelId() });
      for (const stickerId of ['bbbbbbbb-0002', '../x', 42, null, undefined]) {
        const err = await ana.request({ type: 'sticker:react', stickerId }, reactOrError);
        expect(err).toMatchObject({ type: 'error', code: 'NOT_FOUND' });
      }
    });

    it('enforces the per-user cooldown on the server, across connections, and recovers after it', async () => {
      seedSticker();
      const first = await connectReady(anaCookie);
      const second = await connectReady(anaCookie); // same user, other tab
      first.send({ type: 'voice:join', channelId: voiceChannelId() });
      await first.next((m) => m.type === 'presence:state' && (m.users as { voiceChannelId: number | null }[]).some((u) => u.voiceChannelId));
      second.send({ type: 'voice:join', channelId: voiceChannelId() });
      await new Promise((r) => setTimeout(r, 100));
      const react = { type: 'sticker:react', stickerId: 'aaaaaaaa-0001' };
      expect((await first.request(react, reactOrError)).type).toBe('sticker:reaction');
      await second.next(isReaction); // the first reaction reached the other tab
      const blocked = await second.request(react, reactOrError);
      expect(blocked).toMatchObject({ type: 'error', code: 'COOLDOWN', status: 429 });
      expect(blocked.retryAfterMs as number).toBeGreaterThan(0);
      expect(blocked.retryAfterMs as number).toBeLessThanOrEqual(10_000);
      expect(second.messages.filter(isReaction)).toHaveLength(1); // only the first reached everyone

      // Another person is not affected.
      const beto = await connectReady(betoCookie);
      beto.send({ type: 'voice:join', channelId: voiceChannelId() });
      expect((await beto.request(react, reactOrError)).type).toBe('sticker:reaction');
    });
  });
});

describe('validateMediaUrl', () => {
  it('accepts only http(s) URLs', () => {
    expect(validateMediaUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ')?.hostname).toBe('www.youtube.com');
    expect(validateMediaUrl('http://example.com/a.mp3')).not.toBeNull();
    expect(validateMediaUrl('javascript:alert(1)')).toBeNull();
    expect(validateMediaUrl('JaVaScRiPt:alert(1)')).toBeNull();
    expect(validateMediaUrl('file:///etc/passwd')).toBeNull();
    expect(validateMediaUrl('data:text/html,<script>')).toBeNull();
    expect(validateMediaUrl('https://user:pass@example.com/')).toBeNull();
    expect(validateMediaUrl('')).toBeNull();
    expect(validateMediaUrl('https://example.com/' + 'a'.repeat(3000))).toBeNull();
  });
});

describe('chat:delete', () => {
  let app: FastifyInstance;
  let db: DB;
  let baseUrl: string;
  let filesDir: string;
  let outsideDir: string;
  const clients: TestClient[] = [];
  let cookies: Record<string, string>;

  beforeEach(async () => {
    filesDir = mkdtempSync(join(tmpdir(), 'd2-del-files-'));
    outsideDir = mkdtempSync(join(tmpdir(), 'd2-del-out-'));
    app = buildApp(testConfig({ filesDir }), ':memory:');
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    baseUrl = `ws://127.0.0.1:${address.port}`;
    db = (app as unknown as { db: DB }).db;
    cookies = {
      ana: await registerAndGetCookie(app, 'ana'), // admin
      beto: await registerAndGetCookie(app, 'beto'),
      cris: await registerAndGetCookie(app, 'cris'),
    };
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) c.ws.terminate();
    await app.close();
    rmSync(filesDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  const connectAs = async (name: string) => {
    const c = new TestClient(`${baseUrl}/ws`, { cookie: cookies[name]! });
    clients.push(c);
    await c.opened;
    await c.next((m) => m.type === 'playlist:state');
    return c;
  };
  const userId = (name: string) => (db.prepare('SELECT id FROM users WHERE username = ?').get(name) as { id: number }).id;
  const channelId = () => (db.prepare("SELECT id FROM channels WHERE type='text' LIMIT 1").get() as { id: number }).id;
  const addMessage = (user: string, attachmentUrl: string | null = null) =>
    Number(
      db
        .prepare('INSERT INTO messages (channel_id, user_id, content, attachment_url, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(channelId(), userId(user), 'hola', attachmentUrl, Date.now()).lastInsertRowid,
    );
  const messageExists = (id: number) => db.prepare('SELECT 1 FROM messages WHERE id = ?').get(id) !== undefined;
  const fileRows = () => (db.prepare('SELECT COUNT(*) AS n FROM chat_files').get() as { n: number }).n;
  const del = (c: TestClient, messageId: unknown, pred: (m: Msg) => boolean) =>
    c.request({ type: 'chat:delete', messageId }, pred);
  const deleted = (id: number) => (m: Msg) => m.type === 'chat:deleted' && m.messageId === id;
  const errorCode = (code: string) => (m: Msg) => m.type === 'error' && m.code === code;

  it('lets authors delete their own message and broadcasts it to everyone', async () => {
    const beto = await connectAs('beto');
    const cris = await connectAs('cris');
    const id = addMessage('beto');
    const mark = cris.messages.length;
    const reply = await del(beto, id, deleted(id));
    expect(reply.channelId).toBe(channelId());
    await cris.next(deleted(id), mark);
    expect(messageExists(id)).toBe(false);
  });

  it('forbids deleting someone else\'s message unless admin', async () => {
    const beto = await connectAs('beto');
    const ana = await connectAs('ana');
    const anas = addMessage('ana');
    await del(beto, anas, errorCode('FORBIDDEN'));
    expect(messageExists(anas)).toBe(true);

    const betos = addMessage('beto');
    await del(ana, betos, deleted(betos));
    expect(messageExists(betos)).toBe(false);
  });

  it('rejects unknown or malformed ids', async () => {
    const beto = await connectAs('beto');
    await del(beto, 99999, errorCode('NOT_FOUND'));
    await del(beto, 'abc', errorCode('NOT_FOUND'));
  });

  it('deletes the stored file and its row along with the message', async () => {
    const beto = await connectAs('beto');
    const { id } = saveBufferToFiles(db, testConfig({ filesDir }), {
      buffer: Buffer.from('video'), name: 'clip.mp4', mimeType: 'video/mp4', userId: userId('beto'),
    });
    const path = (db.prepare('SELECT stored_path AS p FROM chat_files WHERE id = ?').get(id) as { p: string }).p;
    expect(existsSync(join(filesDir, path))).toBe(true);
    const msg = addMessage('beto', `/api/files/${id}`);
    await del(beto, msg, deleted(msg));
    expect(existsSync(join(filesDir, path))).toBe(false);
    expect(fileRows()).toBe(0);
  });

  it('keeps the file while another message still references it', async () => {
    const beto = await connectAs('beto');
    const { id } = saveBufferToFiles(db, testConfig({ filesDir }), {
      buffer: Buffer.from('shared'), name: 'a.txt', mimeType: 'text/plain', userId: userId('beto'),
    });
    const path = (db.prepare('SELECT stored_path AS p FROM chat_files WHERE id = ?').get(id) as { p: string }).p;
    const first = addMessage('beto', `/api/files/${id}`);
    const second = addMessage('beto', `/api/files/${id}`);
    await del(beto, first, deleted(first));
    expect(existsSync(join(filesDir, path))).toBe(true);
    expect(fileRows()).toBe(1);
    await del(beto, second, deleted(second));
    expect(existsSync(join(filesDir, path))).toBe(false);
  });

  it('never deletes anything outside the files directory (path traversal)', async () => {
    const beto = await connectAs('beto');
    const victim = join(outsideDir, 'victim.txt');
    writeFileSync(victim, 'precious');
    const id = '11111111-2222-3333-4444-555555555555';
    const evilPath = relative(realpathSync(filesDir), victim);
    expect(evilPath.startsWith('..')).toBe(true);
    db.prepare(
      'INSERT INTO chat_files (id, original_name, stored_path, folder, size, mime_type, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, 'victim.txt', evilPath, 'general', 8, 'text/plain', userId('beto'), Date.now());
    const msg = addMessage('beto', `/api/files/${id}`);
    await del(beto, msg, deleted(msg));
    expect(existsSync(victim)).toBe(true);
    expect(fileRows()).toBe(0);
  });

  it('does not follow a symlink planted inside the files directory', async () => {
    const beto = await connectAs('beto');
    const victim = join(outsideDir, 'victim2.txt');
    writeFileSync(victim, 'precious');
    mkdirSync(join(filesDir, 'general'), { recursive: true });
    symlinkSync(victim, join(filesDir, 'general', 'link.txt'));
    const id = '99999999-2222-3333-4444-555555555555';
    db.prepare(
      'INSERT INTO chat_files (id, original_name, stored_path, folder, size, mime_type, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, 'link.txt', 'general/link.txt', 'general', 8, 'text/plain', userId('beto'), Date.now());
    const msg = addMessage('beto', `/api/files/${id}`);
    await del(beto, msg, deleted(msg));
    expect(existsSync(victim)).toBe(true);
  });
});

describe('chat:delete with sticker messages', () => {
  it('only removes the message, never the sticker', async () => {
    const { deleteAttachmentFile } = await import('../src/routes/files.js');
    const { createDatabase } = await import('../src/db.js');
    const db = createDatabase(':memory:');
    db.prepare("INSERT INTO users (username, password_hash, role, created_at) VALUES ('a','x','member',1)").run();
    const before = (db.prepare('SELECT COUNT(*) AS n FROM chat_files').get() as { n: number }).n;
    expect(deleteAttachmentFile(db, testConfig(), '/api/stickers/abcdef12')).toBe(false);
    expect((db.prepare('SELECT COUNT(*) AS n FROM chat_files').get() as { n: number }).n).toBe(before);
    db.close();
  });
});

describe('chat menu actions (edit, react, reply, pin)', () => {
  let app: FastifyInstance;
  let db: DB;
  let baseUrl: string;
  let cookies: Record<string, string>;
  const clients: TestClient[] = [];

  beforeEach(async () => {
    app = buildApp(testConfig(), ':memory:');
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    baseUrl = `ws://127.0.0.1:${address.port}`;
    db = (app as unknown as { db: DB }).db;
    cookies = {
      ana: await registerAndGetCookie(app, 'ana'), // admin
      beto: await registerAndGetCookie(app, 'beto'),
    };
  });
  afterEach(async () => {
    for (const c of clients.splice(0)) c.ws.terminate();
    await app.close();
  });

  const connectAs = async (name: string) => {
    const c = new TestClient(`${baseUrl}/ws`, { cookie: cookies[name]! });
    clients.push(c);
    await c.opened;
    await c.next((m) => m.type === 'playlist:state');
    return c;
  };
  const userId = (name: string) => (db.prepare('SELECT id FROM users WHERE username = ?').get(name) as { id: number }).id;
  const channelId = () => (db.prepare("SELECT id FROM channels WHERE type='text' LIMIT 1").get() as { id: number }).id;
  const addMessage = (user: string, content = 'hola', attachmentUrl: string | null = null) =>
    Number(
      db
        .prepare('INSERT INTO messages (channel_id, user_id, content, attachment_url, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(channelId(), userId(user), content, attachmentUrl, Date.now()).lastInsertRowid,
    );
  const addSticker = (id = 'aaaa1111-0000') => {
    db.prepare("INSERT OR IGNORE INTO sticker_packs (id, name, dir, created_at) VALUES ('p1', 'p', 'p', 1)").run();
    db.prepare("INSERT INTO stickers (id, pack_id, position, file_name, mime_type, size) VALUES (?, 'p1', 0, 'a.png', 'image/png', 1)").run(id);
    return id;
  };
  const err = (code: string) => (m: Msg) => m.type === 'error' && m.code === code;
  const type = (t: string) => (m: Msg) => m.type === t;

  it('lets only the author edit text messages and broadcasts the edit', async () => {
    const beto = await connectAs('beto');
    const ana = await connectAs('ana');
    const id = addMessage('beto', 'original');
    await ana.request({ type: 'chat:edit', messageId: id, content: 'x' }, err('FORBIDDEN')); // even admins can't
    const mark = ana.messages.length;
    const edited = await beto.request({ type: 'chat:edit', messageId: id, content: '  corregido ' }, type('chat:edited'));
    expect(edited).toMatchObject({ messageId: id, content: 'corregido', channelId: channelId() });
    await ana.next(type('chat:edited'), mark);
    const row = db.prepare('SELECT content, edited_at AS e FROM messages WHERE id = ?').get(id) as { content: string; e: number };
    expect(row.content).toBe('corregido');
    expect(row.e).toBeGreaterThan(0);
    await beto.request({ type: 'chat:edit', messageId: id, content: '' }, err('INVALID_MESSAGE'));
    await beto.request({ type: 'chat:edit', messageId: 99999, content: 'x' }, err('NOT_FOUND'));
  });

  it('refuses to edit messages with attachments or stickers', async () => {
    const beto = await connectAs('beto');
    const id = addMessage('beto', '', '/api/files/abcdef12');
    await beto.request({ type: 'chat:edit', messageId: id, content: 'x' }, err('INVALID_MESSAGE'));
  });

  it('toggles emoji and sticker reactions, validating input and limits', async () => {
    const beto = await connectAs('beto');
    const ana = await connectAs('ana');
    const id = addMessage('ana');
    const sticker = addSticker();
    const reactions = (m: Msg) => m.type === 'chat:reactions' && m.messageId === id;
    const wait = () => new Promise((r) => setTimeout(r, 270));

    let r = await beto.request({ type: 'chat:react', messageId: id, emoji: '👍' }, reactions);
    expect(r.reactions).toEqual([{ key: '👍', emoji: '👍', users: [{ id: userId('beto'), username: 'beto' }] }]);
    await wait();
    await ana.request({ type: 'chat:react', messageId: id, emoji: '👍' }, (m) => reactions(m) && (m.reactions as unknown[]).length === 1 && (m.reactions as { users: unknown[] }[])[0]!.users.length === 2);
    await wait();
    r = await beto.request({ type: 'chat:react', messageId: id, stickerId: sticker }, reactions);
    expect((r.reactions as { key: string }[]).map((g) => g.key)).toEqual(['👍', `sticker:${sticker}`]);
    await wait();
    r = await beto.request({ type: 'chat:react', messageId: id, emoji: '👍' }, (m) => reactions(m) && (m.reactions as { key: string }[]).length === 2);
    expect((r.reactions as { users: unknown[] }[])[0]!.users).toHaveLength(1); // beto toggled off

    await wait();
    await beto.request({ type: 'chat:react', messageId: id, emoji: 'hola' }, err('INVALID_ACTION'));
    await wait();
    await beto.request({ type: 'chat:react', messageId: id, emoji: '1' }, err('INVALID_ACTION'));
    await wait();
    await beto.request({ type: 'chat:react', messageId: id, stickerId: 'ffffffff-0000' }, err('NOT_FOUND'));
    await wait();
    await beto.request({ type: 'chat:react', messageId: 99999, emoji: '👍' }, err('NOT_FOUND'));
  });

  it('applies a soft cooldown and per-user / per-message limits', async () => {
    const beto = await connectAs('beto');
    const id = addMessage('ana');
    await beto.request({ type: 'chat:react', messageId: id, emoji: '😀' }, type('chat:reactions'));
    await beto.request({ type: 'chat:react', messageId: id, emoji: '😂' }, err('COOLDOWN'));

    // Per-user limit (5) and distinct limit (20), bypassing the cooldown by seeding rows.
    const ins = db.prepare('INSERT INTO message_reactions (message_id, user_id, reaction_key, created_at) VALUES (?, ?, ?, 1)');
    const other = addMessage('ana');
    for (let i = 0; i < 5; i += 1) ins.run(other, userId('beto'), `😀${i}`);
    await new Promise((r) => setTimeout(r, 270));
    await beto.request({ type: 'chat:react', messageId: other, emoji: '🎉' }, err('INVALID_ACTION'));

    const crowded = addMessage('ana');
    for (let i = 0; i < 20; i += 1) ins.run(crowded, userId('ana'), `🙂${i}`);
    await new Promise((r) => setTimeout(r, 270));
    await beto.request({ type: 'chat:react', messageId: crowded, emoji: '🎉' }, err('INVALID_ACTION'));
  });

  it('removes sticker reactions when the sticker is deleted', () => {
    const id = addMessage('ana');
    const sticker = addSticker('bbbb2222-0000');
    db.prepare('INSERT INTO message_reactions (message_id, user_id, reaction_key, sticker_id, created_at) VALUES (?, ?, ?, ?, 1)').run(id, userId('ana'), `sticker:${sticker}`, sticker);
    db.prepare('DELETE FROM stickers WHERE id = ?').run(sticker);
    expect((db.prepare('SELECT COUNT(*) AS n FROM message_reactions').get() as { n: number }).n).toBe(0);
  });

  it('stores replies, previews them in history and shows a deleted original as null', async () => {
    const beto = await connectAs('beto');
    const original = addMessage('ana', 'pregunta');
    const sent = await beto.request(
      { type: 'chat:send', channelId: channelId(), content: 'respuesta', replyTo: original },
      type('chat:message'),
    );
    const message = sent.message as { id: number; replyToId: number; reply: { username: string; content: string } };
    expect(message.replyToId).toBe(original);
    expect(message.reply).toMatchObject({ username: 'ana', content: 'pregunta' });
    await beto.request({ type: 'chat:send', channelId: channelId(), content: 'x', replyTo: 99999 }, err('INVALID_MESSAGE'));

    const history = async () =>
      ((await app.inject({ method: 'GET', url: `/api/channels/${channelId()}/messages`, headers: { cookie: cookies.beto! } })).json() as {
        messages: Array<{ id: number; replyToId: number | null; reply: unknown }>;
      }).messages.find((m) => m.id === message.id)!;
    expect((await history()).reply).toMatchObject({ content: 'pregunta' });

    db.prepare('DELETE FROM messages WHERE id = ?').run(original);
    const after = await history();
    expect(after.replyToId).toBe(original);
    expect(after.reply).toBeNull();
  });

  it('rejects replying across channels', async () => {
    const beto = await connectAs('beto');
    const other = Number(db.prepare("INSERT INTO channels (name, type, position, created_at) VALUES ('otro','text',9,1)").run().lastInsertRowid);
    const original = addMessage('ana');
    await beto.request({ type: 'chat:send', channelId: other, content: 'x', replyTo: original }, err('INVALID_MESSAGE'));
  });

  it('lets authors and admins pin, forbids others, lists pins and enforces the limit', async () => {
    const beto = await connectAs('beto');
    const ana = await connectAs('ana');
    const anas = addMessage('ana', 'importante');
    const betos = addMessage('beto', 'mio');
    await beto.request({ type: 'chat:pin', messageId: anas, pinned: true }, err('FORBIDDEN'));
    // Los dos fijados caen en el mismo milisegundo: el listado debe seguir el orden en que se fijaron.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const pinned = await beto.request({ type: 'chat:pin', messageId: betos, pinned: true }, type('chat:pinned'));
    expect(pinned).toMatchObject({ messageId: betos, pinned: true });
    expect((pinned.message as { pinnedAt: number }).pinnedAt).toBeGreaterThan(0);
    await ana.request({ type: 'chat:pin', messageId: anas, pinned: true }, (m) => m.type === 'chat:pinned' && m.messageId === anas);
    clock.mockRestore();

    const pins = (await app.inject({ method: 'GET', url: `/api/channels/${channelId()}/pins`, headers: { cookie: cookies.beto! } })).json() as {
      messages: Array<{ id: number }>;
    };
    expect(pins.messages.map((m) => m.id)).toEqual([anas, betos]);

    const unpinned = await ana.request({ type: 'chat:pin', messageId: betos, pinned: false }, (m) => m.type === 'chat:pinned' && m.messageId === betos);
    expect(unpinned.pinned).toBe(false); // admin can unpin someone else's

    const ins = db.prepare('INSERT INTO messages (channel_id, user_id, content, created_at, pinned_at) VALUES (?, ?, ?, 1, 1)');
    for (let i = 0; i < 49; i += 1) ins.run(channelId(), userId('ana'), `p${i}`);
    await ana.request({ type: 'chat:pin', messageId: betos, pinned: true }, err('INVALID_ACTION'));
  });

  it('migrates an existing database without the new columns', async () => {
    const { default: Database } = await import('better-sqlite3');
    const { createDatabase } = await import('../src/db.js');
    const dir = mkdtempSync(join(tmpdir(), 'd2-mig-'));
    const path = join(dir, 'old.db');
    const old = new Database(path);
    old.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, password_hash TEXT, role TEXT, created_at INTEGER);
      CREATE TABLE channels (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, type TEXT, position INTEGER, created_at INTEGER, UNIQUE(name,type));
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id INTEGER, user_id INTEGER, content TEXT NOT NULL, created_at INTEGER NOT NULL);
      INSERT INTO messages (channel_id, user_id, content, created_at) VALUES (1, 1, 'viejo', 1);`);
    old.close();
    const migrated = createDatabase(path);
    const cols = (migrated.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['attachment_url', 'edited_at', 'reply_to', 'pinned_at', 'pinned_by']));
    expect((migrated.prepare('SELECT content FROM messages').get() as { content: string }).content).toBe('viejo');
    migrated.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('playlist background title resolution', () => {
  const dirs: string[] = [];
  const apps: FastifyInstance[] = [];
  const clients: TestClient[] = [];

  function createFakeTitleYtDlp() {
    const dir = mkdtempSync(join(tmpdir(), 'd2-title-ytdlp-'));
    dirs.push(dir);
    const bin = join(dir, 'yt-dlp');
    const callsFile = join(dir, 'calls.log');
    writeFileSync(
      bin,
      `#!/bin/bash
echo "$*" >> "${callsFile}"
last="\${@: -1}"
case "$last" in
  *fail*) exit 1;;
  *v=one*) sleep 0.05; echo "Primera canción"; exit 0;;
  *v=two*) echo "Segunda canción"; exit 0;;
  *v=boot*) echo "Título al arrancar"; exit 0;;
  *) exit 1;;
esac
`,
    );
    chmodSync(bin, 0o755);
    return { dir, bin, callsFile };
  }

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    for (const c of clients.splice(0)) c.ws.terminate();
    for (const a of apps.splice(0)) await a.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('resolves playlist:addMany URLs without titles sequentially and updates queue + SQLite', async () => {
    const fake = createFakeTitleYtDlp();
    const app = buildApp(testConfig({ ytDlpPath: fake.bin, ytSearchGapMs: 0 }), ':memory:');
    apps.push(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const cookie = await registerAndGetCookie(app, 'ana');
    const c = new TestClient(`ws://127.0.0.1:${port}/ws`, { cookie });
    clients.push(c);
    await c.opened;
    await c.next((m) => m.type === 'hello');
    await c.next((m) => m.type === 'playlist:state');

    await c.request(
      {
        type: 'playlist:addMany',
        items: [
          { url: 'https://www.youtube.com/watch?v=one' },
          { url: 'https://www.youtube.com/watch?v=two' },
          { url: 'https://example.com/archivo_local.mp3' },
        ],
      },
      (m) => m.type === 'playlist:state' && (m.state as { queue: unknown[] }).queue.length === 3,
    );

    const resolved = await c.next(
      (m) =>
        m.type === 'playlist:state' &&
        (m.state as { queue: { title: string }[] }).queue.length === 3 &&
        (m.state as { queue: { title: string }[] }).queue.every((q) => !q.title.startsWith('http')),
    );
    const titles = (resolved.state as { queue: { title: string }[] }).queue.map((q) => q.title);
    expect(titles).toEqual(['Primera canción', 'Segunda canción', 'archivo local']);

    const db = (app as unknown as { db: DB }).db;
    const rows = db.prepare('SELECT title FROM playlist_items ORDER BY id').all() as Array<{ title: string }>;
    expect(rows.map((r) => r.title)).toEqual(['Primera canción', 'Segunda canción', 'archivo local']);

    const calls = readFileSync(fake.callsFile, 'utf8').trim().split('\n');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('v=one');
    expect(calls[1]).toContain('v=two');
  });

  it('fills placeholder URL titles already present in playlist_items on startup', async () => {
    const fake = createFakeTitleYtDlp();
    const dir = mkdtempSync(join(tmpdir(), 'd2-boot-title-'));
    dirs.push(dir);
    const dbFile = join(dir, 'boot.db');

    const { createDatabase } = await import('../src/db.js');
    const seedDb = createDatabase(dbFile);
    const url = 'https://www.youtube.com/watch?v=boot';
    seedDb
      .prepare('INSERT INTO playlist_items (url, title, added_by, position, created_at) VALUES (?, ?, NULL, 0, ?)')
      .run(url, url, Date.now());
    seedDb.close();

    const app = buildApp(testConfig({ ytDlpPath: fake.bin, ytSearchGapMs: 0 }), dbFile);
    apps.push(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const cookie = await registerAndGetCookie(app, 'ana');
    const c = new TestClient(`ws://127.0.0.1:${port}/ws`, { cookie });
    clients.push(c);
    await c.opened;
    await c.next((m) => m.type === 'hello');

    const updated = await c.next(
      (m) =>
        m.type === 'playlist:state' &&
        (m.state as { queue: { title: string }[] }).queue[0]?.title === 'Título al arrancar',
    );
    expect((updated.state as { queue: { title: string }[] }).queue[0]?.title).toBe('Título al arrancar');

    const db = (app as unknown as { db: DB }).db;
    const row = db.prepare('SELECT title FROM playlist_items').get() as { title: string };
    expect(row.title).toBe('Título al arrancar');
  });

  it('does not retry in an infinite loop when yt-dlp fails (returns null)', async () => {
    const fake = createFakeTitleYtDlp();
    const app = buildApp(testConfig({ ytDlpPath: fake.bin, ytSearchGapMs: 0 }), ':memory:');
    apps.push(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const cookie = await registerAndGetCookie(app, 'ana');
    const c = new TestClient(`ws://127.0.0.1:${port}/ws`, { cookie });
    clients.push(c);
    await c.opened;
    await c.next((m) => m.type === 'hello');
    await c.next((m) => m.type === 'playlist:state');

    await c.request(
      { type: 'playlist:add', url: 'https://www.youtube.com/watch?v=fail1' },
      (m) => m.type === 'playlist:state',
    );
    await c.request(
      { type: 'playlist:add', url: 'https://www.youtube.com/watch?v=two' },
      (m) => m.type === 'playlist:state' && (m.state as { queue: unknown[] }).queue.length === 2,
    );

    const settled = await c.next(
      (m) =>
        m.type === 'playlist:state' &&
        (m.state as { queue: { title: string }[] }).queue[1]?.title === 'Segunda canción',
    );
    expect((settled.state as { queue: { title: string }[] }).queue[0]?.title).toBe(
      'https://www.youtube.com/watch?v=fail1',
    );

    await new Promise((r) => setTimeout(r, 50));
    const calls = readFileSync(fake.callsFile, 'utf8').trim().split('\n');
    expect(calls.filter((line) => line.includes('v=fail1'))).toHaveLength(1);
    expect(calls.filter((line) => line.includes('v=two'))).toHaveLength(1);
  });
});
