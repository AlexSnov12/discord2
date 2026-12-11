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
  BRAND_TAGLINE_MAX,
  BRAND_WORD_MAX,
  brandNameSize,
  brandDocumentTitle,
  brandName,
  getBrand,
  loadBrand,
  resetBrandForTests,
  setBrand,
  useBrand,
} from '../src/utils/brand.js';

function BrandProbe() {
  const brand = useBrand();
  return (
    <>
      <span data-testid="brand-name">{brandName(brand)}</span>
      <span data-testid="brand-tagline">{brand.tagline}</span>
    </>
  );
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

describe('marca visible «Yo y los X»', () => {
  beforeEach(() => resetBrandForTests());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('starts with the default brand and document title, never «Discord 2»', () => {
    expect(getBrand()).toEqual({ word: 'Panas', tagline: 'Esta vez es personal' });
    expect(document.title).toBe('Yo y los Panas — Voz, streaming y co-watching');
    expect(document.title).not.toMatch(/discord/i);
  });

  it('setBrand updates subscribers and the document title at once, and ignores invalid input', () => {
    render(<BrandProbe />);
    act(() => setBrand({ word: 'Vagos', tagline: 'Lado B' }));
    expect(screen.getByTestId('brand-name')).toHaveTextContent('Yo y los Vagos');
    expect(screen.getByTestId('brand-tagline')).toHaveTextContent('Lado B');
    expect(document.title).toBe(brandDocumentTitle({ word: 'Vagos', tagline: 'Lado B' }));

    act(() => setBrand({ word: '   ' }));
    act(() => setBrand(null));
    expect(screen.getByTestId('brand-name')).toHaveTextContent('Yo y los Vagos');
  });

  it('loadBrand reads the public endpoint and survives a failing server', async () => {
    const ok = vi.fn().mockResolvedValue(new Response(JSON.stringify({ word: 'Compas', tagline: '' })));
    await loadBrand(ok as unknown as typeof fetch);
    expect(ok).toHaveBeenCalledWith('/api/brand', expect.anything());
    expect(getBrand()).toEqual({ word: 'Compas', tagline: '' });

    await loadBrand(vi.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch);
    expect(getBrand().word).toBe('Compas');
  });

  it('the login screen shows the brand and follows live changes', () => {
    render(<AuthGate onLogin={vi.fn()} onRegister={vi.fn()} error={null} loading={false} />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Yo y los Panas');
    expect(screen.getByText('Esta vez es personal')).toBeInTheDocument();
    act(() => setBrand({ word: 'Ñeros', tagline: '' }));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Yo y los Ñeros');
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
          brand: { word: 'Pibes', tagline: 'Rebobina' },
        }),
      });
    });
    expect(screen.getByTestId('brand-name')).toHaveTextContent('Yo y los Pibes');

    act(() => {
      socket.onmessage?.({
        data: JSON.stringify({ type: 'brand:updated', brand: { word: 'Chamos', tagline: 'Lado A' } }),
      });
    });
    expect(screen.getByTestId('brand-name')).toHaveTextContent('Yo y los Chamos');
    expect(screen.getByTestId('brand-tagline')).toHaveTextContent('Lado A');
    expect(document.title).toBe('Yo y los Chamos — Voz, streaming y co-watching');
  });

  it('the admin panel previews the name and saves through the API', async () => {
    const update = vi.spyOn(api, 'updateBrand').mockResolvedValue({ word: 'Vagos', tagline: 'Cara B' });
    render(
      <>
        <BrandSettingsPanel />
        <BrandProbe />
      </>,
    );
    const save = screen.getByRole('button', { name: 'Guardar nombre' });
    expect(save).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Palabra que sigue a «Yo y los»'), { target: { value: 'Vagos' } });
    fireEvent.change(screen.getByLabelText(/Subtítulo/), { target: { value: 'Cara B' } });
    expect(screen.getByTestId('brand-preview')).toHaveTextContent('Yo y los Vagos');
    expect(screen.getByText('Yo y los Vagos — Voz, streaming y co-watching')).toBeInTheDocument();
    // The live brand only changes after saving.
    expect(screen.getByTestId('brand-name')).toHaveTextContent('Yo y los Panas');

    fireEvent.click(save);
    await waitFor(() => expect(update).toHaveBeenCalledWith({ word: 'Vagos', tagline: 'Cara B' }));
    await waitFor(() => expect(screen.getByTestId('brand-name')).toHaveTextContent('Yo y los Vagos'));
    expect(screen.getByRole('status')).toHaveTextContent(/guardado/i);
  });

  it('the admin panel shows the server error', async () => {
    vi.spyOn(api, 'updateBrand').mockRejectedValue(new Error('La palabra admite como mucho 24 caracteres'));
    render(<BrandSettingsPanel />);
    fireEvent.change(screen.getByLabelText('Palabra que sigue a «Yo y los»'), { target: { value: 'Otra' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar nombre' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('24 caracteres');
    expect(getBrand().word).toBe('Panas');
  });

  it('only admins get the «Servidor» settings tab', () => {
    vi.spyOn(api, 'getInviteInfo').mockResolvedValue({ inviteCode: 'x' });
    const props = { audioSettings: DEFAULT_AUDIO_SETTINGS, onSaveAudioSettings: vi.fn(), onSave: vi.fn(), onClose: vi.fn() };
    const { unmount } = render(<ProfileSettingsModal user={{ id: 2, username: 'beto', role: 'member' }} {...props} />);
    expect(screen.queryByRole('tab', { name: /servidor/i })).not.toBeInTheDocument();
    unmount();
    render(<ProfileSettingsModal user={{ id: 1, username: 'ana', role: 'admin' }} {...props} />);
    fireEvent.click(screen.getByRole('tab', { name: /servidor/i }));
    expect(screen.getByLabelText('Palabra que sigue a «Yo y los»')).toHaveValue('Panas');
  });

  describe('textos largos', () => {
    const maxWord = 'W'.repeat(BRAND_WORD_MAX);
    const maxTagline = 't'.repeat(BRAND_TAGLINE_MAX);

    it('shrinks the name progressively by length', () => {
      expect(brandNameSize({ word: 'Panas', tagline: '' })).toBe('s'); // «Yo y los Panas», 14
      expect(brandNameSize({ word: 'Compas del', tagline: '' })).toBe('m'); // 19
      expect(brandNameSize({ word: 'Compas del Barrio', tagline: '' })).toBe('l'); // 26
      expect(brandNameSize({ word: maxWord, tagline: '' })).toBe('l');
      // Counts characters, not UTF-16 units.
      expect(brandNameSize({ word: 'Ñ'.repeat(7), tagline: '' })).toBe('s');
    });

    it('the header keeps the full text in title, with size and long-tagline classes', () => {
      render(<BrandTitle brand={{ word: maxWord, tagline: maxTagline }} />);
      const name = screen.getByTitle(`Yo y los ${maxWord}`);
      expect(name).toHaveClass('server-name', 'brand-size-l');
      expect(screen.getByTitle(maxTagline)).toHaveClass('server-subtitle', 'brand-tagline-long');
    });

    it('short brands keep the normal size and no tagline element when empty', () => {
      const { container } = render(<BrandTitle brand={{ word: 'Panas', tagline: '' }} />);
      expect(screen.getByTitle('Yo y los Panas')).toHaveClass('brand-size-s');
      expect(container.querySelector('.server-subtitle')).toBeNull();
    });

    it('the login title shrinks and exposes the full name', () => {
      act(() => setBrand({ word: maxWord, tagline: maxTagline }));
      render(<AuthGate onLogin={vi.fn()} onRegister={vi.fn()} error={null} loading={false} />);
      const h1 = screen.getByRole('heading', { level: 1 });
      expect(h1).toHaveClass('brand-size-l');
      expect(h1).toHaveAttribute('title', `Yo y los ${maxWord}`);
      expect(screen.getByTitle(maxTagline)).toBeInTheDocument();
    });

    it('the admin fields show a character counter and cap the length', () => {
      render(<BrandSettingsPanel />);
      const wordInput = screen.getByLabelText('Palabra que sigue a «Yo y los»');
      expect(wordInput).toHaveAttribute('maxLength', String(BRAND_WORD_MAX));
      expect(screen.getByLabelText(`5 de ${BRAND_WORD_MAX} caracteres`)).toHaveTextContent(`5/${BRAND_WORD_MAX}`);
      fireEvent.change(wordInput, { target: { value: maxWord } });
      const counter = screen.getByLabelText(`${BRAND_WORD_MAX} de ${BRAND_WORD_MAX} caracteres`);
      expect(counter).toHaveClass('is-near');
      expect(screen.getByLabelText(/Subtítulo/)).toHaveAttribute('maxLength', String(BRAND_TAGLINE_MAX));
      expect(screen.getByLabelText(`20 de ${BRAND_TAGLINE_MAX} caracteres`)).toBeInTheDocument();
    });
  });
});
