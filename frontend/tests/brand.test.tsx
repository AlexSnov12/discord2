import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { api } from '../src/api/client.js';
import { AuthGate } from '../src/components/AuthGate.js';
import { BrandSettingsPanel } from '../src/components/BrandSettingsPanel.js';
import { ProfileSettingsModal } from '../src/components/ProfileSettingsModal.js';
import { useRoomStore } from '../src/state/useRoomStore.js';
import { DEFAULT_AUDIO_SETTINGS } from '../src/utils/audioSettings.js';
import { BrandTitle } from '../src/components/ui/BrandTitle.js';
import {
  APP_NAME,
  BRAND_TAGLINE_MAX,
  DOCUMENT_TITLE,
  getBrand,
  loadBrand,
  resetBrandForTests,
  setBrand,
  useBrand,
} from '../src/utils/brand.js';

function BrandProbe() {
  const brand = useBrand();
  return <span data-testid="brand-tagline">{brand.tagline}</span>;
}

function StoreHarness() {
  const store = useRoomStore();
  return (
    <>
      <span data-testid="ws-status">{store.wsStatus}</span>
      <BrandProbe />
    </>
  );
}

describe('marca visible «Concord»', () => {
  beforeEach(() => resetBrandForTests());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('is always called Concord, never «Discord 2» nor «Yo y los…»', () => {
    expect(APP_NAME).toBe('Concord');
    expect(getBrand()).toEqual({ tagline: 'Esta vez es personal' });
    expect(document.title).toBe(DOCUMENT_TITLE);
    expect(document.title).toMatch(/^Concord — /);
    expect(document.title).not.toMatch(/discord|yo y los/i);
  });

  it('setBrand updates the tagline for subscribers and ignores invalid input', () => {
    render(<BrandProbe />);
    act(() => setBrand({ name: 'Concord', tagline: 'Lado B' }));
    expect(screen.getByTestId('brand-tagline')).toHaveTextContent('Lado B');
    act(() => setBrand({ tagline: 7 }));
    act(() => setBrand(null));
    expect(screen.getByTestId('brand-tagline')).toHaveTextContent('Lado B');
    expect(document.title).toBe(DOCUMENT_TITLE);
  });

  it('loadBrand reads the public endpoint and survives a failing server', async () => {
    const ok = vi.fn().mockResolvedValue(new Response(JSON.stringify({ name: 'Concord', tagline: '' })));
    await loadBrand(ok as unknown as typeof fetch);
    expect(ok).toHaveBeenCalledWith('/api/brand', expect.anything());
    expect(getBrand()).toEqual({ tagline: '' });

    await loadBrand(vi.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch);
    expect(getBrand().tagline).toBe('');
  });

  it('the login screen shows Concord and follows live tagline changes', () => {
    render(<AuthGate onLogin={vi.fn()} onRegister={vi.fn()} error={null} loading={false} />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Concord');
    expect(screen.getByText('Esta vez es personal')).toBeInTheDocument();
    act(() => setBrand({ tagline: '' }));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Concord');
    expect(screen.queryByText('Esta vez es personal')).not.toBeInTheDocument();
  });

  it('updates live from the WebSocket (hello and brand:updated)', async () => {
    vi.spyOn(api, 'me').mockResolvedValue({ id: 2, username: 'beto', role: 'member' });
    vi.spyOn(api, 'listChannels').mockResolvedValue([{ id: 1, name: 'general', type: 'text' }]);
    vi.spyOn(api, 'getChannelMessages').mockResolvedValue([]);
    const sockets: MockWebSocket[] = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: ((e: { code: number }) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      constructor() {
        sockets.push(this);
        queueMicrotask(() => this.onopen?.());
      }
    }
    vi.stubGlobal('WebSocket', MockWebSocket);

    render(<StoreHarness />);
    await waitFor(() => {
      expect(sockets.length).toBeGreaterThan(0);
      expect(screen.getByTestId('ws-status')).toHaveTextContent('connected');
    });
    const socket = sockets[sockets.length - 1]!;

    act(() => {
      socket.onmessage?.({
        data: JSON.stringify({
          type: 'hello',
          user: { id: 2, username: 'beto', role: 'member' },
          brand: { name: 'Concord', tagline: 'Rebobina' },
        }),
      });
    });
    expect(screen.getByTestId('brand-tagline')).toHaveTextContent('Rebobina');

    act(() => {
      socket.onmessage?.({ data: JSON.stringify({ type: 'brand:updated', brand: { name: 'Concord', tagline: 'Lado A' } }) });
    });
    expect(screen.getByTestId('brand-tagline')).toHaveTextContent('Lado A');
    expect(document.title).toBe(DOCUMENT_TITLE);
  });

  it('the admin panel previews the tagline and saves through the API', async () => {
    const update = vi.spyOn(api, 'updateBrand').mockResolvedValue({ name: 'Concord', tagline: 'Cara B' });
    render(
      <>
        <BrandSettingsPanel />
        <BrandProbe />
      </>,
    );
    const save = screen.getByRole('button', { name: 'Guardar subtítulo' });
    expect(save).toBeDisabled();
    expect(screen.queryByLabelText(/Yo y los/)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Subtítulo/), { target: { value: 'Cara B' } });
    expect(screen.getByTestId('brand-preview')).toHaveTextContent('Concord');
    expect(screen.getByTestId('brand-preview')).toHaveTextContent('Cara B');
    expect(screen.getByText(DOCUMENT_TITLE)).toBeInTheDocument();
    // The live brand only changes after saving.
    expect(screen.getByTestId('brand-tagline')).toHaveTextContent('Esta vez es personal');

    fireEvent.click(save);
    await waitFor(() => expect(update).toHaveBeenCalledWith({ tagline: 'Cara B' }));
    await waitFor(() => expect(screen.getByTestId('brand-tagline')).toHaveTextContent('Cara B'));
    expect(screen.getByRole('status')).toHaveTextContent(/guardado/i);
  });

  it('the admin panel shows the server error', async () => {
    vi.spyOn(api, 'updateBrand').mockRejectedValue(new Error('El subtítulo admite como mucho 60 caracteres'));
    render(<BrandSettingsPanel />);
    fireEvent.change(screen.getByLabelText(/Subtítulo/), { target: { value: 'Otro' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar subtítulo' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('60 caracteres');
    expect(getBrand().tagline).toBe('Esta vez es personal');
  });

  it('only admins get the «Servidor» settings tab', () => {
    vi.spyOn(api, 'getInviteInfo').mockResolvedValue({ inviteCode: 'x' });
    const props = { audioSettings: DEFAULT_AUDIO_SETTINGS, onSaveAudioSettings: vi.fn(), onSave: vi.fn(), onClose: vi.fn() };
    const { unmount } = render(<ProfileSettingsModal user={{ id: 2, username: 'beto', role: 'member' }} {...props} />);
    expect(screen.queryByRole('tab', { name: /servidor/i })).not.toBeInTheDocument();
    unmount();
    render(<ProfileSettingsModal user={{ id: 1, username: 'ana', role: 'admin' }} {...props} />);
    fireEvent.click(screen.getByRole('tab', { name: /servidor/i }));
    expect(screen.getByLabelText(/Subtítulo/)).toHaveValue('Esta vez es personal');
  });

  describe('subtítulos largos', () => {
    const maxTagline = 't'.repeat(BRAND_TAGLINE_MAX);

    it('the header keeps the full tagline in title, with the long-tagline class', () => {
      render(<BrandTitle brand={{ tagline: maxTagline }} />);
      expect(screen.getByText('Concord')).toHaveClass('server-name');
      expect(screen.getByTitle(maxTagline)).toHaveClass('server-subtitle', 'brand-tagline-long');
    });

    it('no tagline element when empty', () => {
      const { container } = render(<BrandTitle brand={{ tagline: '' }} />);
      expect(container.querySelector('.server-subtitle')).toBeNull();
    });

    it('the admin field shows a character counter and caps the length', () => {
      render(<BrandSettingsPanel />);
      const input = screen.getByLabelText(/Subtítulo/);
      expect(input).toHaveAttribute('maxLength', String(BRAND_TAGLINE_MAX));
      expect(screen.getByLabelText(`20 de ${BRAND_TAGLINE_MAX} caracteres`)).toBeInTheDocument();
      fireEvent.change(input, { target: { value: maxTagline } });
      expect(screen.getByLabelText(`${BRAND_TAGLINE_MAX} de ${BRAND_TAGLINE_MAX} caracteres`)).toHaveClass('is-near');
    });
  });
});
