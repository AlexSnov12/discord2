import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Avatar } from '../src/components/Avatar.js';
import { normalizeMessage } from '../src/api/client.js';

describe('Avatar', () => {
  it('shows the image when a src is given', () => {
    render(<Avatar src="/api/users/1/avatar?v=abc" name="Ana" />);
    expect(screen.getByRole('img', { name: 'Ana' })).toHaveAttribute('src', '/api/users/1/avatar?v=abc');
  });

  it('falls back to the initial without a src', () => {
    render(<Avatar name="ana" />);
    expect(screen.getByLabelText('ana')).toHaveTextContent('A');
  });

  it('falls back to the initial when the image fails to load, and retries on a new src', () => {
    const { rerender } = render(<Avatar src="/broken.png" name="Beto" />);
    fireEvent.error(screen.getByRole('img', { name: 'Beto' }));
    // The fallback is still an accessible image (the floppy disk with the initial), without src.
    expect(screen.getByRole('img', { name: 'Beto' })).not.toHaveAttribute('src');
    expect(screen.getByLabelText('Beto')).toHaveTextContent('B');

    rerender(<Avatar src="/ok.png" name="Beto" />);
    expect(screen.getByRole('img', { name: 'Beto' })).toHaveAttribute('src', '/ok.png');
  });

  it('keeps avatarUrl when normalizing chat messages', () => {
    const msg = normalizeMessage({ id: 1, channelId: 2, userId: 3, username: 'ana', content: 'x', avatarUrl: '/api/users/3/avatar?v=1', createdAt: 1 });
    expect(msg.avatarUrl).toBe('/api/users/3/avatar?v=1');
  });
});
