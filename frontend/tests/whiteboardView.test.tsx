import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('../src/whiteboard/WhiteboardPanel.js', () => ({
  default: () => {
    throw new Error('chunk failed');
  },
}));

const { WhiteboardView } = await import('../src/whiteboard/WhiteboardView.js');

const props = { user: null, wsStatus: 'connected', subscribe: () => () => undefined, send: () => true };

describe('WhiteboardView', () => {
  it('shows the Mixtape loading state, then an error state whose retry reloads the app', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reload = vi.fn();
    render(<WhiteboardView {...props} reload={reload} />);
    expect(screen.getByRole('status')).toHaveTextContent('Rebobinando el pizarrón');

    expect(await screen.findByText('Sin señal')).toBeInTheDocument();
    screen.getByRole('button', { name: 'Reintentar' }).click();
    expect(reload).toHaveBeenCalled();
  });
});
