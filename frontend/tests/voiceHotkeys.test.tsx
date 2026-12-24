import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VoiceHotkeysSettings } from '../src/components/VoiceHotkeysSettings.js';
import { loadVoiceHotkeys, setDesktopVoiceHotkeys } from '../src/utils/desktopShell.js';

afterEach(() => {
  delete (window as unknown as { discord2Desktop?: unknown }).discord2Desktop;
  localStorage.clear();
});

describe('voice shortcuts (desktop)', () => {
  it('hidden outside the desktop app', () => {
    const { container } = render(<VoiceHotkeysSettings />);
    expect(container).toBeEmptyDOMElement();
  });

  it('captures a combination and saves it; none by default', () => {
    (window as unknown as { discord2Desktop: unknown }).discord2Desktop = { isDesktop: true, setVoiceHotkeys: vi.fn() };
    expect(loadVoiceHotkeys()).toEqual({ mute: '', deafen: '' });
    render(<VoiceHotkeysSettings />);
    const input = screen.getByLabelText('Atajo: Silenciar micrófono');
    input.focus();
    fireEvent.keyDown(input, { key: 'm', code: 'KeyM', ctrlKey: true, altKey: true });
    expect(loadVoiceHotkeys().mute).toBe('Ctrl+Alt+M');
    expect(screen.getByLabelText('Atajo: Silenciar micrófono')).toHaveValue('Ctrl+Alt+M');
  });

  it('reports which shortcuts the shell could register', async () => {
    const setVoiceHotkeys = vi.fn().mockResolvedValue({ mute: true, deafen: false });
    (window as unknown as { discord2Desktop: unknown }).discord2Desktop = { isDesktop: true, setVoiceHotkeys };
    await expect(setDesktopVoiceHotkeys({ mute: 'Ctrl+Alt+M', deafen: '' })).resolves.toEqual({ mute: true, deafen: false });
    expect(setVoiceHotkeys).toHaveBeenCalledWith({ mute: 'Ctrl+Alt+M', deafen: '' });
    delete (window as unknown as { discord2Desktop?: unknown }).discord2Desktop;
    await expect(setDesktopVoiceHotkeys(null)).resolves.toBeNull();
  });
});
