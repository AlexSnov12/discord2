/**
 * Moving to the server's public address (PUBLIC_ORIGIN, backend/src/routes/server.ts) without signing in again.
 *
 * The site may be open on an old address (e.g. `yo.example.com:18178`, saved in the apps already installed) while
 * the public one is another (`concord.example.com`). On start, if the server says so and the public address
 * answers, the page goes there:
 *  - browser and desktop app: navigate to `/api/server/move` on the same origin; the server redirects to the public
 *    address carrying the session (the desktop app follows server redirects; a cross-origin `location` change would
 *    open the system browser instead);
 *  - Android app: it only loads its saved server, so it is told natively to change it (`Shell.setServer`), with the
 *    handoff path as `next` (shell 2.13+; older shells ignore it and show the login screen on the new address).
 * One attempt per tab session, so a public address that fails never causes a loop.
 */

const TRIED_KEY = 'discord2.serverMoveTried';
const PROBE_TIMEOUT_MS = 5000;

interface ServerInfo {
  publicOrigin?: unknown;
}

interface ShellServerPlugin {
  setServer?(options: { url: string; next?: string }): Promise<unknown>;
}

export interface ServerMoveDeps {
  origin: string;
  fetchImpl: typeof fetch;
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  navigate: (url: string) => void;
  /** The Android shell's `Shell` plugin, when running inside it. */
  androidShell: ShellServerPlugin | null;
}

function defaultDeps(): ServerMoveDeps {
  let storage: ServerMoveDeps['storage'] = null;
  try {
    storage = window.sessionStorage;
  } catch {
    storage = null;
  }
  const cap = (window as unknown as { Capacitor?: { getPlatform?: () => string; Plugins?: { Shell?: ShellServerPlugin } } })
    .Capacitor;
  return {
    origin: window.location.origin,
    fetchImpl: (...args) => fetch(...args),
    storage,
    navigate: (url) => window.location.replace(url),
    androidShell: cap?.getPlatform?.() === 'android' ? (cap.Plugins?.Shell ?? null) : null,
  };
}

async function readPublicOrigin(fetchImpl: typeof fetch, base: string, init: RequestInit): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${base}/api/server`, { ...init, signal: controller.signal, cache: 'no-store' });
    if (!res.ok) return null;
    const info = (await res.json()) as ServerInfo;
    return typeof info.publicOrigin === 'string' && /^https:\/\/[^/]+$/i.test(info.publicOrigin) ? info.publicOrigin : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Returns true when the page is leaving for the public address. */
export async function moveToPublicOrigin(deps: ServerMoveDeps = defaultDeps()): Promise<boolean> {
  const { origin, fetchImpl, storage } = deps;
  if (storage?.getItem(TRIED_KEY)) return false;
  const target = await readPublicOrigin(fetchImpl, '', { credentials: 'include' });
  if (!target || target.toLowerCase() === origin.toLowerCase()) return false;
  // The public address must answer as this same server before anyone is sent there.
  const confirmed = await readPublicOrigin(fetchImpl, target, { mode: 'cors', credentials: 'omit' });
  if (confirmed?.toLowerCase() !== target.toLowerCase()) return false;
  storage?.setItem(TRIED_KEY, '1');

  if (deps.androidShell) {
    if (typeof deps.androidShell.setServer !== 'function') return false;
    let next: string | undefined;
    try {
      const res = await fetchImpl('/api/server/handoff', { method: 'POST', credentials: 'include' });
      if (res.ok) {
        const body = (await res.json()) as { next?: unknown };
        if (typeof body.next === 'string' && body.next.startsWith('/api/auth/handoff?')) next = body.next;
      }
    } catch {
      next = undefined;
    }
    try {
      await deps.androidShell.setServer({ url: target, next });
      return true;
    } catch {
      return false;
    }
  }

  deps.navigate('/api/server/move');
  return true;
}
