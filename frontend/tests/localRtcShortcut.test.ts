import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  firstMid,
  installLocalRtcShortcut,
  loopbackCandidateLines,
  sdpServerUdpPort,
  serverUdpPort,
  stripServerUdpCandidates,
} from '../src/utils/localRtcShortcut.js';

const SERVER_UDP = 'candidate:1 1 udp 2130706431 198.44.159.43 20208 typ host';
const SERVER_TCP = 'candidate:2 1 tcp 1671430143 198.44.159.43 20208 typ host tcptype passive';
const SDP = `v=0\r\na=mid:0\r\na=${SERVER_UDP}\r\na=${SERVER_TCP}\r\na=end-of-candidates\r\n`;

describe('candidate and SDP helpers', () => {
  it('reads the port of server UDP host/srflx candidates', () => {
    expect(serverUdpPort(SERVER_UDP)).toBe(20208);
    expect(serverUdpPort('a=candidate:2 1 UDP 1677729535 203.0.113.7 20208 typ srflx raddr 0.0.0.0 rport 0')).toBe(20208);
  });

  it('ignores tcp, relay, loopback and junk', () => {
    expect(serverUdpPort(SERVER_TCP)).toBeNull();
    expect(serverUdpPort('candidate:1 1 udp 2 203.0.113.7 3478 typ relay raddr 1.2.3.4 rport 5')).toBeNull();
    expect(serverUdpPort('candidate:1 1 udp 2130706431 127.0.0.1 20208 typ host')).toBeNull();
    expect(serverUdpPort('')).toBeNull();
    expect(serverUdpPort(undefined)).toBeNull();
  });

  it('finds and strips only server UDP candidates in an SDP', () => {
    expect(sdpServerUdpPort(SDP)).toBe(20208);
    expect(firstMid(SDP)).toBe('0');
    const out = stripServerUdpCandidates(SDP);
    expect(out).not.toContain(' udp ');
    expect(out).toContain(SERVER_TCP);
    expect(out).toContain('a=end-of-candidates\r\n');
    expect(sdpServerUdpPort(out)).toBeNull();
  });
});

type Handler = ((ev: { candidate: { candidate: string } | null }) => void) | null;

function makeCtor() {
  const added: RTCIceCandidateInit[] = [];
  const remoteSdps: string[] = [];
  class FakePc {
    signalingState = 'stable';
    private _h: Handler = null;
    async addIceCandidate(c?: RTCIceCandidateInit | null) {
      if (c) added.push(c);
    }
    async setRemoteDescription(d: RTCSessionDescriptionInit) {
      remoteSdps.push(d.sdp ?? '');
    }
    get onicecandidate(): Handler {
      return this._h;
    }
    set onicecandidate(h: Handler) {
      this._h = h;
    }
    /** Simulates the browser emitting a local candidate. */
    emit(candidate: string | null) {
      this._h?.({ candidate: candidate ? { candidate } : null });
    }
  }
  return { FakePc, added, remoteSdps };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('installLocalRtcShortcut', () => {
  afterEach(() => vi.useRealTimers());

  it('replaces server UDP candidates with loopback ones and drops our candidates when local', async () => {
    const { FakePc, added, remoteSdps } = makeCtor();
    const probe = vi.fn(async () => true);
    expect(installLocalRtcShortcut(probe, FakePc)).toBe(true);
    expect(installLocalRtcShortcut(probe, FakePc)).toBe(false); // idempotent

    const pc = new FakePc();
    const sent: Array<string | null> = [];
    (pc as unknown as { onicecandidate: Handler }).onicecandidate = (ev) => sent.push(ev.candidate?.candidate ?? null);

    pc.emit('candidate:9 1 udp 2113937151 192.168.1.50 50000 typ host'); // held until we know
    await (pc as unknown as RTCPeerConnection).addIceCandidate({ candidate: SERVER_UDP, sdpMid: '0', sdpMLineIndex: 0 });
    await (pc as unknown as RTCPeerConnection).addIceCandidate({ candidate: SERVER_TCP, sdpMid: '0', sdpMLineIndex: 0 });
    pc.emit('candidate:10 1 udp 1677729535 66.9.176.68 50001 typ srflx raddr 0.0.0.0 rport 0');
    pc.emit(null);

    expect(probe).toHaveBeenCalledWith(20208);
    expect(added.map((c) => c.candidate)).toEqual([...loopbackCandidateLines(20208), SERVER_TCP]);
    expect(added[0].sdpMid).toBe('0');
    expect(sent).toEqual([null]); // only the end-of-candidates marker

    await (pc as unknown as RTCPeerConnection).setRemoteDescription({ type: 'answer', sdp: SDP });
    expect(remoteSdps[0]).not.toContain(' udp ');
    expect(remoteSdps[0]).toContain(SERVER_TCP);
    expect(added.slice(-2).map((c) => c.candidate)).toEqual(loopbackCandidateLines(20208));
  });

  it('changes nothing when the port is not served locally, releasing held candidates', async () => {
    const { FakePc, added, remoteSdps } = makeCtor();
    const probe = vi.fn(async () => false);
    installLocalRtcShortcut(probe, FakePc);
    const pc = new FakePc();
    const sent: Array<string | null> = [];
    (pc as unknown as { onicecandidate: Handler }).onicecandidate = (ev) => sent.push(ev.candidate?.candidate ?? null);

    pc.emit('candidate:9 1 udp 2113937151 192.168.1.50 50000 typ host');
    expect(sent).toEqual([]);
    await (pc as unknown as RTCPeerConnection).addIceCandidate({ candidate: SERVER_UDP, sdpMid: '0' });
    expect(sent).toEqual(['candidate:9 1 udp 2113937151 192.168.1.50 50000 typ host']);
    pc.emit('candidate:10 1 udp 1677729535 66.9.176.68 50001 typ srflx raddr 0.0.0.0 rport 0');
    expect(sent).toHaveLength(2);
    expect(added.map((c) => c.candidate)).toEqual([SERVER_UDP]);
    await (pc as unknown as RTCPeerConnection).setRemoteDescription({ type: 'answer', sdp: SDP });
    expect(remoteSdps[0]).toBe(SDP);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('releases held candidates after the hold time if no server candidate arrives', async () => {
    vi.useFakeTimers();
    const { FakePc } = makeCtor();
    installLocalRtcShortcut(async () => true, FakePc, 2000);
    const pc = new FakePc();
    const sent: Array<string | null> = [];
    (pc as unknown as { onicecandidate: Handler }).onicecandidate = (ev) => sent.push(ev.candidate?.candidate ?? null);
    pc.emit('candidate:9 1 udp 2113937151 192.168.1.50 50000 typ host');
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(2000);
    await flush;
    expect(sent).toEqual(['candidate:9 1 udp 2113937151 192.168.1.50 50000 typ host']);
  });
});
