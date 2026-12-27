import { describe, expect, it, vi } from 'vitest';
import { DiagLogger, QUEUE_MAX, errorFields, scrubText } from '../src/utils/diagLog';
import { describeRoute, logNativeEvent, micLevelDb, recentCallStats, summarizeStats } from '../src/utils/voiceDiag';
import * as diagModule from '../src/utils/diagLog';

type Call = { url: string; init: RequestInit };

function fakeFetch(statuses: number[] = []) {
  const calls: Call[] = [];
  const impl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const status = statuses.length ? statuses.shift()! : 204;
    return new Response(status === 204 ? null : '{}', { status });
  });
  return { calls, impl: impl as unknown as typeof fetch };
}

function makeLogger(statuses?: number[]) {
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const f = fakeFetch(statuses);
  const logger = new DiagLogger({
    fetchImpl: f.impl,
    now: () => 1000,
    userAgent: 'Mozilla/5.0 (Linux; Android 14) Discord2Android/2.14.0',
    platform: 'android',
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
  });
  return { logger, timers, ...f };
}

const body = (c: Call) => JSON.parse(String(c.init.body));

describe('scrubText / errorFields', () => {
  it('quita IPs, e-mails, tokens y rutas de URL', () => {
    const out = scrubText('fallo 10.0.0.5:7881 de ana@x.com en https://h.example/api/x?token=abc clave abcdefghijklmnopqrstuvwxyz0123456789');
    expect(out).not.toMatch(/10\.0\.0\.5|ana@|\/api\/x|token=abc|abcdefghijklmnop/);
    expect(out).toContain('https://h.example/…');
  });

  it('da nombre, mensaje y una pila corta con solo los nombres de archivo', () => {
    const err = new TypeError('x is undefined');
    err.stack = 'TypeError: x is undefined\n    at foo (https://concord.example.com/assets/VoiceStage-abc.js:10:5)\n    at bar (https://concord.example.com/assets/index.js:1:1)';
    const f = errorFields(err);
    expect(f.err).toBe('TypeError: x is undefined');
    expect(f.stack).toBe('foo VoiceStage-abc.js:10:5 | bar index.js:1:1');
  });
});

describe('DiagLogger', () => {
  it('envía en lote con los datos del cliente tras el intervalo', async () => {
    const { logger, timers, calls } = makeLogger();
    logger.log('voz', 'joined', { ms: 820, mode: 'navegador', skip: undefined });
    logger.log('pantalla', 'share_started', { fps: 30 });
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(30_000);
    timers[0].fn();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].url).toBe('/api/client-logs');
    expect(body(calls[0])).toEqual({
      client: { platform: 'android', version: '2.14.0', os: 'Android 14' },
      events: [
        { t: 1000, lvl: 'info', area: 'voz', ev: 'joined', d: { ms: 820, mode: 'navegador' } },
        { t: 1000, lvl: 'info', area: 'pantalla', ev: 'share_started', d: { fps: 30 } },
      ],
    });
    expect(logger.pending).toBe(0);
  });

  it('un error se envía enseguida (2 s)', () => {
    const { logger, timers } = makeLogger();
    logger.log('voz', 'join_failed', { err: 'x' }, 'error');
    expect(timers.map((t) => t.ms)).toEqual([2000]);
  });

  it('deja de enviar si el servidor lo tiene desactivado o no hay sesión', async () => {
    for (const status of [404, 401]) {
      const { logger, calls } = makeLogger([status]);
      logger.log('app', 'x');
      await logger.flush();
      expect(logger.active).toBe(false);
      logger.log('app', 'y');
      await logger.flush();
      expect(calls).toHaveLength(1);
      logger.resume();
      expect(logger.active).toBe(true);
    }
  });

  it('reintenta si falla la red o el servidor, y la cola no pasa del máximo', async () => {
    const { logger, calls } = makeLogger([503]);
    logger.log('app', 'a');
    await logger.flush();
    expect(logger.pending).toBe(1);
    await logger.flush();
    expect(calls).toHaveLength(2);
    expect(logger.pending).toBe(0);

    const big = makeLogger();
    for (let i = 0; i < QUEUE_MAX + 10; i += 1) big.logger.log('app', 'tick');
    expect(big.logger.pending).toBe(QUEUE_MAX);
    await big.logger.flush();
    const events = body(big.calls[0]).events;
    expect(events.at(-1)).toMatchObject({ ev: 'diag_dropped', d: { count: 10 } });
  });

  it('lee la configuración del servidor', async () => {
    const off = makeLogger();
    off.impl = vi.fn(async () => new Response(JSON.stringify({ enabled: false, flushSec: 30 }), { status: 200 })) as never;
    const logger = new DiagLogger({ fetchImpl: off.impl, platform: 'web' });
    await logger.configure();
    expect(logger.active).toBe(false);

    const old = new DiagLogger({ fetchImpl: (async () => new Response('', { status: 404 })) as never, platform: 'web' });
    await old.configure();
    expect(old.active).toBe(false);
  });

  it('nunca lanza aunque los datos sean raros', () => {
    const { logger } = makeLogger();
    expect(() => logger.log('app', 'x', { n: Number.NaN, inf: Infinity, s: 'a'.repeat(5000) })).not.toThrow();
  });
});

