import { useEffect, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { Eye, Move, RotateCcw } from 'lucide-react';
import {
  OVERLAY_MIN_API,
  getOverlayHostStatus,
  type OverlayHostApi,
  type OverlayHotkeyName,
  type OverlayShellState,
} from '../overlay/protocol.js';
import { listOverlayWidgets } from '../overlay/registry.js';
import { registerBuiltinOverlayWidgets } from '../overlay/widgets/index.js';
import {
  getOverlayPrefs,
  setWidgetPrefs,
  subscribeOverlayPrefs,
  widgetPrefs,
  type OverlayWidgetSize,
} from '../overlay/prefs.js';

registerBuiltinOverlayWidgets();

/** Electron accelerator from a key press (`null` while only modifiers are held). */
export function acceleratorFromKey(e: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>): string | null {
  let key: string | null = null;
  if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
  else if (/^Digit[0-9]$/.test(e.code)) key = e.code.slice(5);
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(e.key)) key = e.key;
  else if (e.code === 'Backquote') key = '`';
  else if (e.code === 'Space') key = 'Space';
  if (!key) return null;
  const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Super'].filter(Boolean) as string[];
  if (mods.length === 0 && !/^F\d+$/.test(key)) return null;
  return [...mods, key].join('+');
}

const HOTKEY_ROWS: Array<{ id: OverlayHotkeyName; title: string; hint: string }> = [
  { id: 'toggle', title: 'Mostrar u ocultar', hint: 'Enseña o esconde el overlay entero' },
  { id: 'interact', title: 'Editar overlay', hint: 'Toma el ratón para mover los widgets; vuelve a pulsarlo para soltarlo' },
];

const FULLSCREEN_TEXT: Record<OverlayShellState['capabilities']['overFullscreen'], string> = {
  yes: 'Se ve sobre juegos en ventana y a pantalla completa.',
  borderless: 'Se ve sobre juegos en ventana o en «pantalla completa sin bordes»; no en pantalla completa exclusiva.',
  maybe: 'Se ve sobre juegos en ventana; sobre pantalla completa depende del gestor de ventanas.',
  no: 'No se puede mostrar en esta sesión.',
};

const NOTE_TEXT: Record<string, string> = {
  'wayland-needs-xwayland':
    'Tu sesión es Wayland: para que el overlay quede siempre encima, la app arranca por XWayland mientras esté activado. Reiníciala para aplicarlo.',
  'xprop-missing':
    'Falta la herramienta «xprop»: sin ella gamescope no muestra el overlay encima del juego.',
  'gamescope-experimental':
    'Modo Juego de Steam (gamescope): experimental. Si no lo ves sobre el juego, usa el Modo Escritorio.',
};

function useShellState(api: OverlayHostApi | null) {
  const [state, setState] = useState<OverlayShellState | null>(null);
  useEffect(() => {
    if (!api) return;
    const off = api.onState(setState);
    void api.getState().then(setState, () => undefined);
    return off;
  }, [api]);
  return [state, setState] as const;
}

