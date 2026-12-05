/**
 * Local RTC shortcut (docs/propuesta-publicar-local.md).
 *
 * The Discord 2 LiveKit server runs on the host's PC behind gluetun and only advertises the AirVPN
 * address, so media between the server and a client on that same PC went out through the ISP, into
 * the VPN and back (~180 ms, and the tunnel's upload). The stack publishes the RTC port on the
 * host's 127.0.0.1, so for each UDP candidate the server sends we also add `127.0.0.1:<port>` and
 * let ICE pick it when it works.
 *
 * Only active inside the desktop app, whose main process checks that something is actually
 * listening on that loopback port (`desktop/src/localRtc.js`); in a plain browser, or on a friend's
 * PC, nothing changes. The native engine does the same in `native-client/vendor/livekit`.
 */

type PortProbe = (port: number) => Promise<boolean>;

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

const INSTALLED = Symbol.for('discord2.localRtcShortcut');

type PcProto = {
  addIceCandidate: (candidate?: RTCIceCandidateInit | RTCIceCandidate | null) => Promise<void>;
  [INSTALLED]?: boolean;
};

/**
 * Wraps `RTCPeerConnection.prototype.addIceCandidate` so every server UDP candidate is followed by
 * the loopback ones when `probe(port)` says the port is served locally. Idempotent.
 * Returns false when it could not (or did not need to) install.
 */
export function installLocalRtcShortcut(
  probe: PortProbe,
  pcCtor: { prototype: unknown } | undefined = typeof RTCPeerConnection !== 'undefined'
    ? RTCPeerConnection
    : undefined,
): boolean {
  if (!pcCtor) return false;
  const proto = pcCtor.prototype as PcProto;
  if (proto[INSTALLED]) return false;
  const original = proto.addIceCandidate;
  if (typeof original !== 'function') return false;

  proto.addIceCandidate = async function patchedAddIceCandidate(
    this: RTCPeerConnection,
    candidate?: RTCIceCandidateInit | RTCIceCandidate | null,
  ): Promise<void> {
    await original.call(this, candidate);
    const port = serverUdpPort(candidate?.candidate);
    if (port === null) return;
    let local = false;
    try {
      local = await probe(port);
    } catch {
      local = false;
    }
    if (!local || this.signalingState === 'closed') return;
    for (const line of loopbackCandidateLines(port)) {
      try {
        await original.call(this, {
          candidate: line,
          sdpMid: candidate?.sdpMid ?? undefined,
          sdpMLineIndex: candidate?.sdpMLineIndex ?? undefined,
        });
      } catch (err) {
        console.warn('[local-rtc] loopback candidate rejected', line, err);
      }
    }
  };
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
