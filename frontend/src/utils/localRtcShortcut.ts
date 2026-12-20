/**
 * Local RTC shortcut (docs/historico/propuesta-publicar-local.md).
 *
 * The Discord 2 LiveKit server runs on the host's PC behind gluetun and only advertises the AirVPN
 * address, so media between the server and a client on that same PC went out through the ISP, into
 * the VPN and back (~180 ms, and the tunnel's upload). The stack publishes the RTC port on the
 * host's 127.0.0.1, so a client on that PC can reach LiveKit over loopback.
 *
 * On Windows that is not enough: WebRTC binds one socket per network interface (e.g. the LAN IP)
 * and Windows (strong host model) refuses to send from such a socket to 127.0.0.1, so the loopback
 * candidate never gets checked. The desktop shell therefore also gives us this PC's own address on
 * the route to the server; the Windows stack publishes the RTC port on every interface
 * (docker-compose.windows.yml), and a socket may always send to its own address.
 *
 * Adding a loopback candidate next to the VPN one is not enough: both paths are checked from the
 * same client socket, so LiveKit (pion) sees two pairs with equal priority and, on a tie, switches
 * to the one whose check completes last: the VPN. So once we know the server is local:
 *  - every server UDP candidate (trickled or inside an SDP) is replaced by local ones
 *    (`127.0.0.1` and the LAN address, UDP plus TCP passive); the server's TCP candidates stay as
 *    the fallback;
 *  - our own candidates are not sent to the server, so it cannot start checks over the VPN either:
 *    not trickled, and stripped from renegotiation offers/answers (the browser copies the
 *    candidates gathered so far into every new offer).
 * Until the first server UDP candidate gives us the port, our candidates are held back (2 s max).
 *
 * Only active inside the desktop app, whose main process checks that something is actually
 * listening on that loopback port (`desktop/src/localRtc.js`); in a plain browser, or on a friend's
 * PC, nothing changes. The native engine does the same in `native-client/vendor/livekit`.
 */

/**
 * Whether the RTC port is served on this PC: `true` (loopback only, older desktop shells), the list
 * of local hosts to use, or false/null when it is not.
 */
type PortProbe = (port: number, serverIp: string | null) => Promise<boolean | string[] | null>;

const LOOPBACK = '127.0.0.1';
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isIpv4(value: unknown): value is string {
  const m = typeof value === 'string' ? IPV4.exec(value) : null;
  return !!m && m.slice(1).every((n) => Number(n) <= 255);
}

/** Longest time our candidates are held back waiting for the first server candidate. */
export const HOLD_MS = 2_000;

/** Port of a server UDP host/srflx candidate (not loopback), or null. */
export function serverUdpPort(candidate: string | undefined | null): number | null {
  return serverUdpCandidate(candidate)?.port ?? null;
}

