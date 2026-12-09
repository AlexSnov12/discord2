import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { useState } from 'react';
import {
  exceedsSuggestion,
  readNativeScreenSize,
  suggestScreenShare,
} from '../src/utils/screenShareSuggestion.js';
import {
  ScreenShareMenu,
  SCREEN_SHARE_SETTINGS_KEY,
  hasSavedScreenShareSettings,
  loadScreenShareSettings,
  saveScreenShareSettings,
  type ScreenShareSettings,
} from '../src/components/ScreenShareMenu.js';
import { useScreenShareSuggestion } from '../src/utils/useScreenShareSuggestion.js';
import { getDesktopDeviceInfo } from '../src/utils/nativeBridge.js';

const DECK_PANEL = { width: 1280, height: 800 };
const FULL_HD = { width: 1920, height: 1080 };

describe('suggestScreenShare', () => {
  it('proposes 720p30 on a Steam Deck and explains the panel and the shared GPU', () => {
    const s = suggestScreenShare({ steamDeck: 'lcd', screen: DECK_PANEL })!;
    expect(s.reason).toBe('steam-deck');
    expect(s.quality).toBe('720p30');
    expect(s.maxHeight).toBe(720);
    expect(s.message).toMatch(/1280×800/);
    expect(s.message).toMatch(/GPU compartida con el juego/);
    expect(suggestScreenShare({ steamDeck: 'oled', screen: null })!.message).toMatch(/1280×800/);
  });

  it('on a docked Deck (1080p+ monitor) keeps the proposal but drops the panel argument', () => {
    const s = suggestScreenShare({ steamDeck: 'oled', screen: FULL_HD })!;
    expect(s.quality).toBe('720p30');
    expect(s.message).not.toMatch(/1280×800/);
    expect(s.message).toMatch(/GPU compartida/);
  });

  it('caps screens under 1080p at their native size (720p profile) and leaves 1080p+ alone', () => {
    const s = suggestScreenShare({ steamDeck: null, screen: { width: 1600, height: 900 } })!;
    expect(s.reason).toBe('small-screen');
    expect(s.maxHeight).toBe(720);
    expect(s.message).toMatch(/1600×900/);
    expect(suggestScreenShare({ steamDeck: null, screen: FULL_HD })).toBeNull();
    expect(suggestScreenShare({ steamDeck: null, screen: { width: 2560, height: 1440 } })).toBeNull();
    expect(suggestScreenShare({ steamDeck: null, screen: null })).toBeNull();
  });

  it('only flags qualities above the proposal', () => {
    const s = suggestScreenShare({ steamDeck: 'lcd', screen: DECK_PANEL });
    expect(exceedsSuggestion('720p30', s)).toBe(false);
    expect(exceedsSuggestion('720p60', s)).toBe(false);
    expect(exceedsSuggestion('1080p30', s)).toBe(true);
    expect(exceedsSuggestion('1080p60hq', s)).toBe(true);
    expect(exceedsSuggestion('1080p60', null)).toBe(false);
  });

  it('reads the native screen size in device pixels, landscape first', () => {
    expect(readNativeScreenSize({ screen: { width: 1280, height: 800 }, devicePixelRatio: 1 })).toEqual(DECK_PANEL);
    expect(readNativeScreenSize({ screen: { width: 1280, height: 720 }, devicePixelRatio: 1.5 })).toEqual(FULL_HD);
    expect(readNativeScreenSize({ screen: { width: 800, height: 1280 } })).toEqual(DECK_PANEL);
    expect(readNativeScreenSize({ screen: { width: 0, height: 0 } })).toBeNull();
    expect(readNativeScreenSize(undefined)).toBeNull();
  });
});

function Menu({ initial, suggestion }: { initial: ScreenShareSettings; suggestion: ReturnType<typeof suggestScreenShare> }) {
  const [settings, setSettings] = useState(initial);
  return (
    <ScreenShareMenu
      sharing={false}
      settings={settings}
      suggestion={suggestion}
      onChange={(n) => {
        setSettings(n);
        saveScreenShareSettings(n);
      }}
      onStart={vi.fn()}
      onStop={vi.fn()}
    />
  );
}

