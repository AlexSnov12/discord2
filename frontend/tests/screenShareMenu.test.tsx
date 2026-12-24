import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { useState } from 'react';
import {
  ScreenShareMenu,
  SCREEN_SHARE_QUALITY_OPTIONS,
  SCREEN_SHARE_SETTINGS_KEY,
  loadScreenShareSettings,
  saveScreenShareSettings,
  summarizeScreenShareSettings,
  type ScreenShareSettings,
} from '../src/components/ScreenShareMenu.js';

function Harness({ onStart, onStop, sharing = false }: { onStart: () => void; onStop: () => void; sharing?: boolean }) {
  const [settings, setSettings] = useState<ScreenShareSettings>(loadScreenShareSettings);
  return (
    <div>
      <ScreenShareMenu
        sharing={sharing}
        settings={settings}
        onChange={(n) => {
          setSettings(n);
          saveScreenShareSettings(n);
        }}
        onStart={onStart}
        onStop={onStop}
      />
      <button type="button">fuera</button>
    </div>
  );
}

describe('ScreenShareMenu', () => {
  beforeEach(() => window.localStorage.clear());

  it('opens on click with aria-expanded, focuses inside, and closes with Escape / outside click', () => {
    render(<Harness onStart={vi.fn()} onStop={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: /compartir pantalla/i });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('dialog', { name: /opciones para compartir pantalla/i })).toBeInTheDocument();
    expect(screen.getByLabelText('Calidad de transmisión de pantalla')).toHaveFocus();

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    fireEvent.click(trigger);
    fireEvent.mouseDown(screen.getByText('fuera'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('only starts the share when confirming, and persists the chosen options', () => {
    const onStart = vi.fn();
    const { unmount } = render(<Harness onStart={onStart} onStop={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /compartir pantalla/i }));
    fireEvent.change(screen.getByLabelText('Calidad de transmisión de pantalla'), {
      target: { value: '1080p60' },
    });
    fireEvent.click(screen.getByLabelText(/Modo juego/));
    fireEvent.click(screen.getByLabelText(/Compartir audio del sistema/));
    expect(onStart).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /^compartir$/i }));
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(JSON.parse(window.localStorage.getItem(SCREEN_SHARE_SETTINGS_KEY)!)).toEqual({
      quality: '1080p60',
      gameMode: true,
      systemAudio: false,
    });

    // Remembered on the next mount and shown as a summary in the button.
    unmount();
    render(<Harness onStart={vi.fn()} onStop={vi.fn()} />);
    expect(screen.getByRole('button', { name: /compartir pantalla/i })).toHaveTextContent(
      '1080p60 · juego · sin audio',
    );
  });

  it('shows "Dejar de compartir" while sharing and stops directly', () => {
    const onStop = vi.fn();
    render(<Harness onStart={vi.fn()} onStop={onStop} sharing />);
    fireEvent.click(screen.getByRole('button', { name: /dejar de compartir/i }));
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('falls back to defaults for corrupt stored settings', () => {
    window.localStorage.setItem(SCREEN_SHARE_SETTINGS_KEY, '{"quality":"8k","gameMode":"si"}');
    expect(summarizeScreenShareSettings(loadScreenShareSettings())).toBe('720p30');
    window.localStorage.setItem(SCREEN_SHARE_SETTINGS_KEY, 'no-json');
    expect(loadScreenShareSettings().quality).toBe('720p30');
  });
});

describe('etiquetas de calidad', () => {
  it('muestran el bitrate real de cada perfil (juegos con más margen)', () => {
    const labels = Object.fromEntries(SCREEN_SHARE_QUALITY_OPTIONS.map((o) => [o.value, o.label]));
    expect(labels['720p30']).toBe('720p 30fps (2,5 Mbps)');
    expect(labels['720p60']).toBe('720p 60fps (6 Mbps) · juegos');
    expect(labels['1080p30']).toBe('1080p 30fps (5 Mbps)');
    expect(labels['1080p60']).toBe('1080p 60fps (8 Mbps)');
    expect(labels['1080p60hq']).toBe('1080p 60fps (12 Mbps) · alta, 1 espectador');
  });

  it('«Elegir otra pantalla» only when the shell offers it (Linux portal remembers the screen)', () => {
    const settings = loadScreenShareSettings();
    const onChooseOther = vi.fn();
    const onStart = vi.fn();
    const { rerender } = render(
      <ScreenShareMenu sharing={false} settings={settings} onChange={vi.fn()} onStart={onStart} onStop={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: /compartir pantalla/i }));
    expect(screen.queryByRole('button', { name: 'Elegir otra pantalla' })).not.toBeInTheDocument();
    rerender(
      <ScreenShareMenu
        sharing={false}
        settings={settings}
        onChange={vi.fn()}
        onStart={onStart}
        onStop={vi.fn()}
        onChooseOther={onChooseOther}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Elegir otra pantalla' }));
    expect(onChooseOther).toHaveBeenCalledTimes(1);
    expect(onStart).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
