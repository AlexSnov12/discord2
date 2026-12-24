import { useState, useSyncExternalStore } from 'react';
import { acceleratorFromKey } from '../utils/accelerator.js';
import {
  hasDesktopVoiceHotkeys,
  loadVoiceHotkeys,
  saveVoiceHotkeys,
  subscribeVoiceHotkeys,
  type VoiceHotkeys,
} from '../utils/desktopShell.js';

const ROWS: Array<{ id: keyof VoiceHotkeys; title: string; hint: string }> = [
  { id: 'mute', title: 'Silenciar micrófono', hint: 'Activa o silencia tu micro aunque estés en un juego' },
  { id: 'deafen', title: 'Ensordecer', hint: 'Deja de oír la sala (y silencia tu micro)' },
];

let cached = loadVoiceHotkeys();
const subscribe = (cb: () => void) =>
  subscribeVoiceHotkeys(() => {
    cached = loadVoiceHotkeys();
    cb();
  });

/**
 * Ajustes › Audio, only in the desktop app: global mute / deafen shortcuts. They are registered
 * only while you are in a call, and apply at once (no save button), like the overlay ones.
 */
export function VoiceHotkeysSettings() {
  const hotkeys = useSyncExternalStore(subscribe, () => cached, () => cached);
  const [capturing, setCapturing] = useState<keyof VoiceHotkeys | null>(null);
  if (!hasDesktopVoiceHotkeys()) return null;
  const set = (id: keyof VoiceHotkeys, value: string) => saveVoiceHotkeys({ ...hotkeys, [id]: value });

  return (
    <fieldset className="listening-settings" aria-label="Atajos de la llamada">
      {ROWS.map((row) => (
        <div key={row.id} className="settings-toggle-row">
          <div>
            <strong>{row.title}</strong>
            <small id={`voice-hk-${row.id}`}>{row.hint}</small>
          </div>
          <input
            className="overlay-hotkey"
            readOnly
            aria-label={`Atajo: ${row.title}`}
            aria-describedby={`voice-hk-${row.id}`}
            value={capturing === row.id ? 'Pulsa la combinación…' : hotkeys[row.id] || 'Sin atajo'}
            onFocus={() => setCapturing(row.id)}
            onBlur={() => setCapturing(null)}
            onKeyDown={(e) => {
              if (e.key === 'Tab') return;
              e.preventDefault();
              if (e.key === 'Escape') return void e.currentTarget.blur();
              if (e.key === 'Backspace' || e.key === 'Delete') {
                set(row.id, '');
                return void e.currentTarget.blur();
              }
              const accel = acceleratorFromKey(e);
              if (!accel) return;
              set(row.id, accel);
              e.currentTarget.blur();
            }}
          />
        </div>
      ))}
      <small className="sound-settings-note">
        Atajos globales: funcionan con la app en segundo plano mientras estás en una llamada. Haz clic y pulsa la
        combinación; Retroceso lo quita. Si otra aplicación ya usa la combinación, no hará nada.
      </small>
    </fieldset>
  );
}
