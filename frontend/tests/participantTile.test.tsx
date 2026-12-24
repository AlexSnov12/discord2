import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { AdaptiveGrid } from '../src/components/AdaptiveGrid.js';
import {
  ParticipantTile,
  participantStatusIcons,
  type ParticipantCardModel,
} from '../src/components/ParticipantTile.js';

const baseRemote: ParticipantCardModel = {
  identity: 'user-2',
  name: 'Ana',
  isLocal: false,
  micEnabled: true,
  screenSharing: false,
  deafened: false,
  mutedByMe: false,
};

const baseLocal: ParticipantCardModel = {
  identity: 'user-1',
  name: 'Alex',
  isLocal: true,
  micEnabled: true,
  screenSharing: false,
  deafened: false,
};

describe('participantStatusIcons', () => {
  it('devuelve lista vacía cuando el participante tiene mic activo y ningún estado extra', () => {
    expect(participantStatusIcons(baseRemote)).toEqual([]);
    expect(participantStatusIcons(baseLocal)).toEqual([]);
  });

  it('solo marca la conexión cuando va mal (B4)', () => {
    expect(participantStatusIcons({ ...baseRemote, connection: 'poor' }).map((i) => i.key)).toEqual(['poor']);
    expect(participantStatusIcons({ ...baseLocal, connection: 'lost' })[0]!.label).toMatch(/Tu conexión/);
    expect(participantStatusIcons({ ...baseRemote, connection: undefined })).toEqual([]);
  });

  it('devuelve iconos individuales con sus etiquetas accesibles', () => {
    expect(participantStatusIcons({ ...baseRemote, micEnabled: false })).toEqual([
      { key: 'mic-off', label: 'Micrófono silenciado' },
    ]);
    expect(participantStatusIcons({ ...baseLocal, deafened: true })).toEqual([
      { key: 'deafened', label: 'Ensordecido' },
    ]);
    expect(participantStatusIcons({ ...baseRemote, screenSharing: true })).toEqual([
      { key: 'live', label: 'Transmitiendo' },
    ]);
    expect(participantStatusIcons({ ...baseRemote, mutedByMe: true })).toEqual([
      { key: 'muted-by-me', label: 'Silenciado por ti' },
    ]);
    // Un usuario local nunca muestra "Silenciado por ti"
    expect(participantStatusIcons({ ...baseLocal, mutedByMe: true })).toEqual([]);
  });

  it('combina múltiples estados en orden determinista', () => {
    expect(
      participantStatusIcons({
        ...baseRemote,
        micEnabled: false,
        deafened: true,
        screenSharing: true,
        mutedByMe: true,
      }),
    ).toEqual([
      { key: 'mic-off', label: 'Micrófono silenciado' },
      { key: 'deafened', label: 'Ensordecido' },
      { key: 'live', label: 'Transmitiendo' },
      { key: 'muted-by-me', label: 'Silenciado por ti' },
    ]);
  });
});

describe('ParticipantTile', () => {
  it('muestra iconos con aria-label/title y omite los textos de estado antiguos', () => {
    const { container } = render(
      <ParticipantTile
        participant={{
          ...baseRemote,
          micEnabled: false,
          deafened: true,
          screenSharing: true,
        }}
        isSpeaking
        isMuted
        volume={0.75}
      />,
    );

    expect(screen.getByText('Ana')).toBeInTheDocument();
    expect(container.firstElementChild).toHaveClass('participant-tile', 'speaking');
    expect(container.firstElementChild).toHaveAttribute('data-speaking', 'true');

    // Ninguno de los textos antiguos debe renderizarse
    expect(screen.queryByText(/micrófono activo/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/^silenciado$/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/transmitiendo/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/ensordecido/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/muteado por ti/i)).not.toBeInTheDocument();

    // Todos los iconos de estado tienen aria-label y title
    for (const label of [
      'Micrófono silenciado',
      'Ensordecido',
      'Transmitiendo',
      'Silenciado por ti',
    ]) {
      const icon = screen.getByRole('img', { name: label });
      expect(icon).toHaveAttribute('title', label);
    }
  });

  it('muestra "(Tú)" para el participante local y no muestra botón de opciones', () => {
    render(<ParticipantTile participant={baseLocal} />);
    expect(screen.getByText('Alex (Tú)')).toBeInTheDocument();
    expect(screen.queryByText(/micrófono activo/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /opciones de alex/i })).not.toBeInTheDocument();
  });

  it('abre el menú ⋯ para otros participantes con silencio local y volumen, y cierra con Escape o clic fuera', () => {
    const onToggleMute = vi.fn();
    const onVolumeChange = vi.fn();

    render(
      <div>
        <ParticipantTile
          participant={baseRemote}
          isMuted={false}
          volume={0.8}
          onToggleMute={onToggleMute}
          onVolumeChange={onVolumeChange}
        />
        <button type="button">fuera</button>
      </div>,
    );

    const trigger = screen.getByRole('button', { name: 'Opciones de Ana' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const dialog = screen.getByRole('dialog', { name: 'Opciones de Ana' });
    expect(dialog).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /silenciar localmente/i }));
    expect(onToggleMute).toHaveBeenCalledTimes(1);

    const slider = screen.getByLabelText('Volumen de Ana');
    fireEvent.change(slider, { target: { value: '0.4' } });
    expect(onVolumeChange).toHaveBeenCalledWith(0.4);

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    fireEvent.click(trigger);
    expect(screen.getByRole('dialog', { name: 'Opciones de Ana' })).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByText('fuera'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('AdaptiveGrid', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('tolera la ausencia de ResizeObserver y renderiza todas las tarjetas', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    render(
      <AdaptiveGrid>
        <div key="a">Uno</div>
        <div key="b">Dos</div>
      </AdaptiveGrid>,
    );
    expect(screen.getByText('Uno')).toBeInTheDocument();
    expect(screen.getByText('Dos')).toBeInTheDocument();
  });

  it('calcula columnas, filas y tamaño de tarjeta al recibir medidas de ResizeObserver', () => {
    type Entry = { contentRect: { width: number; height: number } };
    const callbacks: Array<(entries: Entry[]) => void> = [];
    class MockResizeObserver {
      constructor(cb: (entries: Entry[]) => void) {
        callbacks.push(cb);
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    const { container } = render(
      <AdaptiveGrid gap={12}>
        {[1, 2, 3, 4, 5].map((n) => (
          <div key={n}>Persona {n}</div>
        ))}
      </AdaptiveGrid>,
    );

    act(() => {
      for (const cb of callbacks) {
        cb([{ contentRect: { width: 1280, height: 720 } }]);
      }
    });

    const grid = container.querySelector('.adaptive-grid') as HTMLElement;
    const inner = container.querySelector('.adaptive-grid-inner') as HTMLElement;
    expect(grid).toHaveAttribute('data-cols', '3');
    expect(grid).toHaveAttribute('data-rows', '2');
    expect(inner.style.getPropertyValue('--tile-w')).toBe('418px');
  });
});
