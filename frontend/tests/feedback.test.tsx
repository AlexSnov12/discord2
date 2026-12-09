import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FEEDBACK_PREFS,
  FEEDBACK_CUES,
  feedback,
  feedbackBlockedReason,
  getFeedbackPrefs,
  loadFeedbackPrefs,
  resetFeedbackForTests,
  setFeedbackPrefs,
  type FeedbackCue,
} from '../src/utils/feedback.js';
import { playVoiceCue } from '../src/utils/soundEffects.js';
import { SoundSettingsPanel } from '../src/components/SoundSettingsPanel.js';
import { ProfileSettingsModal } from '../src/components/ProfileSettingsModal.js';
import { DEFAULT_AUDIO_SETTINGS } from '../src/utils/audioSettings.js';

let played: FeedbackCue[] = [];

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
}

beforeEach(() => {
  localStorage.clear();
  played = [];
  resetFeedbackForTests((cue) => played.push(cue));
  setVisibility('visible');
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-08T12:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('feedback()', () => {
  it('reproduce cada sonido de la paleta con los ajustes por defecto (salvo el clic, apagado)', () => {
    for (const cue of FEEDBACK_CUES) {
      vi.advanceTimersByTime(5000);
      feedback(cue);
    }
    expect(played).toEqual(FEEDBACK_CUES.filter((c) => c !== 'click'));
  });

  it('respeta el interruptor de cada categoría', () => {
    setFeedbackPrefs({ ...DEFAULT_FEEDBACK_PREFS, categories: { ...DEFAULT_FEEDBACK_PREFS.categories, playlist: false } });
    expect(feedback('next')).toBe(false);
    expect(feedbackBlockedReason('queueAdd')).toBe('category');
    expect(feedback('mute')).toBe(true);
    expect(played).toEqual(['mute']);
  });

  it('no suena con el volumen a 0, ni siquiera al probar', () => {
    setFeedbackPrefs({ ...DEFAULT_FEEDBACK_PREFS, volume: 0 });
    expect(feedback('join')).toBe(false);
    expect(feedback('join', { force: true })).toBe(false);
    expect(played).toEqual([]);
  });

  it('«No molestar» calla todo salvo la llamada entrante y los errores', () => {
    setFeedbackPrefs({ ...DEFAULT_FEEDBACK_PREFS, doNotDisturb: true });
    expect(feedback('message')).toBe(false);
    expect(feedback('join')).toBe(false);
    expect(feedback('ring')).toBe(true);
    expect(feedback('error')).toBe(true);
    expect(played).toEqual(['ring', 'error']);
  });

  it('con la pestaña oculta solo suenan los avisos de red (voz, mensajes, conexión)', () => {
    setVisibility('hidden');
    expect(feedback('copy')).toBe(false);
    expect(feedback('next')).toBe(false);
    expect(feedback('peerJoin')).toBe(true);
    expect(feedback('message')).toBe(true);
    expect(feedback('disconnect')).toBe(true);
    expect(played).toEqual(['peerJoin', 'message', 'disconnect']);
  });

  it('una ráfaga del mismo sonido se colapsa en uno (enfriamiento por sonido)', () => {
    for (let i = 0; i < 5; i++) feedback('peerJoin');
    expect(played).toEqual(['peerJoin']);
    vi.advanceTimersByTime(1000);
    feedback('peerJoin');
    expect(played).toEqual(['peerJoin', 'peerJoin']);
  });

  it('limita los sonidos secundarios por segundo, pero nunca los de prioridad alta', () => {
    const secondary: FeedbackCue[] = ['queueAdd', 'next', 'copy', 'react', 'boardExport', 'uploadDone'];
    for (const cue of secondary) feedback(cue);
    expect(played).toHaveLength(4);
    expect(feedbackBlockedReason('message')).toBe('budget');
    expect(feedback('mute')).toBe(true);
    vi.advanceTimersByTime(1100);
    expect(feedback('message')).toBe(true);
  });

  it('el clic de botones solo suena si se activa', () => {
    expect(feedback('click')).toBe(false);
    setFeedbackPrefs({ ...getFeedbackPrefs(), buttonClicks: true });
    expect(feedback('click')).toBe(true);
  });

  it('vibra en móvil con los errores', () => {
    const vibrate = vi.fn(() => true);
    Object.defineProperty(navigator, 'vibrate', { configurable: true, value: vibrate });
    feedback('error');
    feedback('copy');
    expect(vibrate).toHaveBeenCalledTimes(1);
    expect(vibrate).toHaveBeenCalledWith([40]);
    Reflect.deleteProperty(navigator, 'vibrate');
  });

  it('los avisos de voz antiguos pasan por el módulo central', () => {
    playVoiceCue('deafen');
    setFeedbackPrefs({ ...DEFAULT_FEEDBACK_PREFS, categories: { ...DEFAULT_FEEDBACK_PREFS.categories, voice: false } });
    vi.advanceTimersByTime(1000);
    playVoiceCue('join');
    expect(played).toEqual(['deafen']);
  });

  it('no falla sin Web Audio (sintetizador real en jsdom)', () => {
    resetFeedbackForTests();
    expect(() => feedback('join')).not.toThrow();
  });
});

describe('preferencias de sonido', () => {
  it('se guardan y se recuperan, y descartan valores inválidos', () => {
    setFeedbackPrefs({ ...DEFAULT_FEEDBACK_PREFS, volume: 0.4, doNotDisturb: true });
    expect(loadFeedbackPrefs()).toMatchObject({ volume: 0.4, doNotDisturb: true });

    localStorage.setItem(
      'discord2.feedbackSounds',
      JSON.stringify({ volume: 7, categories: { voice: 'sí', messages: false }, buttonClicks: 1 }),
    );
    expect(loadFeedbackPrefs()).toEqual({
      ...DEFAULT_FEEDBACK_PREFS,
      volume: 1,
      categories: { ...DEFAULT_FEEDBACK_PREFS.categories, messages: false },
    });

    localStorage.setItem('discord2.feedbackSounds', '{roto');
    expect(loadFeedbackPrefs()).toEqual(DEFAULT_FEEDBACK_PREFS);
  });
});

describe('pestaña Sonidos', () => {
  it('cambia volumen, categorías y No molestar al momento', () => {
    render(<SoundSettingsPanel />);
    fireEvent.change(screen.getByLabelText('Volumen de efectos'), { target: { value: '0.35' } });
    expect(getFeedbackPrefs().volume).toBeCloseTo(0.35);
    expect(screen.getByText('35%')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('switch', { name: /Playlist/ }));
    expect(getFeedbackPrefs().categories.playlist).toBe(false);

    fireEvent.click(screen.getByRole('switch', { name: /No molestar/ }));
    expect(getFeedbackPrefs().doNotDisturb).toBe(true);
  });

  it('el botón Probar suena aunque la categoría esté apagada', () => {
    setFeedbackPrefs({ ...DEFAULT_FEEDBACK_PREFS, categories: { ...DEFAULT_FEEDBACK_PREFS.categories, playlist: false } });
    render(<SoundSettingsPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Probar sonido: Playlist' }));
    expect(played).toEqual(['next']);
  });

  it('es su propia pestaña dentro de Configuración', () => {
    render(
      <ProfileSettingsModal
        user={{ id: 1, username: 'alex', role: 'member' }}
        audioSettings={DEFAULT_AUDIO_SETTINGS}
        onSaveAudioSettings={vi.fn()}
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    act(() => {
      fireEvent.click(screen.getByRole('tab', { name: /Sonidos/ }));
    });
    expect(screen.getByRole('tab', { name: /Sonidos/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByLabelText('Volumen de efectos')).toBeInTheDocument();
  });
});
