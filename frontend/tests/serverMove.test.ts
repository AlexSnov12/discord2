import { describe, expect, it, vi } from 'vitest';
import { moveToPublicOrigin, type ServerMoveDeps } from '../src/utils/serverMove.js';

const PUBLIC = 'https://concord.example.com';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function deps(overrides: Partial<ServerMoveDeps> & { answers?: Record<string, Response | Error> } = {}) {
  const store = new Map<string, string>();
  const answers = overrides.answers ?? {
    '/api/server': json({ name: 'Concord', publicOrigin: PUBLIC }),
    [`${PUBLIC}/api/server`]: json({ name: 'Concord', publicOrigin: PUBLIC }),
  };
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    const answer = answers[String(input)];
    if (!answer) return json({ error: 'Not Found' }, 404);
    if (answer instanceof Error) throw answer;
    return answer.clone();
  });
  const base: ServerMoveDeps = {
    origin: 'https://yo.example.com:18178',
    fetchImpl: fetchImpl as unknown as typeof fetch,
    storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) },
    navigate: vi.fn(),
    androidShell: null,
  };
  return { ...base, ...overrides, fetchImpl: overrides.fetchImpl ?? base.fetchImpl, mock: fetchImpl, store };
}

describe('moving to the public address', () => {
  it('browser/desktop: navigates to the same-origin move route, once per session', async () => {
    const d = deps();
    expect(await moveToPublicOrigin(d)).toBe(true);
    expect(d.navigate).toHaveBeenCalledWith('/api/server/move');
    expect(await moveToPublicOrigin(d)).toBe(false);
    expect(d.navigate).toHaveBeenCalledTimes(1);
  });

  it('does nothing on the public address itself, or without PUBLIC_ORIGIN, or on an old server', async () => {
    const here = deps({ origin: PUBLIC });
    expect(await moveToPublicOrigin(here)).toBe(false);
    const unset = deps({ answers: { '/api/server': json({ name: 'Concord', publicOrigin: null }) } });
    expect(await moveToPublicOrigin(unset)).toBe(false);
    const old = deps({ answers: {} });
    expect(await moveToPublicOrigin(old)).toBe(false);
    for (const d of [here, unset, old]) expect(d.navigate).not.toHaveBeenCalled();
  });

  it('stays put when the public address does not answer as this server', async () => {
    const down = deps({
      answers: { '/api/server': json({ publicOrigin: PUBLIC }), [`${PUBLIC}/api/server`]: new TypeError('Failed to fetch') },
    });
    expect(await moveToPublicOrigin(down)).toBe(false);
    const other = deps({
      answers: { '/api/server': json({ publicOrigin: PUBLIC }), [`${PUBLIC}/api/server`]: json({ publicOrigin: 'https://x.example.com' }) },
    });
    expect(await moveToPublicOrigin(other)).toBe(false);
    expect(down.navigate).not.toHaveBeenCalled();
    expect(other.navigate).not.toHaveBeenCalled();
  });

  it('Android: changes the saved server natively, with the handoff path', async () => {
    const setServer = vi.fn().mockResolvedValue({});
    const d = deps({
      androidShell: { setServer },
      answers: {
        '/api/server': json({ publicOrigin: PUBLIC }),
        [`${PUBLIC}/api/server`]: json({ publicOrigin: PUBLIC }),
        '/api/server/handoff': json({ url: `${PUBLIC}/api/auth/handoff?token=abc`, origin: PUBLIC, next: '/api/auth/handoff?token=abc' }),
      },
    });
    expect(await moveToPublicOrigin(d)).toBe(true);
    expect(setServer).toHaveBeenCalledWith({ url: PUBLIC, next: '/api/auth/handoff?token=abc' });
    expect(d.navigate).not.toHaveBeenCalled();
  });

  it('Android without a session still moves (login on the new address); a shell without setServer stays', async () => {
    const setServer = vi.fn().mockResolvedValue({});
    const signedOut = deps({ androidShell: { setServer } });
    expect(await moveToPublicOrigin(signedOut)).toBe(true);
    expect(setServer).toHaveBeenCalledWith({ url: PUBLIC, next: undefined });
    const oldShell = deps({ androidShell: {} });
    expect(await moveToPublicOrigin(oldShell)).toBe(false);
    expect(oldShell.navigate).not.toHaveBeenCalled();
  });
});
