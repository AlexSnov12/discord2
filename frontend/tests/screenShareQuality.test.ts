import { describe, expect, it, vi } from 'vitest';
import {
  SCREEN_SHARE_FULL_RES_MIN_CSS_HEIGHT,
  SCREEN_SHARE_FULL_RES_REQUEST,
  boostScreenShareRequest,
  deriveReceivedStats,
  formatReceivedStats,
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
});