describe('voiceDiag', () => {
  const report = (stats: Array<Record<string, unknown>>) => ({ forEach: (cb: (s: Record<string, unknown>) => void) => stats.forEach(cb) });

  it('describe la ruta ICE elegida sin direcciones', () => {
    const r = report([
      { id: 'T1', type: 'transport', selectedCandidatePairId: 'P1' },
      { id: 'P1', type: 'candidate-pair', localCandidateId: 'L1', remoteCandidateId: 'R1', currentRoundTripTime: 0.042, availableOutgoingBitrate: 2_500_000 },
      { id: 'L1', type: 'local-candidate', candidateType: 'srflx', protocol: 'udp', address: '187.1.2.3' },
      { id: 'R1', type: 'remote-candidate', candidateType: 'host', address: '198.51.100.9' },
    ]);
    const route = describeRoute(r);
    expect(route).toEqual({ localType: 'srflx', remoteType: 'host', proto: 'udp', relayProto: undefined, rttMs: 42, outKbpsAvail: 2500 });
    expect(JSON.stringify(route)).not.toMatch(/187\.1|198\.51/);
  });

  it('resume pérdidas, jitter, audio ocultado y bitrate entre dos muestras', () => {
    const prev = new Map();
    const sample = (bytes: number, packets: number, lost: number, concealed: number, samples: number) =>
      report([
        { id: 'C1', type: 'codec', mimeType: 'audio/opus' },
        { id: 'IN1', type: 'inbound-rtp', kind: 'audio', codecId: 'C1', bytesReceived: bytes, packetsReceived: packets, packetsLost: lost, concealedSamples: concealed, totalSamplesReceived: samples, jitter: 0.031 },
        { id: 'RI', type: 'remote-inbound-rtp', kind: 'audio', roundTripTime: 0.12, fractionLost: 0.02 },
      ]);
    summarizeStats([sample(0, 0, 0, 0, 0)], prev, 0);
    const s = summarizeStats([sample(120_000, 950, 50, 4800, 48_000)], prev, 30_000);
    expect(s).toMatchObject({ inAudioKbps: 32, inLossPct: 5, concealedPct: 10, jitterMaxMs: 31, rttMs: 120, outLossPct: 2, audioCodec: 'audio/opus' });
  });

  it('solo apunta los eventos del motor nativo que interesan, sin nombres de dispositivo', () => {
    const spy = vi.spyOn(diagModule.diagLogger, 'log');
    logNativeEvent('audio_device_changed', { kind: 'input', state: 'lost', name: 'Micrófono de Ana' });
    logNativeEvent('screen_preview_frame', { data_url: 'data:image/png;base64,xxx' });
    logNativeEvent('error', { message: 'capture failed' });
    expect(spy.mock.calls).toEqual([
      ['audio', 'native_device', { kind: 'input', state: 'lost' }, 'warn'],
      ['voz', 'native_error', { msg: 'capture failed' }, 'error'],
    ]);
    spy.mockRestore();
  });

  it('reenvía tal cual las cifras del motor nativo y descarta áreas que no le tocan', () => {
    const spy = vi.spyOn(diagModule.diagLogger, 'log');
    logNativeEvent('diagnostics', { area: 'voz', ev: 'native_audio_in', level: 'warn', fields: { peer: 'user-2', lossPct: 6.1 } });
    logNativeEvent('diagnostics', { area: 'conexion', ev: 'x', fields: {} });
    logNativeEvent('diagnostics', { area: 'audio' });
    expect(spy.mock.calls).toEqual([['voz', 'native_audio_in', { peer: 'user-2', lossPct: 6.1 }, 'warn']]);
    spy.mockRestore();
  });

  it('calcula el nivel medio del micrófono entre dos muestras', () => {
    const prev = { value: null as { energy: number; duration: number } | null };
    const ms = (energy: number, duration: number) => report([{ id: 'S1', type: 'media-source', kind: 'audio', totalAudioEnergy: energy, totalSamplesDuration: duration }]);
    expect(micLevelDb([ms(0, 0)], prev)).toBeNull();
    // energía 0.03 en 30 s → media 0.001 → −30 dBFS
    expect(micLevelDb([ms(0.03, 30)], prev)).toBe(-30);
    expect(micLevelDb([ms(0.03, 60)], prev)).toBeNull();
  });

  it('mide la pérdida del vídeo recibido', () => {
    const prev = new Map();
    const v = (packets: number, lost: number, bytes: number) =>
      report([{ id: 'V1', type: 'inbound-rtp', kind: 'video', bytesReceived: bytes, packetsReceived: packets, packetsLost: lost, framesPerSecond: 30, frameHeight: 1080, freezeCount: 0 }]);
    summarizeStats([v(0, 0, 0)], prev, 0);
    expect(summarizeStats([v(900, 100, 7_500_000)], prev, 30_000)).toMatchObject({ inVideoLossPct: 10, inVideoKbps: 2000, inVideoFps: 30, inVideoHeight: 1080 });
  });

  it('el reporte lleva las últimas cifras del motor nativo (la peor persona del intervalo)', () => {
    logNativeEvent('diagnostics', { area: 'voz', ev: 'native_transport', fields: { rttMs: 80, localType: 'srflx' } });
    logNativeEvent('diagnostics', { area: 'voz', ev: 'native_audio_in', fields: { peer: 'user-2', lossPct: 7, concealedPct: 4 } });
    logNativeEvent('diagnostics', { area: 'voz', ev: 'native_audio_in', fields: { peer: 'user-3', lossPct: 0, concealedPct: 0 } });
    expect(recentCallStats()).toMatchObject({ rttMs: 80, localType: 'srflx', worstPeer: 'user-2', inLossPct: 7, concealedPct: 4 });
    expect(recentCallStats(Date.now() + 10 * 60_000)).toBeNull();
  });
});