/** Address (when it is an IPv4 literal) and port of a server UDP host/srflx candidate, or null. */
export function serverUdpCandidate(
  candidate: string | undefined | null,
): { ip: string | null; port: number } | null {
  if (!candidate) return null;
  const f = candidate.trim().replace(/^a=/, '').split(/\s+/);
  // foundation component transport priority address port "typ" type ...
  if (f.length < 8 || !f[0].startsWith('candidate:')) return null;
  if (f[2].toLowerCase() !== 'udp' || f[6] !== 'typ') return null;
  if (f[4].startsWith('127.')) return null;
  if (f[7] !== 'host' && f[7] !== 'srflx') return null;
  const port = Number(f[5]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { ip: isIpv4(f[4]) ? f[4] : null, port };
}

/**
 * Local candidate lines for `port`: for each host, UDP first and TCP passive as a fallback. Each
 * host has its own foundations and a slightly lower priority than the previous one, so loopback
 * (first) wins a tie. Same lines as the native engine (vendor/livekit local_rtc.rs).
 */
export function loopbackCandidateLines(port: number, hosts: readonly string[] = [LOOPBACK]): string[] {
  const lines: string[] = [];
  hosts.forEach((host, i) => {
    const foundation = 3735928559 + i * 2;
    const step = i * 256;
    lines.push(`candidate:${foundation} 1 udp ${2130706431 - step} ${host} ${port} typ host generation 0`);
    lines.push(
      `candidate:${foundation + 1} 1 tcp ${1518280447 - step} ${host} ${port} typ host tcptype passive generation 0`,
    );
  });
  return lines;
}

/** First server UDP candidate found in an SDP. */
export function sdpServerUdpCandidate(
  sdp: string | undefined | null,
): { ip: string | null; port: number } | null {
  for (const line of (sdp ?? '').split(/\r?\n/)) {
    if (!line.startsWith('a=candidate:')) continue;
    const c = serverUdpCandidate(line);
    if (c) return c;
  }
  return null;
}

/** First server UDP candidate port found in an SDP. */
export function sdpServerUdpPort(sdp: string | undefined | null): number | null {
  return sdpServerUdpCandidate(sdp)?.port ?? null;
}

/** The SDP without any `a=candidate` line (what we send to a local server). */
export function stripAllCandidates(sdp: string): string {
  return sdp.replace(/^a=candidate:[^\r\n]*(\r?\n|$)/gm, '');
}

/** Hosts for the local candidates from a probe answer, or null when the server is not local. */
export function localHostsFromProbe(answer: unknown): string[] | null {
  if (answer === true) return [LOOPBACK];
  if (!Array.isArray(answer)) return null;
  const hosts = answer.filter(isIpv4).filter((h, i, all) => all.indexOf(h) === i);
  if (hosts.length === 0) return null;
  return hosts.includes(LOOPBACK) ? [LOOPBACK, ...hosts.filter((h) => h !== LOOPBACK)] : [LOOPBACK, ...hosts];
}

/** The SDP without its server UDP candidates (everything else untouched). */
export function stripServerUdpCandidates(sdp: string): string {
  return sdp.replace(/^a=candidate:[^\r\n]*(\r?\n|$)/gm, (line) =>
    serverUdpPort(line) !== null ? '' : line,
  );
}

/** First `a=mid:` value of an SDP. */
export function firstMid(sdp: string): string | null {
  const m = /^a=mid:([^\r\n]+)/m.exec(sdp);
  return m ? m[1].trim() : null;
}

type Decision = 'unknown' | 'local' | 'remote';

interface PcState {
  decision: Decision;
  hosts: string[];
  held: Event[];
  handler: ((ev: Event) => unknown) | null;
  timer: ReturnType<typeof setTimeout> | null;
}

const INSTALLED = Symbol.for('discord2.localRtcShortcut');

type PcLike = {
  signalingState?: string;
  createOffer?: (...args: unknown[]) => Promise<RTCSessionDescriptionInit>;
  createAnswer?: (...args: unknown[]) => Promise<RTCSessionDescriptionInit>;
  addIceCandidate: (candidate?: RTCIceCandidateInit | RTCIceCandidate | null) => Promise<void>;
  setRemoteDescription: (desc: RTCSessionDescriptionInit) => Promise<void>;
};

/**
 * Patches `RTCPeerConnection.prototype` (addIceCandidate, setRemoteDescription, createOffer,
 * createAnswer and the `onicecandidate` handler, which is what livekit-client uses) as described
 * above. Idempotent.
 * Returns false when it could not (or did not need to) install.
 */
export function installLocalRtcShortcut(
  probe: PortProbe,
  pcCtor: { prototype: unknown } | undefined = typeof RTCPeerConnection !== 'undefined'
    ? RTCPeerConnection
    : undefined,
  holdMs: number = HOLD_MS,
): boolean {
  if (!pcCtor) return false;
  const proto = pcCtor.prototype as Record<PropertyKey, unknown>;
  if (proto[INSTALLED]) return false;
  const origAdd = proto.addIceCandidate as PcLike['addIceCandidate'] | undefined;
  const origSrd = proto.setRemoteDescription as PcLike['setRemoteDescription'] | undefined;
  if (typeof origAdd !== 'function' || typeof origSrd !== 'function') return false;
  const handlerDesc = Object.getOwnPropertyDescriptor(proto, 'onicecandidate');

  const states = new WeakMap<object, PcState>();
  const stateOf = (pc: object): PcState => {
    let s = states.get(pc);
    if (!s) {
      s = { decision: 'unknown', hosts: [], held: [], handler: null, timer: null };
      states.set(pc, s);
    }
    return s;
  };

  const release = (pc: object, s: PcState) => {
    const held = s.held;
    s.held = [];
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    for (const ev of held) s.handler?.call(pc, ev);
  };

  const decide = async (pc: object, port: number, serverIp: string | null): Promise<boolean> => {
    const s = stateOf(pc);
    if (s.decision !== 'unknown') return s.decision === 'local';
    let hosts: string[] | null = null;
    try {
      hosts = localHostsFromProbe(await probe(port, serverIp));
    } catch {
      hosts = null;
    }
    if (s.decision === 'unknown') {
      s.decision = hosts ? 'local' : 'remote';
      if (hosts) {
        s.hosts = hosts;
        // Only the end-of-candidates marker (if any) still goes out.
        s.held = s.held.filter((ev) => !(ev as RTCPeerConnectionIceEvent).candidate?.candidate);
        console.info(`[local-rtc] LiveKit is on this PC (127.0.0.1:${port}); candidates on ${hosts.join(', ')}`);
      }
      release(pc, s);
    }
    return s.decision === 'local';
  };

  const addLoopback = async (pc: PcLike, port: number, sdpMid?: string | null, sdpMLineIndex?: number | null) => {
    const hosts = stateOf(pc).hosts;
    for (const line of loopbackCandidateLines(port, hosts.length ? hosts : [LOOPBACK])) {
      try {
        await origAdd.call(pc, {
          candidate: line,
          sdpMid: sdpMid ?? undefined,
          sdpMLineIndex: sdpMLineIndex ?? undefined,
        });
      } catch (err) {
        console.warn('[local-rtc] loopback candidate rejected', line, err);
      }
    }
  };

  proto.addIceCandidate = async function patchedAddIceCandidate(
    this: PcLike,
    candidate?: RTCIceCandidateInit | RTCIceCandidate | null,
  ): Promise<void> {
    const server = serverUdpCandidate(candidate?.candidate);
    if (server && (await decide(this, server.port, server.ip))) {
      if (this.signalingState === 'closed') return;
      await addLoopback(this, server.port, candidate?.sdpMid, candidate?.sdpMLineIndex);
      return;
    }
    await origAdd.call(this, candidate);
  };

  proto.setRemoteDescription = async function patchedSetRemoteDescription(
    this: PcLike,
    desc: RTCSessionDescriptionInit,
  ): Promise<void> {
    const server = sdpServerUdpCandidate(desc?.sdp);
    if (!server || !desc?.sdp || !(await decide(this, server.port, server.ip))) {
      await origSrd.call(this, desc);
      return;
    }
    const sdp = desc.sdp;
    await origSrd.call(this, { type: desc.type, sdp: stripServerUdpCandidates(sdp) });
    await addLoopback(this, server.port, firstMid(sdp) ?? '0', 0);
  };

  // Offers/answers created once the server is known to be local go out without our candidates.
  for (const name of ['createOffer', 'createAnswer'] as const) {
    const orig = proto[name] as PcLike['createOffer'] | undefined;
    if (typeof orig !== 'function') continue;
    proto[name] = function patchedCreateDescription(this: PcLike, ...args: unknown[]) {
      const result = orig.apply(this, args);
      // Legacy callback form: leave it alone.
      if (typeof args[0] === 'function' || !(result instanceof Promise)) return result;
      return result.then((desc) => {
        if (states.get(this)?.decision !== 'local' || !desc?.sdp) return desc;
        const sdp = stripAllCandidates(desc.sdp);
        return sdp === desc.sdp ? desc : { type: desc.type, sdp };
      });
    };
  }

  if (handlerDesc?.get && handlerDesc.set) {
    const { get, set } = handlerDesc;
    Object.defineProperty(proto, 'onicecandidate', {
      configurable: true,
      enumerable: handlerDesc.enumerable,
      get(this: object) {
        return states.get(this)?.handler ?? get.call(this);
      },
      set(this: object, handler: ((ev: Event) => unknown) | null) {
        const s = stateOf(this);
        s.handler = typeof handler === 'function' ? handler : null;
        if (!s.handler) {
          set.call(this, null);
          return;
        }
        const pc = this;
        set.call(this, (ev: Event) => {
          if (s.decision === 'remote') return s.handler?.call(pc, ev);
          const hasCandidate = !!(ev as RTCPeerConnectionIceEvent).candidate?.candidate;
          if (s.decision === 'local') return hasCandidate ? undefined : s.handler?.call(pc, ev);
          s.held.push(ev);
          if (!s.timer) {
            s.timer = setTimeout(() => {
              s.timer = null;
              if (s.decision === 'unknown') {
                s.decision = 'remote';
                release(pc, s);
              }
            }, holdMs);
          }
          return undefined;
        });
      },
    });
  }

  proto[INSTALLED] = true;
  return true;
}

/** Installs the shortcut when running inside a desktop shell that can probe loopback ports. */
export function installLocalRtcShortcutFromDesktop(): boolean {
  if (typeof window === 'undefined') return false;
  const api = (window as unknown as {
    discord2Desktop?: {
      isDesktop?: boolean;
      probeLocalRtcPort?: (port: number) => Promise<unknown>;
      localRtcHosts?: (port: number, serverIp: string | null) => Promise<unknown>;
    };
  }).discord2Desktop;
  if (!api || api.isDesktop !== true) return false;
  const { localRtcHosts, probeLocalRtcPort } = api;
  if (typeof localRtcHosts === 'function') {
    // Desktop 2.5.2+: loopback plus this PC's LAN address (needed on Windows).
    return installLocalRtcShortcut(async (port, serverIp) => {
      const hosts = await localRtcHosts(port, serverIp);
      return Array.isArray(hosts) ? (hosts as string[]) : null;
    });
  }
  if (typeof probeLocalRtcPort !== 'function') return false;
  return installLocalRtcShortcut(async (port) => (await probeLocalRtcPort(port)) === true);
}
