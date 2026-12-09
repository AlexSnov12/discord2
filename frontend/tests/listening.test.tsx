import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LISTENING_PREFS,
  LISTENING_PREFS_KEY,
  getListeningPrefs,
  loadListeningPrefs,
  resetListeningPrefsCache,
  setParticipantVolumePref,
  setStreamVolumePref,
  DEFAULT_STREAM_VOLUME,
  updateListeningPrefs,
} from '../src/utils/listeningPrefs.js';
import { DUCK_GAIN, DUCK_RELEASE_MS, setRemoteSpeaking, useDuckFactor } from '../src/utils/playlistDucking.js';
import { gainToSlider, sliderToGain, VOICE_MAX_GAIN } from '../src/utils/volumeCurve.js';
import { loadFeedbackPrefs } from '../src/utils/feedback.js';
import { loadStickerSoundPrefs } from '../src/utils/stickerSound.js';
import { ListeningSettingsPanel } from '../src/components/ListeningSettingsPanel.js';
import { VolumeSlider } from '../src/components/ui/VolumeSlider.js';
import { softClipCurve, voicePlayback } from '../src/utils/voicePlayback.js';

beforeEach(() => {
  localStorage.clear();
  resetListeningPrefsCache();
});

describe('preferencias de escucha', () => {
  it('guardan volúmenes por persona, general y de playlist, y sobreviven a recargar', () => {
    setParticipantVolumePref('user-2', 1.6);
    setParticipantVolumePref('user-3', 0.4);
    updateListeningPrefs({ voiceMaster: 1.3, playlistVolume: 0.5, levelVoices: true, duckMedia: true });

    resetListeningPrefsCache();
    expect(getListeningPrefs()).toEqual({
      ...DEFAULT_LISTENING_PREFS,
      voiceMaster: 1.3,
      playlistVolume: 0.5,
      levelVoices: true,
      duckMedia: true,
      participants: { 'user-2': 1.6, 'user-3': 0.4 },
    });
    expect(JSON.parse(localStorage.getItem(LISTENING_PREFS_KEY)!)).toMatchObject({ v: 1 });

    // Back to 100 % forgets the entry (the default).
    setParticipantVolumePref('user-2', 1);
    expect(getListeningPrefs().participants).toEqual({ 'user-3': 0.4 });

    // Stream audio has its own volume and default, apart from the voice.
    expect(DEFAULT_STREAM_VOLUME).toBeLessThan(1);
    setStreamVolumePref('user-3', 1.2);
    expect(getListeningPrefs().streams).toEqual({ 'user-3': 1.2 });
    expect(getListeningPrefs().participants['user-3']).toBe(0.4);
    setStreamVolumePref('user-3', DEFAULT_STREAM_VOLUME);
    expect(getListeningPrefs().streams).toEqual({});
  });

  it('descartan valores inválidos o fuera de rango', () => {
    localStorage.setItem(
      LISTENING_PREFS_KEY,
      JSON.stringify({ voiceMaster: 9, playlistVolume: 'alto', levelVoices: 1, participants: { a: 5, b: 'x', c: -1 } }),
    );
    expect(loadListeningPrefs()).toEqual({
      ...DEFAULT_LISTENING_PREFS,
      voiceMaster: 2,
      participants: { a: 2, c: 0 },
    });
    localStorage.setItem(LISTENING_PREFS_KEY, '{roto');
    expect(loadListeningPrefs()).toEqual(DEFAULT_LISTENING_PREFS);
  });
});

describe('migración de volúmenes guardados a la curva perceptual', () => {
  it('efectos: un volumen lineal antiguo pasa a la posición que suena igual, y no se vuelve a migrar', () => {
    localStorage.setItem('discord2.feedbackSounds', JSON.stringify({ volume: 0.5 }));
    const migrated = loadFeedbackPrefs();
    expect(migrated.volume).toBeCloseTo(gainToSlider(0.5), 6);
    expect(sliderToGain(migrated.volume)).toBeCloseTo(0.5, 6);

    localStorage.setItem('discord2.feedbackSounds', JSON.stringify({ volume: 0.5, volumeScale: 'perceptual' }));
    expect(loadFeedbackPrefs().volume).toBe(0.5);
  });

  it('stickers: igual, y sin nada guardado queda al 100 %', () => {
    expect(loadStickerSoundPrefs()).toEqual({ muted: false, volume: 1 });
    localStorage.setItem('discord2.stickerSound', JSON.stringify({ muted: false, volume: 0.25 }));
    expect(sliderToGain(loadStickerSoundPrefs().volume)).toBeCloseTo(0.25, 6);
    localStorage.setItem('discord2.stickerSound', JSON.stringify({ volume: 0.25, volumeScale: 'perceptual' }));
    expect(loadStickerSoundPrefs().volume).toBe(0.25);
  });
});

describe('ducking de la playlist', () => {
  afterEach(() => {
    act(() => setRemoteSpeaking(false));
    vi.useRealTimers();
  });

  it('baja mientras otra persona habla y vuelve tras una pausa; desactivado no hace nada', () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ on }) => useDuckFactor(on), { initialProps: { on: true } });
    expect(result.current).toBe(1);
    act(() => setRemoteSpeaking(true));
    expect(result.current).toBeCloseTo(DUCK_GAIN);
    act(() => setRemoteSpeaking(false));
    act(() => vi.advanceTimersByTime(DUCK_RELEASE_MS - 100));
    expect(result.current).toBeCloseTo(DUCK_GAIN);
    act(() => vi.advanceTimersByTime(200));
    expect(result.current).toBe(1);

    act(() => setRemoteSpeaking(true));
    rerender({ on: false });
    expect(result.current).toBe(1);
  });
});

