import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Track } from 'livekit-client';
import {
  DEFAULT_AUTO_HIDE_IDLE_MS,
  DEFAULT_AUTO_HIDE_INITIAL_MS,
  useAutoHideControls,
} from '../src/utils/useAutoHideControls.js';
import { StreamFrame } from '../src/components/StreamFrame.js';
import { LocalNativeBroadcastTile, TrackVideoTile } from '../src/components/VoiceStage.js';

describe('useAutoHideControls', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('permanece visible 4 s al montar y luego se oculta', () => {
    const { result } = renderHook(() => useAutoHideControls());

    expect(result.current.visible).toBe(true);

    act(() => {
      vi.advanceTimersByTime(DEFAULT_AUTO_HIDE_INITIAL_MS - 1);
    });
    expect(result.current.visible).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.visible).toBe(false);
  });

  it('reaparece ante actividad y se oculta tras 2 s sin actividad (reiniciando el temporizador)', () => {
    const { result } = renderHook(() =>
      useAutoHideControls({ initialMs: 4000, idleMs: 2000 }),
    );

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(result.current.visible).toBe(false);

    act(() => {
      result.current.handlers.onPointerMove();
    });
    expect(result.current.visible).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(result.current.visible).toBe(true);

    // Nueva actividad reinicia la cuenta atrás de 2 s
    act(() => {
      result.current.handlers.onPointerEnter();
    });
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(result.current.visible).toBe(true);

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(result.current.visible).toBe(false);
  });

  it('mantiene visibles los controles mientras hold(true) esté activo y oculta 2 s al soltarlo', () => {
    const { result } = renderHook(() => useAutoHideControls());

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(result.current.visible).toBe(false);

    act(() => {
      result.current.hold(true);
    });
    expect(result.current.visible).toBe(true);

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(result.current.visible).toBe(true);

    act(() => {
      result.current.hold(false);
    });
    act(() => {
      vi.advanceTimersByTime(DEFAULT_AUTO_HIDE_IDLE_MS - 1);
    });
    expect(result.current.visible).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.visible).toBe(false);
  });

  it('no se oculta nunca cuando disabled es true', () => {
    const { result } = renderHook(() => useAutoHideControls({ disabled: true }));
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(result.current.visible).toBe(true);
  });
});

