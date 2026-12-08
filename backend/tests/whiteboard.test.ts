import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/index.js';
import { createDatabase } from '../src/db.js';
import {
  incomingWins,
  sniffWhiteboardImage,
  validateElement,
  Whiteboard,
  WHITEBOARD_DIR,
  type WhiteboardElement,
} from '../src/whiteboard.js';
import { registerAndGetCookie, testConfig } from './helpers.js';

type Msg = { type: string; [k: string]: unknown };

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const FILE_ID = 'a'.repeat(40);

let nonce = 1000;
function el(id: string, version = 1, extra: Partial<WhiteboardElement> = {}): WhiteboardElement {
  return {
    id,
    type: 'rectangle',
    version,
    versionNonce: nonce++,
    isDeleted: false,
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    ...extra,
  };
}

class TestClient {
  readonly ws: WebSocket;
  readonly messages: Msg[] = [];
  private waiters: Array<{ pred: (m: Msg) => boolean; resolve: (m: Msg) => void }> = [];
  readonly opened: Promise<void>;

  constructor(url: string, cookie: string) {
    this.ws = new WebSocket(url, { headers: { cookie } });
    this.opened = new Promise((resolve, reject) => {
      this.ws.once('open', () => resolve());
      this.ws.once('error', reject);
    });
    this.ws.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as Msg;
      this.messages.push(msg);
      this.waiters = this.waiters.filter((w) => (w.pred(msg) ? (w.resolve(msg), false) : true));
    });
  }

  next(pred: (m: Msg) => boolean, fromIndex = 0, timeoutMs = 3000): Promise<Msg> {
    const existing = this.messages.slice(fromIndex).find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for message')), timeoutMs);
      this.waiters.push({ pred, resolve: (m) => (clearTimeout(timer), resolve(m)) });
    });
  }

  async request(payload: unknown, pred: (m: Msg) => boolean): Promise<Msg> {
    const mark = this.messages.length;
    this.send(payload);
    return this.next(pred, mark);
  }

  send(payload: unknown) {
    this.ws.send(JSON.stringify(payload));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('whiteboard merge rules', () => {
  it('validates element shape and refuses embeds, bad links and bad ids', () => {
    expect(validateElement(el('a1'))).not.toBeNull();
    expect(validateElement({ ...el('a1'), type: 'embeddable' })).toBeNull();
    expect(validateElement({ ...el('a1'), type: 'iframe' })).toBeNull();
    expect(validateElement({ ...el('a1'), link: 'javascript:alert(1)' })).toBeNull();
    expect(validateElement({ ...el('a1'), link: 'https://example.com' })).not.toBeNull();
    expect(validateElement({ ...el('a1'), id: '../x' })).toBeNull();
    expect(validateElement({ ...el('a1'), version: 0 })).toBeNull();
    expect(validateElement({ ...el('a1'), type: 'image', fileId: 'bad id' })).toBeNull();
    expect(validateElement('nope')).toBeNull();
  });

  it('higher version wins and ties go to the lower versionNonce', () => {
    const base = { ...el('x', 2), versionNonce: 50 };
    expect(incomingWins(undefined, base)).toBe(true);
    expect(incomingWins(base, { ...base, version: 3 })).toBe(true);
    expect(incomingWins(base, { ...base, version: 1 })).toBe(false);
    expect(incomingWins(base, { ...base, versionNonce: 10 })).toBe(true);
    expect(incomingWins(base, { ...base, versionNonce: 90 })).toBe(false);
  });

  it('sniffs images by bytes and refuses SVG / text', () => {
    expect(sniffWhiteboardImage(TINY_PNG)).toBe('image/png');
    expect(sniffWhiteboardImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe('image/jpeg');
    expect(sniffWhiteboardImage(Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00', 'latin1'))).toBe('image/gif');
    expect(sniffWhiteboardImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull();
    expect(sniffWhiteboardImage(Buffer.from('hola'))).toBeNull();
  });
});

describe('Whiteboard store', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), 'd2-wb-'));
    dirs.push(d);
    return d;
  };

  it('merges, reports stale copies and persists across restarts', () => {
    const dir = tmp();
    const dbPath = join(dir, 'db.sqlite');
    const config = testConfig({ filesDir: dir });
    let db = createDatabase(dbPath);
    let board = new Whiteboard(db, config);

    const first = board.apply([el('r1', 1), el('r2', 1)], null);
    expect(first.accepted.map((e) => e.id)).toEqual(['r1', 'r2']);
    const newer = el('r1', 3, { x: 99 });
    expect(board.apply([newer], null).accepted).toHaveLength(1);
    // A client still on version 2 is behind: it gets the server copy back.
    const behind = board.apply([el('r1', 2, { x: 5 })], null);
    expect(behind.accepted).toHaveLength(0);
    expect(behind.stale[0]).toMatchObject({ id: 'r1', version: 3, x: 99 });
    // Deleting is a tombstone: it leaves the snapshot and blocks older updates.
    board.apply([el('r2', 2, { isDeleted: true })], null);
    expect(board.apply([el('r2', 1)], null).accepted).toHaveLength(0);
    expect(board.snapshot().map((e) => e.id)).toEqual(['r1']);
    db.close();

    db = createDatabase(dbPath);
    board = new Whiteboard(db, config);
    expect(board.snapshot()).toEqual([expect.objectContaining({ id: 'r1', version: 3, x: 99 })]);
    expect(board.apply([el('r2', 1)], null).accepted).toHaveLength(0); // tombstone survived the restart
    db.close();
  });

  it('enforces the element limit but still allows edits and deletions when full', () => {
    const db = createDatabase(':memory:');
    const board = new Whiteboard(db, testConfig({ filesDir: tmp() }), { maxElements: 2, maxImages: 1, maxImageBytes: 1024 });
    board.apply([el('a', 1), el('b', 1)], null);
    const over = board.apply([el('c', 1)], null);
    expect(over.rejected).toEqual(['c']);
    expect(board.apply([el('a', 2, { x: 4 })], null).accepted).toHaveLength(1);
    expect(board.apply([el('a', 3, { isDeleted: true })], null).accepted).toHaveLength(1);
    expect(board.apply([el('c', 1)], null).accepted).toHaveLength(1);
    db.close();
  });

  it('clear() turns every live element into a newer tombstone', () => {
    const db = createDatabase(':memory:');
    const board = new Whiteboard(db, testConfig({ filesDir: tmp() }));
    board.apply([el('a', 4), el('b', 1)], null);
    const tombstones = board.clear(null);
    expect(tombstones).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'a', version: 5, isDeleted: true }),
        expect.objectContaining({ id: 'b', version: 2, isDeleted: true }),
      ]),
    );
    expect(board.snapshot()).toHaveLength(0);
    expect(board.size).toBe(0);
    db.close();
  });
});

