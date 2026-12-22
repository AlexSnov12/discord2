import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/index.js';
import {
  DEFAULT_EVERYONE_WORDS,
  EVERYONE_WORD_MAX_LENGTH,
  EVERYONE_WORDS_MAX,
  mentionsEveryone,
  validateEveryoneWords,
} from '../src/mentions.js';
import { registerAndGetCookie, testConfig } from './helpers.js';

describe('words that mention everyone: validation and detection', () => {
  it('normalizes: drops «@», lower case, no duplicates, empty entries ignored', () => {
    expect(validateEveryoneWords(['@All', 'todos', 'TODOS', ' ', '@@raza'], [])).toEqual({ ok: true, words: ['all', 'todos', 'raza'] });
  });

  it('rejects spaces, odd characters, too long, too many, none, and names of people', () => {
    const bad = (input: unknown, taken: string[] = []) => {
      const r = validateEveryoneWords(input, taken);
      return r.ok ? null : r.error;
    };
    expect(bad(['la raza'])).toMatch(/espacios/);
    expect(bad(['hola!'])).toMatch(/letras, números/);
    expect(bad(['x'.repeat(EVERYONE_WORD_MAX_LENGTH + 1)])).toMatch(/demasiado larga/);
    expect(bad(Array.from({ length: EVERYONE_WORDS_MAX + 1 }, (_, i) => `w${i}`))).toMatch(/Como mucho/);
    expect(bad([])).toMatch(/al menos una/);
    expect(bad('all')).toMatch(/no es válida/);
    expect(bad([3])).toMatch(/texto/);
    expect(bad(['todos', 'Ana'], ['ana', 'Beto G.'])).toMatch(/«@ana» ya es el nombre de alguien/);
    expect(bad(['urf'], ['ana'])).toBeNull();
  });

  it('detects any of the words as a whole mention, in any case, outside code', () => {
    const words = ['all', 'todos'];
    expect(mentionsEveryone('hola @todos', words)).toBe(true);
    expect(mentionsEveryone('@ALL a cenar', words)).toBe(true);
    expect(mentionsEveryone('(@all)', words)).toBe(true);
    expect(mentionsEveryone('@allison ven', words)).toBe(false);
    expect(mentionsEveryone('correo@all', words)).toBe(false);
    expect(mentionsEveryone('`@all` es la palabra', words)).toBe(false);
    expect(mentionsEveryone('@raza', words)).toBe(false);
    expect(mentionsEveryone('@a.b', ['a.b'])).toBe(true);
    expect(mentionsEveryone('@axb', ['a.b'])).toBe(false); // the dot is literal
  });
});

describe('Mentions API', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()?.close();
  });

  const makeApp = async () => {
    const app = buildApp(testConfig());
    await app.ready();
    apps.push(app);
    const admin = await registerAndGetCookie(app, 'ana'); // first user is admin
    const member = await registerAndGetCookie(app, 'beto');
    return { app, admin, member };
  };
  const put = (app: FastifyInstance, everyone: unknown, cookie?: string) =>
    app.inject({ method: 'PUT', url: '/api/mentions', payload: { everyone } as object, headers: cookie ? { cookie } : {} });

  it('serves «all» by default to signed-in users only', async () => {
    const { app, member } = await makeApp();
    expect(DEFAULT_EVERYONE_WORDS).toEqual(['all']);
    expect((await app.inject({ method: 'GET', url: '/api/mentions' })).statusCode).toBe(401);
    const res = await app.inject({ method: 'GET', url: '/api/mentions', headers: { cookie: member } });
    expect(res.json()).toEqual({ everyone: ['all'] });
  });

  it('only the admin changes them; they persist and invalid lists are refused', async () => {
    const { app, admin, member } = await makeApp();
    expect((await put(app, ['todos'])).statusCode).toBe(401);
    expect((await put(app, ['todos'], member)).statusCode).toBe(403);
    const bad = await put(app, ['beto'], admin);
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/nombre de alguien/);

    const ok = await put(app, ['@All', 'todos', 'URF'], admin);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ everyone: ['all', 'todos', 'urf'] });
    const read = await app.inject({ method: 'GET', url: '/api/mentions', headers: { cookie: member } });
    expect(read.json()).toEqual({ everyone: ['all', 'todos', 'urf'] });
  });
});
