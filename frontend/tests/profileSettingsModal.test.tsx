import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProfileSettingsModal } from '../src/components/ProfileSettingsModal';
import { DEFAULT_AUDIO_SETTINGS } from '../src/utils/audioSettings';

function Host() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Abrir ajustes
      </button>
      {open && (
        <ProfileSettingsModal
          user={{ id: 1, username: 'alex', role: 'member' }}
          audioSettings={DEFAULT_AUDIO_SETTINGS}
          onSaveAudioSettings={vi.fn()}
          onSave={vi.fn()}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

describe('ProfileSettingsModal', () => {
  afterEach(cleanup);

  it('mete el foco dentro, se cierra con Escape y devuelve el foco al botón que la abrió', () => {
    render(<Host />);
    const trigger = screen.getByRole('button', { name: 'Abrir ajustes' });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = screen.getByRole('dialog', { name: 'Configuración' });
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