/** Ajustes › Overlay: only shown inside the desktop app. Applies at once (no save button). */
export function OverlaySettingsPanel() {
  const status = getOverlayHostStatus();
  const api = status.kind === 'ok' ? status.api : null;
  const [state, setState] = useShellState(api);
  const prefs = useSyncExternalStore(subscribeOverlayPrefs, getOverlayPrefs, getOverlayPrefs);
  const [capturing, setCapturing] = useState<OverlayHotkeyName | null>(null);

  if (status.kind === 'none') return null;
  if (status.kind === 'outdated') {
    return (
      <div className="modal-form overlay-settings">
        <div className="warn-banner" role="status">
          Tu app de escritorio es antigua y no trae el overlay (necesita la versión {OVERLAY_MIN_API} de la API
          del overlay). Actualízala desde la bandeja › «Buscar actualizaciones…».
        </div>
      </div>
    );
  }

  const apply = (p: Promise<OverlayShellState>) => void p.then(setState, () => undefined);
  const caps = state?.capabilities;
  const enabled = Boolean(state?.enabled);

  return (
    <div className="modal-form overlay-settings">
      <p className="sound-settings-intro">
        Widgets encima de tus juegos mientras usas la app de escritorio. No roba el foco: los clics pasan al juego
        salvo en modo edición.
      </p>

      <label className="settings-toggle-row">
        <div>
          <strong>Overlay en pantalla</strong>
          <small>{caps ? FULLSCREEN_TEXT[caps.overFullscreen] : 'Comprobando…'}</small>
        </div>
        <input
          type="checkbox"
          role="switch"
          className="ui-switch"
          checked={enabled}
          disabled={!state}
          onChange={(e) => apply(api!.setEnabled(e.target.checked))}
        />
      </label>

      {caps?.notes.map((n) => (
        <div key={n} className="warn-banner" role="status">
          {NOTE_TEXT[n] ?? n}
        </div>
      ))}

      {state?.needsRestart && (
        <div className="overlay-restart" role="status">
          <span>Hay que reiniciar la app para aplicar el cambio.</span>
          <button type="button" className="btn-primary btn-sm" onClick={() => api!.relaunch()}>
            <RotateCcw size={14} />
            Reiniciar ahora
          </button>
        </div>
      )}

      {enabled && state?.running && (
        <div className="overlay-actions" role="group" aria-label="Acciones del overlay">
          <button type="button" className="btn-ghost btn-sm" onClick={() => apply(api!.setVisible(!state.visible))}>
            <Eye size={14} />
            {state.visible ? 'Ocultar' : 'Mostrar'}
          </button>
          <button type="button" className="btn-ghost btn-sm" onClick={() => apply(api!.setInteractive(true))}>
            <Move size={14} />
            Colocar widgets
          </button>
        </div>
      )}

      {enabled && state && state.displays.length > 1 && (
        <label className="field-label">
          <span>Pantalla</span>
          <select
            value={state.displayId ?? ''}
            onChange={(e) => apply(api!.setDisplay(e.target.value === '' ? null : Number(e.target.value)))}
          >
            <option value="">Principal</option>
            {state.displays.map((d) => (
              <option key={d.id} value={d.id}>
                {d.label} ({d.bounds.width}×{d.bounds.height}){d.primary ? ' · principal' : ''}
              </option>
            ))}
          </select>
        </label>
      )}

      {enabled && state && (
        <div role="group" aria-label="Atajos globales" className="overlay-hotkeys">
          {HOTKEY_ROWS.map((row) => {
            const failed = state.hotkeyErrors.includes(row.id);
            return (
              <div key={row.id} className="settings-toggle-row">
                <div>
                  <strong>{row.title}</strong>
                  <small id={`ov-hk-${row.id}`}>
                    {failed ? 'Ese atajo lo usa otra aplicación: elige otro.' : row.hint}
                  </small>
                </div>
                <input
                  className={`overlay-hotkey${failed ? ' is-error' : ''}`}
                  readOnly
                  aria-label={`Atajo: ${row.title}`}
                  aria-describedby={`ov-hk-${row.id}`}
                  value={capturing === row.id ? 'Pulsa la combinación…' : state.hotkeys[row.id] || 'Sin atajo'}
                  onFocus={() => setCapturing(row.id)}
                  onBlur={() => setCapturing(null)}
                  onKeyDown={(e) => {
                    if (e.key === 'Tab') return;
                    e.preventDefault();
                    if (e.key === 'Escape') return void e.currentTarget.blur();
                    if (e.key === 'Backspace' || e.key === 'Delete') {
                      apply(api!.setHotkeys({ [row.id]: '' }));
                      return void e.currentTarget.blur();
                    }
                    const accel = acceleratorFromKey(e);
                    if (!accel) return;
                    apply(api!.setHotkeys({ [row.id]: accel }));
                    e.currentTarget.blur();
                  }}
                />
              </div>
            );
          })}
          <small className="sound-settings-note">Haz clic en un atajo y pulsa la combinación. Retroceso lo quita.</small>
        </div>
      )}

      {enabled && (
        <div role="group" aria-label="Widgets del overlay" className="overlay-widgets">
          {listOverlayWidgets().map((w) => {
            const p = widgetPrefs(prefs, w.id, w.defaults);
            return (
              <div key={w.id} className="overlay-widget-row">
                <label className="settings-toggle-row">
                  <div>
                    <strong>{w.title}</strong>
                    <small id={`ov-w-${w.id}`}>{w.description}</small>
                  </div>
                  <input
                    type="checkbox"
                    role="switch"
                    className="ui-switch"
                    checked={p.enabled}
                    aria-describedby={`ov-w-${w.id}`}
                    onChange={(e) => setWidgetPrefs(w.id, w.defaults, { enabled: e.target.checked })}
                  />
                </label>
                {p.enabled && (
                  <div className="overlay-widget-controls">
                    <label className="field-label">
                      <span>Opacidad {Math.round(p.opacity * 100)} %</span>
                      <input
                        type="range"
                        min={30}
                        max={100}
                        step={5}
                        value={Math.round(p.opacity * 100)}
                        onChange={(e) => setWidgetPrefs(w.id, w.defaults, { opacity: Number(e.target.value) / 100 })}
                      />
                    </label>
                    <label className="field-label">
                      <span>Tamaño</span>
                      <select
                        value={p.size}
                        onChange={(e) => setWidgetPrefs(w.id, w.defaults, { size: e.target.value as OverlayWidgetSize })}
                      >
                        <option value="s">Pequeño</option>
                        <option value="m">Normal</option>
                        <option value="l">Grande</option>
                      </select>
                    </label>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** True when the Overlay tab should be offered (inside the desktop app, any shell version). */
export function hasOverlayTab(): boolean {
  return getOverlayHostStatus().kind !== 'none';
}
