import { describe, expect, it, vi } from 'vitest';
import {
  SCREEN_SHARE_FULL_RES_MIN_CSS_HEIGHT,
  SCREEN_SHARE_FULL_RES_REQUEST,
  boostScreenShareRequest,
  deriveReceivedStats,
  extractInboundVideoSample,
  formatReceivedStats,
  formatReceivedStatsLog,
  formatReceivedStatsTooltip,
  normalizeCodecName,
  screenShareRequestDimensions,
} from '../src/utils/screenShareQuality.js';

describe('screenShareRequestDimensions', () => {
  it('pide la resolución completa para un mosaico útil aunque sea menor que 400 px CSS', () => {
    // Ventana de escritorio 1280×800: el mosaico de la pantalla queda en ~640×360 CSS, que con
    // densidad 1 y capas [360, 1080] hacía que el SFU sirviera la capa q.
    expect(screenShareRequestDimensions(640, 360)).toEqual(SCREEN_SHARE_FULL_RES_REQUEST);
    expect(screenShareRequestDimensions(1920, 1080)).toEqual(SCREEN_SHARE_FULL_RES_REQUEST);
  });

  it('respeta lo que mida el elemento si supera la petición completa', () => {
    expect(screenShareRequestDimensions(2560, 1440, 2)).toEqual({ width: 5120, height: 2880 });
  });

  it('las miniaturas siguen adaptándose a su tamaño físico', () => {
    const h = SCREEN_SHARE_FULL_RES_MIN_CSS_HEIGHT - 1;
    expect(screenShareRequestDimensions(200, h)).toEqual({ width: 200, height: h });
    expect(screenShareRequestDimensions(200, 100, 1.5)).toEqual({ width: 300, height: 150 });
  });

  it('un elemento oculto no pide nada', () => {
    expect(screenShareRequestDimensions(0, 0)).toEqual({ width: 0, height: 0 });
    expect(screenShareRequestDimensions(800, 0)).toEqual({ width: 0, height: 0 });
  });
});

describe('boostScreenShareRequest', () => {
  it('registra un observador propio que nunca se declara visible y lo retira', () => {
    const observeElementInfo = vi.fn();
    const stopObservingElementInfo = vi.fn();
    const el = document.createElement('video');
    Object.defineProperty(el, 'clientWidth', { value: 640 });
    Object.defineProperty(el, 'clientHeight', { value: 360 });
    const stop = boostScreenShareRequest(
      { isAdaptiveStream: true, observeElementInfo, stopObservingElementInfo },
      el,
      () => 1,
    );
    expect(observeElementInfo).toHaveBeenCalledTimes(1);
    const info = observeElementInfo.mock.calls[0]![0];
    // No comparte `element` con el observador de attach(): no lo sustituye ni lo retira.
    expect(info.element).not.toBe(el);
    expect(info.visible).toBe(false);
    expect(info.width()).toBe(SCREEN_SHARE_FULL_RES_REQUEST.width);
    expect(info.height()).toBe(SCREEN_SHARE_FULL_RES_REQUEST.height);
    stop();
    expect(stopObservingElementInfo).toHaveBeenCalledWith(info);
  });

  it('sin adaptiveStream no hace nada', () => {
    const observeElementInfo = vi.fn();
    const stop = boostScreenShareRequest(
      { isAdaptiveStream: false, observeElementInfo, stopObservingElementInfo: vi.fn() },
      document.createElement('video'),
    );
    stop();
    expect(observeElementInfo).not.toHaveBeenCalled();
  });
});