describe('StreamFrame', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('muestra la barra 4 s al montar y luego aplica is-hidden y aria-hidden="true"', () => {
    const { container } = render(
      <StreamFrame
        topLeft={<span data-testid="live-badge">En directo</span>}
        bar={<button type="button">Acción</button>}
      >
        <div data-testid="video-content">Video</div>
      </StreamFrame>,
    );

    const frame = container.querySelector('.stream-frame') as HTMLElement;
    const media = container.querySelector('.stream-media') as HTMLElement;
    const bar = container.querySelector('.stream-bar') as HTMLElement;

    expect(media).toContainElement(screen.getByTestId('video-content'));
    expect(frame).toHaveClass('controls-visible');
    expect(bar).not.toHaveClass('is-hidden');
    expect(bar).not.toHaveAttribute('aria-hidden');

    act(() => {
      vi.advanceTimersByTime(3999);
    });
    expect(bar).not.toHaveClass('is-hidden');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(frame).toHaveClass('controls-hidden');
    expect(bar).toHaveClass('is-hidden');
    expect(bar).toHaveAttribute('aria-hidden', 'true');
    // El badge superior izquierdo siempre sigue visible fuera de la barra oculta
    expect(screen.getByTestId('live-badge')).toBeVisible();
    expect(bar).not.toContainElement(screen.getByTestId('live-badge'));
  });

  it('reaparece al mover el ratón sobre el marco y se oculta 2 s después', () => {
    const { container } = render(
      <StreamFrame bar={<button type="button">Silenciar</button>}>
        <div>Video</div>
      </StreamFrame>,
    );

    const frame = container.querySelector('.stream-frame') as HTMLElement;
    const bar = container.querySelector('.stream-bar') as HTMLElement;

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(bar).toHaveClass('is-hidden');

    fireEvent.pointerMove(frame);
    expect(bar).not.toHaveClass('is-hidden');
    expect(bar).not.toHaveAttribute('aria-hidden');

    act(() => {
      vi.advanceTimersByTime(1999);
    });
    expect(bar).not.toHaveClass('is-hidden');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(bar).toHaveClass('is-hidden');
    expect(bar).toHaveAttribute('aria-hidden', 'true');
  });

  it('no se oculta mientras el puntero está sobre la barra y se oculta 2 s al salir', () => {
    const { container } = render(
      <StreamFrame bar={<button type="button">Fijar</button>}>
        <div>Video</div>
      </StreamFrame>,
    );

    const bar = container.querySelector('.stream-bar') as HTMLElement;

    fireEvent.pointerEnter(bar);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(bar).not.toHaveClass('is-hidden');

    fireEvent.pointerLeave(bar);
    act(() => {
      vi.advanceTimersByTime(1999);
    });
    expect(bar).not.toHaveClass('is-hidden');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(bar).toHaveClass('is-hidden');
  });

  it('se muestra al recibir foco por teclado dentro de la barra y permanece visible mientras el foco siga dentro', () => {
    const { container } = render(
      <StreamFrame
        bar={
          <div>
            <button type="button">Primero</button>
            <button type="button">Segundo</button>
          </div>
        }
      >
        <div>Video</div>
      </StreamFrame>,
    );

    const bar = container.querySelector('.stream-bar') as HTMLElement;
    const [firstBtn, secondBtn] = Array.from(bar.querySelectorAll('button'));

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(bar).toHaveClass('is-hidden');
    expect(bar).toHaveAttribute('aria-hidden', 'true');

    // Al recibir foco con teclado, la barra se muestra y deja de estar aria-hidden
    fireEvent.focus(firstBtn);
    expect(bar).not.toHaveClass('is-hidden');
    expect(bar).not.toHaveAttribute('aria-hidden');

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(bar).not.toHaveClass('is-hidden');

    // Mover el foco a otro botón dentro de la misma barra mantiene visible la barra
    fireEvent.blur(firstBtn, { relatedTarget: secondBtn });
    fireEvent.focus(secondBtn);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(bar).not.toHaveClass('is-hidden');

    // Al salir el foco de la barra, se oculta 2 s después
    fireEvent.blur(secondBtn, { relatedTarget: null });
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(bar).toHaveClass('is-hidden');
    expect(bar).toHaveAttribute('aria-hidden', 'true');
  });

  it('un toque o clic sobre la transmisión muestra la barra oculta', () => {
    const { container } = render(
      <StreamFrame bar={<button type="button">Control</button>}>
        <div data-testid="surface">Video</div>
      </StreamFrame>,
    );

    const surface = screen.getByTestId('surface');
    const bar = container.querySelector('.stream-bar') as HTMLElement;

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(bar).toHaveClass('is-hidden');

    fireEvent.pointerDown(surface);
    expect(bar).not.toHaveClass('is-hidden');

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(bar).toHaveClass('is-hidden');

    fireEvent.click(surface);
    expect(bar).not.toHaveClass('is-hidden');
  });

  it('respeta la prop externa hold para mantener visible la barra (p. ej. selector abierto)', () => {
    const { container, rerender } = render(
      <StreamFrame hold={false} bar={<button type="button">Opciones</button>}>
        <div>Video</div>
      </StreamFrame>,
    );

    const bar = container.querySelector('.stream-bar') as HTMLElement;

    rerender(
      <StreamFrame hold={true} bar={<button type="button">Opciones</button>}>
        <div>Video</div>
      </StreamFrame>,
    );

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(bar).not.toHaveClass('is-hidden');

    rerender(
      <StreamFrame hold={false} bar={<button type="button">Opciones</button>}>
        <div>Video</div>
      </StreamFrame>,
    );

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(bar).toHaveClass('is-hidden');
  });
});