describe('ScreenShareMenu with a hardware suggestion', () => {
  beforeEach(() => window.localStorage.clear());

  it('shows the Steam Deck notice and lets the user go back to 720p from a saved 1080p60', () => {
    const deck = suggestScreenShare({ steamDeck: 'lcd', screen: DECK_PANEL });
    render(<Menu initial={{ quality: '1080p60', gameMode: true, systemAudio: true }} suggestion={deck} />);
    fireEvent.click(screen.getByRole('button', { name: /compartir pantalla/i }));
    expect(screen.getByText(/Steam Deck: pantalla de 1280×800/)).toBeInTheDocument();
    // The saved choice stays until the user acts.
    expect(screen.getByLabelText('Calidad de transmisión de pantalla')).toHaveValue('1080p60');
    fireEvent.click(screen.getByRole('button', { name: 'Usar 720p 30fps' }));
    expect(screen.getByLabelText('Calidad de transmisión de pantalla')).toHaveValue('720p30');
    expect(screen.queryByRole('button', { name: /^Usar/ })).not.toBeInTheDocument();
    expect(JSON.parse(window.localStorage.getItem(SCREEN_SHARE_SETTINGS_KEY)!).quality).toBe('720p30');
    // 60 fps is still one choice away, and the notice stays as information.
    fireEvent.change(screen.getByLabelText('Calidad de transmisión de pantalla'), { target: { value: '720p60' } });
    expect(screen.getByText(/Steam Deck/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Usar/ })).not.toBeInTheDocument();
  });

  it('shows no notice without a suggestion', () => {
    render(<Menu initial={{ quality: '1080p60', gameMode: false, systemAudio: true }} suggestion={null} />);
    fireEvent.click(screen.getByRole('button', { name: /compartir pantalla/i }));
    expect(screen.queryByText(/Steam Deck/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Usar/ })).not.toBeInTheDocument();
  });
});

function HookProbe() {
  const [settings, setSettings] = useState<ScreenShareSettings>(loadScreenShareSettings);
  const suggestion = useScreenShareSuggestion(settings.quality, hasSavedScreenShareSettings, (quality) =>
    setSettings((s) => ({ ...s, quality })),
  );
  return (
    <p>
      {settings.quality} {suggestion?.reason ?? 'none'}
    </p>
  );
}

describe('useScreenShareSuggestion', () => {
  const desktop = (steamDeck: 'lcd' | 'oled' | null) => ({
    isDesktop: true,
    getDeviceInfo: vi.fn().mockResolvedValue({ platform: 'linux', vendor: 'Valve', product: 'Jupiter', steamDeck }),
  });

  beforeEach(() => window.localStorage.clear());
  afterEach(() => {
    delete (window as unknown as { discord2Desktop?: unknown }).discord2Desktop;
  });

  it('detects the Deck through the desktop shell', async () => {
    (window as unknown as { discord2Desktop: unknown }).discord2Desktop = desktop('lcd');
    render(<HookProbe />);
    await waitFor(() => expect(screen.getByText(/steam-deck/)).toBeInTheDocument());
    expect(screen.getByText(/720p30/)).toBeInTheDocument();
  });

  it('never overrides a saved choice', async () => {
    saveScreenShareSettings({ quality: '1080p60', gameMode: false, systemAudio: true });
    (window as unknown as { discord2Desktop: unknown }).discord2Desktop = desktop('oled');
    render(<HookProbe />);
    await waitFor(() => expect(screen.getByText(/steam-deck/)).toBeInTheDocument());
    expect(screen.getByText(/1080p60/)).toBeInTheDocument();
  });

  it('getDesktopDeviceInfo tolerates browsers, old shells and junk', async () => {
    expect(await getDesktopDeviceInfo()).toBeNull();
    (window as unknown as { discord2Desktop: unknown }).discord2Desktop = { isDesktop: true };
    expect(await getDesktopDeviceInfo()).toBeNull();
    (window as unknown as { discord2Desktop: unknown }).discord2Desktop = {
      isDesktop: true,
      getDeviceInfo: vi.fn().mockResolvedValue({ steamDeck: 'switch', vendor: 1 }),
    };
    expect(await getDesktopDeviceInfo()).toEqual({ platform: '', vendor: '', product: '', steamDeck: null });
    (window as unknown as { discord2Desktop: unknown }).discord2Desktop = {
      isDesktop: true,
      getDeviceInfo: vi.fn().mockRejectedValue(new Error('denied')),
    };
    expect(await getDesktopDeviceInfo()).toBeNull();
  });
});
