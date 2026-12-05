import { describe, expect, it, vi } from 'vitest';
import {
  installLocalRtcShortcut,
  loopbackCandidateLines,
  serverUdpPort,
} from '../src/utils/localRtcShortcut.js';

describe('serverUdpPort', () => {
  it('reads the port of server UDP host/srflx candidates', () => {
    expect(serverUdpPort('candidate:1 1 udp 2130706431 193.37.252.167 20208 typ host')).toBe(20208);
    expect(serverUdpPort('a=candidate:2 1 UDP 1677729535 203.0.113.7 20208 typ srflx raddr 0.0.0.0 rport 0')).toBe(20208);
  });

  it('ignores tcp, relay, loopback and junk', () => {
    expect(serverUdpPort('candidate:1 1 tcp 1518280447 203.0.113.7 20208 typ host tcptype passive')).toBeNull();
    expect(serverUdpPort('candidate:1 1 udp 2 203.0.113.7 3478 typ relay raddr 1.2.3.4 rport 5')).toBeNull();
    expect(serverUdpPort('candidate:1 1 udp 2130706431 127.0.0.1 20208 typ host')).toBeNull();
    expect(serverUdpPort('')).toBeNull();
    expect(serverUdpPort(undefined)).toBeNull();
  });
});

describe('installLocalRtcShortcut', () => {
  const makeCtor = () => {
    const added: RTCIceCandidateInit[] = [];
    class FakePc {
      signalingState = 'stable';
      async addIceCandidate(c?: RTCIceCandidateInit | null) {
        if (c) added.push(c);
      }
    }
    return { FakePc, added };
  };

  it('adds loopback candidates after a server UDP candidate when the port is local', async () => {
    const { FakePc, added } = makeCtor();
    const probe = vi.fn(async () => true);
    expect(installLocalRtcShortcut(probe, FakePc)).toBe(true);
    expect(installLocalRtcShortcut(probe, FakePc)).toBe(false); // idempotent

    const server = { candidate: 'candidate:1 1 udp 2130706431 193.37.252.167 20208 typ host', sdpMid: '0', sdpMLineIndex: 0 };
    await (new FakePc() as unknown as RTCPeerConnection).addIceCandidate(server);

    expect(probe).toHaveBeenCalledWith(20208);
    expect(added.map((c) => c.candidate)).toEqual([server.candidate, ...loopbackCandidateLines(20208)]);
    expect(added[1].sdpMid).toBe('0');
    expect(added[2].sdpMLineIndex).toBe(0);
  });

  it('adds nothing when the port is not served locally or the candidate does not qualify', async () => {
    const { FakePc, added } = makeCtor();
    const probe = vi.fn(async () => false);
    installLocalRtcShortcut(probe, FakePc);
    const pc = new FakePc() as unknown as RTCPeerConnection;
    await pc.addIceCandidate({ candidate: 'candidate:1 1 udp 2130706431 193.37.252.167 20208 typ host', sdpMid: '0' });
    await pc.addIceCandidate({ candidate: 'candidate:1 1 tcp 1518280447 193.37.252.167 20208 typ host tcptype passive', sdpMid: '0' });
    expect(added).toHaveLength(2);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});
