import { act, fireEvent, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { deferPanel } from '../src/components/ui/deferPanel.js';

describe('carga diferida de módulos', () => {
  it('carga los paneles al pedirlos y conserva la llamada y la playlist durante la navegación', async () => {
    const leaveVoice = vi.fn();
    const stopMusic = vi.fn();
    function Voice({ compact }: { compact: boolean }) {
      useEffect(() => leaveVoice, []);
      return <div>{compact ? 'Llamada compacta' : 'Llamada visible'}</div>;
    }
    function Music({ background }: { background: boolean }) {
      useEffect(() => stopMusic, []);
      return <div>{background ? 'Música en segundo plano' : 'Playlist visible'}</div>;
    }
    const loadVoice = vi.fn(async () => ({ default: Voice }));
    const loadMusic = vi.fn(async () => ({ default: Music }));
    let resolveCinema!: (module: { default: () => JSX.Element }) => void;
    const loadCinema = vi.fn(() => new Promise<{ default: () => JSX.Element }>((resolve) => { resolveCinema = resolve; }));
    const VoicePanel = deferPanel(loadVoice, 'la sala');
    const MusicPanel = deferPanel(loadMusic, 'la playlist');
    const CinemaPanel = deferPanel(loadCinema, 'el cine');

    function Workspace({ view, joined }: { view: string; joined: boolean }) {
      return <>
        {view === 'cinema' && <CinemaPanel />}
        {joined && <MusicPanel background={view !== 'music'} />}
        {joined && <VoicePanel compact={view !== 'voice'} />}
      </>;
    }
    const { rerender } = render(<Workspace view="chat" joined={false} />);
    expect(loadVoice).not.toHaveBeenCalled();
    expect(loadMusic).not.toHaveBeenCalled();
    expect(loadCinema).not.toHaveBeenCalled();
    rerender(<Workspace view="voice" joined />);
    expect(await screen.findByText('Llamada visible')).toBeInTheDocument();
    expect(await screen.findByText('Música en segundo plano')).toBeInTheDocument();
    rerender(<Workspace view="cinema" joined />);
    expect(screen.getByText(/Cargando el cine/)).toBeInTheDocument();
    expect(screen.getByText('Llamada compacta')).toBeInTheDocument();
    expect(screen.getByText('Música en segundo plano')).toBeInTheDocument();
    await act(async () => resolveCinema({ default: () => <div>Cine visible</div> }));
    expect(screen.getByText('Cine visible')).toBeInTheDocument();
    rerender(<Workspace view="music" joined />);
    expect(screen.getByText('Playlist visible')).toBeInTheDocument();
    expect(leaveVoice).not.toHaveBeenCalled();
    expect(stopMusic).not.toHaveBeenCalled();
    expect(loadVoice).toHaveBeenCalledTimes(1);
    expect(loadMusic).toHaveBeenCalledTimes(1);
  });

  it('un módulo fallido se puede reintentar sin desmontar el resto de la aplicación', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const load = vi.fn<() => Promise<{ default: () => JSX.Element }>>()
        .mockRejectedValueOnce(new Error('chunk unavailable'))
        .mockResolvedValueOnce({ default: () => <div>Panel recuperado</div> });
      const Panel = deferPanel(load, 'los ajustes');
      render(<><div>Llamada activa</div><Panel /></>);
      await screen.findByText('No se pudo cargar los ajustes');
      expect(screen.getByText('Llamada activa')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
      expect(await screen.findByText('Panel recuperado')).toBeInTheDocument();
      expect(screen.getByText('Llamada activa')).toBeInTheDocument();
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      consoleError.mockRestore();
    }
  });
});