describe('LocalNativeBroadcastTile y TrackVideoTile con StreamFrame', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('LocalNativeBroadcastTile con vista previa oculta la barra a los 4 s pero mantiene siempre visible "En directo"', () => {
    const onStop = vi.fn();
    const { container } = render(
      <LocalNativeBroadcastTile
        qualityLabel="1080p · 60 fps · 6.0 Mbps"
        systemAudio={true}
        previewTrack={null}
        previewUrl="data:image/png;base64,AAAA"
        onStop={onStop}
      />,
    );

    const frame = container.querySelector('.stream-frame') as HTMLElement;
    const bar = container.querySelector('.stream-bar') as HTMLElement;

    expect(screen.getByText('En directo')).toBeInTheDocument();
    expect(bar).toHaveTextContent('Tu transmisión · Pantalla (Motor nativo)');
    expect(bar).toHaveTextContent('1080p · 60 fps · 6.0 Mbps');
    expect(bar).toHaveTextContent('Audio del sistema');
    expect(bar).not.toHaveClass('is-hidden');

    act(() => {
      vi.advanceTimersByTime(3999);
    });
    expect(bar).not.toHaveClass('is-hidden');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(bar).toHaveClass('is-hidden');
    expect(bar).toHaveAttribute('aria-hidden', 'true');
    // El badge "En directo" queda arriba a la izquierda, fuera de la barra auto-ocultable
    const liveBadge = container.querySelector('.stream-top-left .local-broadcast-live');
    expect(liveBadge).toBeInTheDocument();
    expect(bar).not.toContainElement(liveBadge as HTMLElement);

    fireEvent.pointerMove(frame);
    expect(bar).not.toHaveClass('is-hidden');

    fireEvent.click(screen.getByRole('button', { name: /dejar de compartir/i }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('LocalNativeBroadcastTile sin vista previa mantiene siempre visible la tarjeta de estado', () => {
    const { container } = render(
      <LocalNativeBroadcastTile
        qualityLabel="720p · 30 fps · 2.5 Mbps"
        systemAudio={false}
        previewTrack={null}
        previewUrl={null}
        onStop={vi.fn()}
      />,
    );

    act(() => {
      vi.advanceTimersByTime(10_000);
    });

    expect(container.querySelector('.stream-bar')).toBeNull();
    expect(screen.getByText('Tu transmisión · Pantalla (Motor nativo)')).toBeVisible();
    expect(screen.getByText('Sin audio del sistema')).toBeVisible();
    expect(screen.getByRole('button', { name: /dejar de compartir/i })).toBeVisible();
    expect(screen.getByText('En directo')).toBeVisible();
  });

  it('TrackVideoTile envuelve el video en StreamFrame y auto-oculta .tile-label tras 4 s', () => {
    const mockTrack = {
      attach: vi.fn(),
      detach: vi.fn(),
    } as unknown as Track;

    const { container } = render(
      <TrackVideoTile
        entry={{
          key: 'user-2-screen',
          participantIdentity: 'user-2',
          participantName: 'Ana',
          isLocal: false,
          source: Track.Source.ScreenShare,
          track: mockTrack,
        }}
        isSpeaking={false}
        isPinned={false}
        isMuted={false}
        volume={0.8}
        onTogglePin={vi.fn()}
        onToggleMute={vi.fn()}
        onVolumeChange={vi.fn()}
        onHide={vi.fn()}
      />,
    );

    const frame = container.querySelector('.stream-frame') as HTMLElement;
    const media = container.querySelector('.stream-media') as HTMLElement;
    const bar = container.querySelector('.stream-bar') as HTMLElement;

    expect(media.querySelector('video.tile-video')).toBeInTheDocument();
    expect(bar.querySelector('.tile-label')).toBeInTheDocument();
    expect(bar).toHaveTextContent('Ana · Pantalla');
    expect(bar).not.toHaveClass('is-hidden');

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(bar).toHaveClass('is-hidden');
    expect(bar).toHaveAttribute('aria-hidden', 'true');

    fireEvent.pointerMove(frame);
    expect(bar).not.toHaveClass('is-hidden');

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(bar).toHaveClass('is-hidden');
  });
});
