import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import {
  ScreenSourcePickerModal,
  formatSourceTitle,
  mergeCaptureThumbnails,
} from '../src/components/ScreenSourcePickerModal.js';
import type { NativeCaptureSource } from '../src/utils/nativeBridge.js';

const SOURCES: NativeCaptureSource[] = [
  { id: 'window:101', title: 'Elden Ring', kind: 'window' },
  { id: 'display:1', title: 'Pantalla principal (1920x1080)', kind: 'display' },
  { id: 'display:2', title: 'Monitor secundario', kind: 'display' },
  { id: 'window:202', title: 'Mozilla Firefox — Twitch', kind: 'window' },
];

describe('ScreenSourcePickerModal', () => {
  it('orders displays first, preselects the first display, and confirms selection', () => {
    const onConfirm = vi.fn();
    render(
      <ScreenSourcePickerModal
        open
        sources={SOURCES}
        loading={false}
        error={null}
        qualitySummary="1080p60 · juego"
        onRefresh={vi.fn()}
        onConfirm={onConfirm}
        onClose={vi.fn()}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: /elige qué compartir/i });
    expect(dialog).toBeInTheDocument();
    expect(screen.getByText('1080p60 · juego')).toBeInTheDocument();

    const radios = screen.getAllByRole('radio');
    expect(radios[0]).toHaveTextContent('Pantalla principal (1920x1080)');
    expect(radios[0]).toHaveAttribute('aria-checked', 'true');
    expect(radios[1]).toHaveTextContent('Monitor secundario');
    expect(radios[2]).toHaveTextContent('Elden Ring');

    fireEvent.click(screen.getByRole('radio', { name: /elden ring/i }));
    expect(screen.getByRole('radio', { name: /elden ring/i })).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(screen.getByRole('button', { name: /^compartir$/i }));
    expect(onConfirm).toHaveBeenCalledWith(SOURCES[0]);
  });

  it('filters by category tabs and search query, and confirms on double-click', () => {
    const onConfirm = vi.fn();
    render(
      <ScreenSourcePickerModal
        open
        sources={SOURCES}
        loading={false}
        error={null}
        qualitySummary="720p30"
        onRefresh={vi.fn()}
        onConfirm={onConfirm}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: /ventanas/i }));
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    expect(screen.queryByRole('radio', { name: /pantalla principal/i })).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole('textbox', { name: /buscar pantalla o ventana/i }), {
      target: { value: 'firefox' },
    });
    const matches = screen.getAllByRole('radio');
    expect(matches).toHaveLength(1);
    expect(matches[0]).toHaveTextContent('Mozilla Firefox — Twitch');

    fireEvent.doubleClick(matches[0]!);
    expect(onConfirm).toHaveBeenCalledWith(SOURCES[3]);
  });

  it('shows empty state when no source matches search and closes with Escape', () => {
    const onClose = vi.fn();
    render(
      <ScreenSourcePickerModal
        open
        sources={SOURCES}
        loading={false}
        error={null}
        qualitySummary="720p30"
        onRefresh={vi.fn()}
        onConfirm={vi.fn()}
        onClose={onClose}
      />,
    );

    fireEvent.change(screen.getByRole('textbox', { name: /buscar pantalla o ventana/i }), {
      target: { value: 'inexistente' },
    });
    expect(screen.getByText('Sin coincidencias')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^compartir$/i })).toBeDisabled();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('supports error state with retry and primary-display fallback, plus refresh', () => {
    const onRefresh = vi.fn();
    const onFallbackPrimary = vi.fn();
    const { rerender } = render(
      <ScreenSourcePickerModal
        open
        sources={[]}
        loading
        error={null}
        qualitySummary="720p30"
        onRefresh={onRefresh}
        onConfirm={vi.fn()}
        onFallbackPrimary={onFallbackPrimary}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent(/buscando fuentes/i);

    rerender(
      <ScreenSourcePickerModal
        open
        sources={[]}
        loading={false}
        error="Error enumerando ventanas"
        qualitySummary="720p30"
        onRefresh={onRefresh}
        onConfirm={vi.fn()}
        onFallbackPrimary={onFallbackPrimary}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Error enumerando ventanas');
    fireEvent.click(screen.getByRole('button', { name: /reintentar/i }));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /compartir pantalla principal/i }));
    expect(onFallbackPrimary).toHaveBeenCalledTimes(1);
  });

  it('formats Windows raw \\\\.\\DISPLAYn names as "Pantalla n"', () => {
    expect(formatSourceTitle({ id: 'display:1', title: '\\\\.\\DISPLAY1', kind: 'display' })).toBe('Pantalla 1');
    expect(formatSourceTitle({ id: 'display:2', title: '\\\\.\\DISPLAY2', kind: 'display' })).toBe('Pantalla 2');
    expect(formatSourceTitle({ id: 'window:1', title: '\\\\.\\DISPLAY1', kind: 'window' })).toBe('\\\\.\\DISPLAY1');
  });

  it('merges Electron desktopCapturer thumbnails by display index and window HWND and renders them', () => {
    const merged = mergeCaptureThumbnails(
      [
        { id: 'display:65713', title: '\\\\.\\DISPLAY1', kind: 'display' },
        { id: 'window:854048', title: 'Configuración', kind: 'window' },
        { id: 'window:3082480', title: 'Configuración', kind: 'window' },
      ],
      [
        { id: 'screen:0:0', displayIndex: 0, name: 'Entire screen', thumbnailDataUrl: 'data:image/jpeg;base64,disp1' },
        { id: 'window:3082480:0', windowId: 'window:3082480', name: 'Configuración', thumbnailDataUrl: 'data:image/jpeg;base64,win2' },
      ],
    );
    expect(merged[0]!.thumbnailUrl).toBe('data:image/jpeg;base64,disp1');
    expect(merged[1]!.thumbnailUrl).toBeUndefined();
    expect(merged[2]!.thumbnailUrl).toBe('data:image/jpeg;base64,win2');

    render(
      <ScreenSourcePickerModal
        open
        sources={merged}
        loading={false}
        error={null}
        qualitySummary="720p30"
        onRefresh={vi.fn()}
        onConfirm={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const imgs = document.body.querySelectorAll('.source-picker-thumb img');
    expect(imgs).toHaveLength(2);
    expect(imgs[0]).toHaveAttribute('src', 'data:image/jpeg;base64,disp1');
    expect(imgs[1]).toHaveAttribute('src', 'data:image/jpeg;base64,win2');
  });
});
