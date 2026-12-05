/**
 * Local RTC shortcut (docs/propuesta-publicar-local.md).
 *
 * The Discord 2 LiveKit server runs on the host's PC behind gluetun and only advertises the AirVPN
 * address, so media between the server and a client on that same PC went out through the ISP, into
 * the VPN and back (~180 ms, and the tunnel's upload). The stack publishes the RTC port on the
 * host's 127.0.0.1, so a client on that PC can reach LiveKit over loopback.
 *
 * Adding a loopback candidate next to the VPN one is not enough: both paths are checked from the
 * same client socket, so LiveKit (pion) sees two pairs with equal priority and, on a tie, switches
 * to the one whose check completes last: the VPN. So once we know the server is local:
 *  - every server UDP candidate (trickled or inside an SDP) is replaced by `127.0.0.1:<port>`
 *    (UDP, plus TCP passive); the server's TCP candidates stay as the fallback;
 *  - our own candidates are not sent to the server, so it cannot start checks over the VPN either.
 * Until the first server UDP candidate gives us the port, our candidates are held back (2 s max).
 *
 * Only active inside the desktop app, whose main process checks that something is actually
 * listening on that loopback port (`desktop/src/localRtc.js`); in a plain browser, or on a friend's
 * PC, nothing changes. The native engine does the same in `native-client/vendor/livekit`.
 */

type PortProbe = (port: number) => Promise<boolean>;

/** Longest time our candidates are held back waiting for the first server candidate. */
export const HOLD_MS = 2_000;

/** Port of a server UDP host/srflx candidate (not loopback), or null. */
export function serverUdpPort(candidate: string | undefined | null): number | null {
  if (!candidate) return null;
  const f = candidate.trim().replace(/^a=/, '').split(/\s+/);
  // foundation component transport priority address port "typ" type ...
  if (f.length < 8 || !f[0].startsWith('candidate:')) return null;
  if (f[2].toLowerCase() !== 'udp' || f[6] !== 'typ') return null;
  if (f[4].startsWith('127.')) return null;
  if (f[7] !== 'host' && f[7] !== 'srflx') return null;
  const port = Number(f[5]);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

/** Loopback candidate lines for `port`: UDP first, TCP passive as a fallback. */
export function loopbackCandidateLines(port: number): [string, string] {
  return [
    `candidate:3735928559 1 udp 2130706431 127.0.0.1 ${port} typ host generation 0`,
    `candidate:3735928560 1 tcp 1518280447 127.0.0.1 ${port} typ host tcptype passive generation 0`,
  ];
}

/** First server UDP candidate port found in an SDP. */
export function sdpServerUdpPort(sdp: string | undefined | null): number | null {
  for (const line of (sdp ?? '').split(/\r?\n/)) {
    if (!line.startsWith('a=candidate:')) continue;
    const port = serverUdpPort(line);
    if (port !== null) return port;
  }
  return null;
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
  held: Event[];
  handler: ((ev: Event) => unknown) | null;
  timer: ReturnType<typeof setTimeout> | null;
}

const INSTALLED = Symbol.for('discord2.localRtcShortcut');

type PcLike = {
  signalingState?: string;
  addIceCandidate: (candidate?: RTCIceCandidateInit | RTCIceCandidate | null) => Promise<void>;
  setRemoteDescription: (desc: RTCSessionDescriptionInit) => Promise<void>;
};

/**
 * Patches `RTCPeerConnection.prototype` (addIceCandidate, setRemoteDescription and the
 * `onicecandidate` handler, which is what livekit-client uses) as described above. Idempotent.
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
      s = { decision: 'unknown', held: [], handler: null, timer: null };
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

  const decide = async (pc: object, port: number): Promise<boolean> => {
    const s = stateOf(pc);
    if (s.decision !== 'unknown') return s.decision === 'local';
    let local = false;
    try {
      local = (await probe(port)) === true;
    } catch {
      local = false;
    }
    if (s.decision === 'unknown') {
      s.decision = local ? 'local' : 'remote';
      if (local) {
        // Only the end-of-candidates marker (if any) still goes out.
        s.held = s.held.filter((ev) => !(ev as RTCPeerConnectionIceEvent).candidate?.candidate);
        console.info(`[local-rtc] LiveKit is on this PC (127.0.0.1:${port}); using loopback`);
      }
      release(pc, s);
    }
    return s.decision === 'local';
  };

  const addLoopback = async (pc: PcLike, port: number, sdpMid?: string | null, sdpMLineIndex?: number | null) => {
    for (const line of loopbackCandidateLines(port)) {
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
    const port = serverUdpPort(candidate?.candidate);
    if (port !== null && (await decide(this, port))) {
      if (this.signalingState === 'closed') return;
      await addLoopback(this, port, candidate?.sdpMid, candidate?.sdpMLineIndex);
      return;
    }
    await origAdd.call(this, candidate);
  };

  proto.setRemoteDescription = async function patchedSetRemoteDescription(
    this: PcLike,
    desc: RTCSessionDescriptionInit,
  ): Promise<void> {
    const port = sdpServerUdpPort(desc?.sdp);
    if (port === null || !desc?.sdp || !(await decide(this, port))) {
      await origSrd.call(this, desc);
      return;
    }
    const sdp = desc.sdp;
    await origSrd.call(this, { type: desc.type, sdp: stripServerUdpCandidates(sdp) });
    await addLoopback(this, port, firstMid(sdp) ?? '0', 0);
  };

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
    discord2Desktop?: { isDesktop?: boolean; probeLocalRtcPort?: (port: number) => Promise<unknown> };
  }).discord2Desktop;
  if (!api || api.isDesktop !== true || typeof api.probeLocalRtcPort !== 'function') return false;
  const probeLocalRtcPort = api.probeLocalRtcPort;
  return installLocalRtcShortcut(async (port) => (await probeLocalRtcPort(port)) === true);
}
