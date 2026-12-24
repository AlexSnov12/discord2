import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DesktopStartupSetting } from '../src/components/DesktopStartupSetting.js';
import { getDesktopAutostart, setDesktopAutostart } from '../src/utils/desktopShell.js';

function installShell(autostart?: { get: () => Promise<unknown>; set: (on: boolean) => Promise<unknown> }) {
  (window as unknown as { discord2Desktop?: unknown }).discord2Desktop = { isDesktop: true, shell: 'electron', autostart };
}

afterEach(() => {
  delete (window as unknown as { discord2Desktop?: unknown }).discord2Desktop;
});

describe('«Iniciar con el sistema» (desktop shell)', () => {
  it('is null outside the desktop app or with an older shell', async () => {
    expect(await getDesktopAutostart()).toBeNull();
    installShell(undefined);
    expect(await setDesktopAutostart(true)).toBeNull();
  });

  it('normalizes what the shell answers', async () => {
    installShell({ get: async () => ({ supported: true, enabled: 'yes' }), set: async () => null });
    expect(await getDesktopAutostart()).toEqual({ supported: true, enabled: false });
    expect(await setDesktopAutostart(true)).toBeNull();
  });

  it('shows the switch only where it is supported, and applies it at once', async () => {
    let enabled = false;
    const set = vi.fn(async (on: boolean) => {
      enabled = on;
      return { supported: true, enabled };
    });
    installShell({ get: async () => ({ supported: true, enabled }), set });
    render(<DesktopStartupSetting />);
    const toggle = await screen.findByRole('switch', { name: /Iniciar con el sistema/ });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(set).toHaveBeenCalledWith(true);
  });

  it('renders nothing when the system cannot (not an AppImage)', async () => {
    installShell({ get: async () => ({ supported: false, enabled: false }), set: async () => null });
    const { container } = render(<DesktopStartupSetting />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});