describe('Whiteboard over HTTP and WebSocket', () => {
  const apps: FastifyInstance[] = [];
  const sockets: TestClient[] = [];
  const dirs: string[] = [];

  afterEach(async () => {
    for (const c of sockets.splice(0)) c.ws.terminate();
    while (apps.length) await apps.pop()!.close();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  async function setup(overrides: Parameters<typeof testConfig>[0] = {}, dbPath = ':memory:', filesDir?: string) {
    const dir = filesDir ?? mkdtempSync(join(tmpdir(), 'd2-wbapp-'));
    if (!filesDir) dirs.push(dir);
    const app = buildApp(testConfig({ filesDir: dir, ...overrides }), dbPath);
    await app.listen({ port: 0, host: '127.0.0.1' });
    apps.push(app);
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    const base = `ws://127.0.0.1:${address.port}/ws`;
    const connect = async (cookie: string) => {
      const c = new TestClient(base, cookie);
      sockets.push(c);
      await c.opened;
      await c.next((m) => m.type === 'hello');
      return c;
    };
    return { app, dir, connect };
  }

  it('syncs element updates and cursors only between clients with the board open', async () => {
    const { app, connect } = await setup();
    const ana = await registerAndGetCookie(app, 'ana');
    const beto = await registerAndGetCookie(app, 'beto');
    const carla = await registerAndGetCookie(app, 'carla');
    const a = await connect(ana);
    const b = await connect(beto);
    const c = await connect(carla); // never opens the board

    const snap = await a.request({ type: 'whiteboard:join' }, (m) => m.type === 'whiteboard:snapshot');
    expect(snap.elements).toEqual([]);
    await b.request({ type: 'whiteboard:join' }, (m) => m.type === 'whiteboard:snapshot');
    const peers = await a.next((m) => m.type === 'whiteboard:peers' && (m.users as unknown[]).length === 2);
    expect((peers.users as Array<{ username: string }>).map((u) => u.username).sort()).toEqual(['ana', 'beto']);

    const markB = b.messages.length;
    a.send({ type: 'whiteboard:update', elements: [el('s1', 1, { type: 'freedraw', points: [[0, 0], [5, 5]] })] });
    const got = await b.next((m) => m.type === 'whiteboard:update', markB);
    expect(got.elements).toEqual([expect.objectContaining({ id: 's1', type: 'freedraw' })]);

    a.send({ type: 'whiteboard:cursor', x: 12.5, y: -3, button: 'down' });
    const cur = await b.next((m) => m.type === 'whiteboard:cursor');
    expect(cur).toMatchObject({ username: 'ana', x: 12.5, y: -3, button: 'down' });

    // A newcomer gets everything drawn so far.
    const later = await c.request({ type: 'whiteboard:join' }, (m) => m.type === 'whiteboard:snapshot');
    expect((later.elements as Array<{ id: string }>).map((e) => e.id)).toEqual(['s1']);
    // ...but carla saw no live traffic before joining, and the sender gets no echo.
    expect(c.messages.slice(0, c.messages.indexOf(later)).some((m) => m.type === 'whiteboard:update')).toBe(false);
    await sleep(50);
    expect(a.messages.some((m) => m.type === 'whiteboard:update')).toBe(false);
  });

  it('sends the newer server copy back to a client that is behind', async () => {
    const { app, connect } = await setup();
    const ana = await registerAndGetCookie(app, 'ana');
    const a = await connect(ana);
    await a.request({ type: 'whiteboard:join' }, (m) => m.type === 'whiteboard:snapshot');
    a.send({ type: 'whiteboard:update', elements: [el('r', 5, { x: 1 })] });
    const back = await a.request(
      { type: 'whiteboard:update', elements: [el('r', 2, { x: 2 })] },
      (m) => m.type === 'whiteboard:update',
    );
    expect(back.elements).toEqual([expect.objectContaining({ id: 'r', version: 5, x: 1 })]);
  });

  it('requires joining before updating, and only admins can clear', async () => {
    const { app, connect } = await setup();
    const ana = await registerAndGetCookie(app, 'ana'); // first user = admin
    const beto = await registerAndGetCookie(app, 'beto');
    const a = await connect(ana);
    const b = await connect(beto);
    const notJoined = await b.request(
      { type: 'whiteboard:update', elements: [el('q')] },
      (m) => m.type === 'error',
    );
    expect(notJoined).toMatchObject({ code: 'INVALID_ACTION', requestType: 'whiteboard:update' });

    await a.request({ type: 'whiteboard:join' }, (m) => m.type === 'whiteboard:snapshot');
    await b.request({ type: 'whiteboard:join' }, (m) => m.type === 'whiteboard:snapshot');
    b.send({ type: 'whiteboard:update', elements: [el('q', 1)] });
    await a.next((m) => m.type === 'whiteboard:update');

    const denied = await b.request({ type: 'whiteboard:clear' }, (m) => m.type === 'error');
    expect(denied).toMatchObject({ code: 'FORBIDDEN' });
    const markB = b.messages.length;
    a.send({ type: 'whiteboard:clear' });
    const cleared = await b.next((m) => m.type === 'whiteboard:update' && m.cleared === true, markB);
    expect(cleared.elements).toEqual([expect.objectContaining({ id: 'q', isDeleted: true, version: 2 })]);
  });

  it('keeps a separate rate budget so drawing does not block chat', async () => {
    const { app, connect } = await setup();
    const ana = await registerAndGetCookie(app, 'ana');
    const a = await connect(ana);
    await a.request({ type: 'whiteboard:join' }, (m) => m.type === 'whiteboard:snapshot');
    for (let i = 0; i < 60; i++) a.send({ type: 'whiteboard:cursor', x: i, y: i });
    await sleep(100);
    expect(a.messages.some((m) => m.type === 'error' && m.code === 'RATE_LIMITED')).toBe(false);
    const channelId = (app.db.prepare("SELECT id FROM channels WHERE type='text' LIMIT 1").get() as { id: number }).id;
    const echo = await a.request({ type: 'chat:send', channelId, content: 'hola' }, (m) => m.type === 'chat:message');
    expect(echo).toBeTruthy();
  });

  it('persists the board across a server restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'd2-wbp-'));
    dirs.push(dir);
    const dbPath = join(dir, 'db.sqlite');
    const first = await setup({}, dbPath, dir);
    const ana = await registerAndGetCookie(first.app, 'ana');
    const a = await first.connect(ana);
    await a.request({ type: 'whiteboard:join' }, (m) => m.type === 'whiteboard:snapshot');
    a.send({ type: 'whiteboard:update', elements: [el('keep', 1, { type: 'text', text: 'idea' })] });
    await sleep(100);
    a.ws.terminate();
    await apps.pop()!.close();

    const second = await setup({}, dbPath, dir);
    const a2 = await second.connect(ana);
    const snap = await a2.request({ type: 'whiteboard:join' }, (m) => m.type === 'whiteboard:snapshot');
    expect(snap.elements).toEqual([expect.objectContaining({ id: 'keep', text: 'idea' })]);
  });

  it('stores pasted images validated by bytes, with size and count limits', async () => {
    const { app, dir } = await setup({ whiteboardMaxImageBytes: 2048, whiteboardMaxImages: 1 });
    const cookie = await registerAndGetCookie(app, 'ana');
    const put = (id: string, body: Buffer, auth = true) =>
      app.inject({
        method: 'PUT',
        url: `/api/whiteboard/files/${id}`,
        headers: { 'content-type': 'image/png', ...(auth ? { cookie } : {}) },
        payload: body,
      });

    expect((await put(FILE_ID, TINY_PNG, false)).statusCode).toBe(401);
    expect((await put('bad id!', TINY_PNG)).statusCode).toBe(400);
    expect((await put(FILE_ID, Buffer.from('<svg></svg>'))).statusCode).toBe(415);
    expect((await put(FILE_ID, Buffer.concat([TINY_PNG, Buffer.alloc(4096)]))).statusCode).toBe(413);

    const ok = await put(FILE_ID, TINY_PNG);
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toEqual({ id: FILE_ID, url: `/api/whiteboard/files/${FILE_ID}` });
    expect((await put(FILE_ID, TINY_PNG)).statusCode).toBe(200); // idempotent retry
    expect((await put('b'.repeat(40), TINY_PNG)).statusCode).toBe(409); // count limit

    // Stored in the hidden folder, so it never shows up in the file browser.
    expect(readdirSync(join(dir, WHITEBOARD_DIR))).toEqual([`${FILE_ID}.png`]);
    expect(existsSync(join(dir, WHITEBOARD_DIR, `${FILE_ID}.png`))).toBe(true);

    const got = await app.inject({ method: 'GET', url: `/api/whiteboard/files/${FILE_ID}`, headers: { cookie } });
    expect(got.statusCode).toBe(200);
    expect(got.headers['content-type']).toBe('image/png');
    expect(got.headers['x-content-type-options']).toBe('nosniff');
    expect(got.rawPayload.equals(TINY_PNG)).toBe(true);
    expect((await app.inject({ method: 'GET', url: `/api/whiteboard/files/${FILE_ID}` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/api/whiteboard/files/${'c'.repeat(40)}`, headers: { cookie } })).statusCode).toBe(404);

    const limits = await app.inject({ method: 'GET', url: '/api/whiteboard/limits', headers: { cookie } });
    expect(limits.json()).toEqual({ maxImageBytes: 2048, maxImages: 1, maxElements: 5000 });
  });
});