describe('estadísticas recibidas', () => {
  it('calcula fps y kbps a partir de dos muestras', () => {
    const prev = { timestamp: 1000, framesDecoded: 100, bytesReceived: 1_000_000 };
    const next = {
      timestamp: 3000,
      framesDecoded: 220,
      bytesReceived: 3_000_000,
      frameWidth: 1920,
      frameHeight: 1080,
    };
    const s = deriveReceivedStats(prev, next);
    expect(s).toEqual({ width: 1920, height: 1080, fps: 60, kbps: 8000 });
    expect(formatReceivedStats(s!)).toBe('1920×1080 · 60 fps · 8,0 Mbps');
  });

  it('sin muestra previa o con tiempo no creciente no devuelve nada', () => {
    const sample = { timestamp: 1000, framesDecoded: 0, bytesReceived: 0 };
    expect(deriveReceivedStats(null, sample)).toBeNull();
    expect(deriveReceivedStats(sample, sample)).toBeNull();
  });

  it('formatea bitrate bajo en kbps y resolución desconocida', () => {
    expect(formatReceivedStats({ width: 0, height: 0, fps: 30, kbps: 480 })).toBe(
      '— · 30 fps · 480 kbps',
    );
  });

  it('extrae inbound-rtp y códec desde RTCStatsReport y deriva métricas extendidas (O4)', () => {
    const report1 = new Map<string, Record<string, unknown>>([
      ['c1', { id: 'c1', type: 'codec', mimeType: 'video/H264' }],
      [
        'v1',
        {
          id: 'v1',
          type: 'inbound-rtp',
          kind: 'video',
          timestamp: 10_000,
          frameWidth: 1920,
          frameHeight: 1080,
          framesDecoded: 300,
          bytesReceived: 2_000_000,
          framesDropped: 2,
          freezeCount: 1,
          totalFreezesDuration: 0.4,
          packetsLost: 5,
          nackCount: 3,
          pliCount: 1,
          jitterBufferDelay: 12.0,
          jitterBufferEmittedCount: 300,
          decoderImplementation: 'VaapiVideoDecoder',
          powerEfficientDecoder: true,
          codecId: 'c1',
        },
      ],
      ['a1', { id: 'a1', type: 'inbound-rtp', kind: 'audio', timestamp: 10_000, bytesReceived: 999 }],
    ]) as unknown as RTCStatsReport;

    const report2 = new Map<string, Record<string, unknown>>([
      ['c1', { id: 'c1', type: 'codec', mimeType: 'video/H264' }],
      [
        'v1',
        {
          id: 'v1',
          type: 'inbound-rtp',
          kind: 'video',
          timestamp: 20_000,
          frameWidth: 1920,
          frameHeight: 1080,
          framesDecoded: 900,
          bytesReceived: 12_000_000,
          framesDropped: 7,
          freezeCount: 3,
          totalFreezesDuration: 1.6,
          packetsLost: 14,
          nackCount: 11,
          pliCount: 2,
          jitterBufferDelay: 39.0, // +27 s across +600 emitted frames = 45 ms avg
          jitterBufferEmittedCount: 900,
          decoderImplementation: 'VaapiVideoDecoder',
          powerEfficientDecoder: true,
          codecId: 'c1',
        },
      ],
    ]) as unknown as RTCStatsReport;

    const s1 = extractInboundVideoSample(report1);
    const s2 = extractInboundVideoSample(report2);
    expect(s1).not.toBeNull();
    expect(s2).not.toBeNull();

    const derived = deriveReceivedStats(s1, s2!);
    expect(derived).toEqual({
      width: 1920,
      height: 1080,
      fps: 60,
      kbps: 8000,
      framesDropped: 5,
      totalFramesDropped: 7,
      freezeCount: 2,
      totalFreezes: 3,
      freezeMs: 1200,
      totalFreezeMs: 1600,
      packetsLost: 9,
      nackCount: 8,
      pliCount: 1,
      jitterBufferMs: 45,
      codec: 'H264',
      decoderImplementation: 'VaapiVideoDecoder',
      powerEfficientDecoder: true,
    });

    expect(formatReceivedStats(derived!)).toBe('1920×1080 · 60 fps · 8,0 Mbps · H264/VAAPI (HW) · 3 cong.');

    const tooltip = formatReceivedStatsTooltip(derived!);
    expect(tooltip).toContain('Decodificador: H264 · VaapiVideoDecoder (hardware)');
    expect(tooltip).toContain('Búfer de jitter: 45 ms');
    expect(tooltip).toContain('Fotogramas descartados: 5 (7 total)');
    expect(tooltip).toContain('Congelones: 3 (1,6 s)');
    expect(tooltip).toContain('Red: 9 perdidos · NACK 8 · PLI 1');

    const logLine = formatReceivedStatsLog(
      'Alex',
      derived!,
      { width: 3840, height: 2160 },
      { width: 1280, height: 720 },
    );
    expect(logLine).toBe(
      '[pantalla-stats] Alex: 1920x1080 60fps 8000kbps | drop=5(7) freeze=2(1200ms) total_freeze=3(1600ms) jb=45ms lost=9 nack=8 pli=1 | codec=H264 dec=VaapiVideoDecoder hw=true | tile=1280x720 req=3840x2160',
    );
  });

  it('muestra decodificador por software y omite congelones si son 0', () => {
    expect(normalizeCodecName('video/vp8')).toBe('VP8');
    expect(
      formatReceivedStats({
        width: 1280,
        height: 720,
        fps: 30,
        kbps: 2500,
        codec: 'H264',
        decoderImplementation: 'FFmpeg',
        powerEfficientDecoder: false,
        totalFreezes: 0,
      }),
    ).toBe('1280×720 · 30 fps · 2,5 Mbps · H264/FFmpeg (SW)');
  });
});