describe('VolumeSlider y Ajustes › Escucha', () => {
  it('marca la zona por encima del 100 % en los volúmenes de voz', () => {
    const onChange = vi.fn();
    const { rerender } = render(<VolumeSlider label="Volumen de Ana" value={1} max={2} onChange={onChange} showValue />);
    const slider = screen.getByRole('slider', { name: 'Volumen de Ana' });
    expect(slider).toHaveClass('volume-slider', 'has-boost');
    expect(slider).not.toHaveClass('is-boosted');
    expect(slider.style.getPropertyValue('--boost-start')).toBe('50%');
    fireEvent.change(slider, { target: { value: '1.75' } });
    expect(onChange).toHaveBeenCalledWith(1.75);

    rerender(<VolumeSlider label="Volumen de Ana" value={1.75} max={2} onChange={onChange} showValue />);
    expect(slider).toHaveClass('is-boosted');
    expect(slider).toHaveAttribute('aria-valuetext', '175% (amplificado)');
    expect(screen.getByText('175%')).toHaveClass('is-boosted');
  });

  it('el panel separa voces, transmisiones y micro, más igualar voces y ducking', () => {
    render(<ListeningSettingsPanel />);
    const voices = screen.getByRole('slider', { name: 'Voces' });
    expect(voices).toHaveAttribute('max', '2');
    fireEvent.change(voices, { target: { value: '1.5' } });
    expect(getListeningPrefs().voiceMaster).toBe(1.5);

    const streams = screen.getByRole('slider', { name: 'Transmisiones' });
    expect(streams).toHaveAttribute('max', '2');
    fireEvent.change(streams, { target: { value: '0.6' } });
    expect(getListeningPrefs().streamMaster).toBe(0.6);

    const mic = screen.getByRole('slider', { name: /Tu micrófono/ });
    fireEvent.change(mic, { target: { value: '1.4' } });
    expect(getListeningPrefs().micGain).toBe(1.4);

    expect(screen.getByRole('slider', { name: 'Playlist' })).toBeInTheDocument();
    expect(screen.getByRole('slider', { name: 'Efectos de la app' })).toBeInTheDocument();
    expect(screen.getByRole('slider', { name: 'Stickers y reacciones' })).toBeInTheDocument();
    expect(screen.getByText(/El medidor se activa cuando estás en una llamada/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('switch', { name: /Igualar volumen de voces/ }));
    expect(getListeningPrefs().levelVoices).toBe(true);
    fireEvent.click(screen.getByRole('switch', { name: /Bajar la música/ }));
    expect(getListeningPrefs().duckMedia).toBe(true);
  });
});

describe('reproducción Web Audio de voces', () => {
  it('el recortador suave no toca la señal normal y nunca pasa del techo', () => {
    const curve = softClipCurve(2001);
    const at = (x: number) => curve[Math.round(((x + 1) / 2) * 2000)]!;
    expect(at(0.5)).toBeCloseTo(0.5, 3);
    expect(at(-0.7)).toBeCloseTo(-0.7, 3);
    expect(Math.max(...curve)).toBeLessThan(1);
    expect(Math.min(...curve)).toBeGreaterThan(-1);
  });

  it('pasa cada pista por su GainNode (ganancia > 1) hacia un bus con limitador', () => {
    const created: Record<string, Array<Record<string, unknown>>> = { gain: [], comp: [], shaper: [] };
    const param = (value: number) => ({ value, setTargetAtTime: vi.fn(function (this: { value: number }, v: number) { this.value = v; }) });
    const node = (extra: Record<string, unknown>) => ({ connect: vi.fn(), disconnect: vi.fn(), ...extra });
    class FakeContext {
      state = 'running';
      currentTime = 0;
      destination = {};
      setSinkId = vi.fn().mockResolvedValue(undefined);
      resume = vi.fn().mockResolvedValue(undefined);
      createGain() {
        const n = node({ gain: param(1) });
        created.gain!.push(n);
        return n;
      }
      createDynamicsCompressor() {
        const n = node({ threshold: param(0), knee: param(0), ratio: param(1), attack: param(0), release: param(0) });
        created.comp!.push(n);
        return n;
      }
      createWaveShaper() {
        const n = node({ curve: null, oversample: 'none' });
        created.shaper!.push(n);
        return n;
      }
      createMediaStreamSource() {
        return node({});
      }
    }
    vi.stubGlobal('AudioContext', FakeContext);
    vi.stubGlobal('MediaStream', class { constructor(public tracks: unknown[]) {} });
    try {
      const channel = voicePlayback.attach({} as MediaStreamTrack, { gain: sliderToGain(2), leveling: false });
      expect(channel).not.toBeNull();
      // master bus + this voice
      expect(created.gain).toHaveLength(2);
      expect((created.gain![1]!.gain as { value: number }).value).toBeCloseTo(VOICE_MAX_GAIN);
      // limiter on the bus, soft clipper after it
      expect(created.comp).toHaveLength(1);
      expect((created.comp![0]!.ratio as { value: number }).value).toBeGreaterThanOrEqual(10);
      expect(created.shaper).toHaveLength(1);

      voicePlayback.setMasterGain(1.5);
      expect((created.gain![0]!.gain as { value: number }).value).toBe(1.5);

      channel!.setLeveling(true);
      expect(created.comp).toHaveLength(2);
      channel!.setGain(0.5);
      expect((created.gain![1]!.gain as { value: number }).value).toBe(0.5);
      channel!.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
