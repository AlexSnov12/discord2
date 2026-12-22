import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { encoderFallbackNotice } from '../src/utils/encoderFallback.js';
import { LocalNativeBroadcastTile } from '../src/components/VoiceStage.js';

describe('encoderFallbackNotice', () => {
  it('avisa de calidad reducida cuando el motor limitó la transmisión', () => {
    const n = encoderFallbackNotice({ encoder: 'x', software_layers: 1, layers: 3, limited: true });
    expect(n?.label).toBe('Tu gráfica no está codificando: calidad reducida para que vaya fluido');
    expect(n?.detail).toContain('1 de 3 capas');
    expect(n?.detail).toContain('720p');
  });

  it('sin límite solo dice que se usa la CPU, y no inventa capas', () => {
    const n = encoderFallbackNotice({ software_layers: 3, layers: 3, limited: false });
    expect(n?.label).toBe('Tu gráfica no está codificando: se usa la CPU');
    expect(n?.detail).not.toContain('capas');
  });

  it('ignora datos que no son un objeto', () => {
    expect(encoderFallbackNotice(null)).toBeNull();
    expect(encoderFallbackNotice('x')).toBeNull();
  });
});

describe('LocalNativeBroadcastTile con aviso de codificación', () => {
  it('muestra la insignia con icono y explicación', () => {
    const notice = encoderFallbackNotice({ software_layers: 3, layers: 3, limited: true });
    render(
      <LocalNativeBroadcastTile
        qualityLabel="1080p · 60 fps"
        systemAudio
        previewTrack={null}
        previewUrl={null}
        encoderNotice={notice}
        onStop={vi.fn()}
      />,
    );
    const badge = screen.getByText(notice!.label);
    expect(badge.className).toContain('is-warning');
    expect(badge.getAttribute('title')).toBe(notice!.detail);
  });

  it('sin aviso no hay insignia', () => {
    render(
      <LocalNativeBroadcastTile qualityLabel="720p" systemAudio previewTrack={null} previewUrl={null} onStop={vi.fn()} />,
    );
    expect(screen.queryByText(/Tu gráfica no está codificando/)).toBeNull();
  });
});
