import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/index.js';
import { avatarCache, avatarRef } from '../src/avatar.js';
import { createDatabase, type DB } from '../src/db.js';
import { register, sessionCookie, testConfig } from './helpers.js';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const PNG2 = 'data:image/png;base64,iVBORw0KGgoAAAA=';

describe('AvatarCache', () => {
  let db: DB;
  beforeEach(() => {
    db = createDatabase(':memory:');
    db.prepare("INSERT INTO users (username, password_hash, avatar_url, created_at) VALUES ('ana', 'h', ?, 0)").run(PNG);
  });
  afterEach(() => db.close());

  it('reads and hashes the data URI once per user until invalidated', () => {
    const cache = avatarCache(db);
    const read = vi.spyOn(cache, 'dataUri');
    expect(cache.ref(1)).toBe(avatarRef(1, PNG));
    for (let i = 0; i < 50; i++) cache.ref(1);
    expect(read).toHaveBeenCalledTimes(1);

    db.prepare('UPDATE users SET avatar_url = ? WHERE id = 1').run(PNG2);
    expect(cache.ref(1)).toBe(avatarRef(1, PNG)); // still cached
    cache.invalidate(1);
    expect(cache.ref(1)).toBe(avatarRef(1, PNG2)); // new version, new URL
    expect(cache.image(1)?.mime).toBe('image/png');
    expect(avatarCache(db)).toBe(cache); // one per database
  });
});

describe('avatar outside the profile endpoints', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = buildApp(testConfig(), ':memory:');
    await app.ready();
  });
  afterEach(async () => app.close());

  it('keeps the avatar on profile edits that do not touch it, and /me still returns the data URI', async () => {
    const reg = await register(app, 'ana');
    const cookie = sessionCookie(reg);
    await app.inject({ method: 'PATCH', url: '/api/auth/profile', headers: { cookie }, payload: { avatarUrl: PNG } });
    const before = (await app.inject({ method: 'GET', url: '/api/users', headers: { cookie } })).json().users[0].avatarUrl;

    const renamed = await app.inject({ method: 'PATCH', url: '/api/auth/profile', headers: { cookie }, payload: { displayName: 'Ana' } });
    expect(renamed.json().user.avatarUrl).toBe(PNG);
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(me.json().avatarUrl).toBe(PNG);

    await app.inject({ method: 'PATCH', url: '/api/auth/profile', headers: { cookie }, payload: { avatarUrl: PNG2 } });
    const after = (await app.inject({ method: 'GET', url: '/api/users', headers: { cookie } })).json().users[0].avatarUrl;
    expect(after).not.toBe(before);
    expect(after).toBe(avatarRef(reg.json().user.id, PNG2));
  });
});
