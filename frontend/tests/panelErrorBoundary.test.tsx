import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { PanelErrorBoundary } from '../src/components/ui/PanelErrorBoundary.js';

let broken = true;
function Flaky({ label }: { label: string }) {
  if (broken) throw new Error('boom');
  return <p>{label}</p>;
}

afterEach(() => {
  broken = true;
  vi.restoreAllMocks();
});

describe('PanelErrorBoundary', () => {
  it('a panel that fails to render shows its own notice and leaves its siblings mounted', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(
      <>
        <PanelErrorBoundary name="el chat">
          <Flaky label="chat" />
        </PanelErrorBoundary>
        <p>la llamada sigue</p>
      </>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Algo falló en el chat');
    expect(screen.getByText('la llamada sigue')).toBeInTheDocument();

    broken = false;
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    expect(screen.getByText('chat')).toBeInTheDocument();
  });

  it('tries again by itself when its reset key changes (another channel)', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { rerender } = render(
      <PanelErrorBoundary name="el chat" resetKey={1}>
        <Flaky label="canal 1" />
      </PanelErrorBoundary>,
    );
    expect(screen.getByRole('alert')).toBeInTheDocument();
    broken = false;
    rerender(
      <PanelErrorBoundary name="el chat" resetKey={2}>
        <Flaky label="canal 2" />
      </PanelErrorBoundary>,
    );
    expect(screen.getByText('canal 2')).toBeInTheDocument();
  });

  it('draws the notice inside the given frame', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { container } = render(
      <PanelErrorBoundary name="la barra lateral" frame={(c) => <aside className="sidebar">{c}</aside>}>
        <Flaky label="x" />
      </PanelErrorBoundary>,
    );
    expect(container.querySelector('aside.sidebar')).toHaveTextContent('Algo falló en la barra lateral');
  });
});
