import { useEffect, useState } from 'react';
import { getDesktopAutostart, setDesktopAutostart, type DesktopAutostart } from '../utils/desktopShell.js';

/**
 * Ajustes › Perfil, only in the desktop app (Windows, or the Linux AppImage): «Iniciar con el sistema».
 * Off by default; it applies at once (no save button) and the tray menu shows the same switch.
 */
export function DesktopStartupSetting() {
  const [state, setState] = useState<DesktopAutostart | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void getDesktopAutostart().then((s) => alive && setState(s));
    return () => {
      alive = false;
    };
  }, []);

  if (!state?.supported) return null;
  return (
    <label className="settings-toggle-row">
      <div>
        <strong>Iniciar con el sistema</strong>
        <small>Al encender el equipo, la app se abre sola en la bandeja, lista para avisarte.</small>
      </div>
      <input
        type="checkbox"
        role="switch"
        className="ui-switch"
        checked={state.enabled}
        disabled={busy}
        onChange={(e) => {
          setBusy(true);
          void setDesktopAutostart(e.target.checked).then((next) => {
            if (next) setState(next);
            setBusy(false);
          });
        }}
      />
    </label>
  );
}
