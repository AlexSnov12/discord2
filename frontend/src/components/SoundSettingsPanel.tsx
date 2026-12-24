import { setMentionNotices, useMentionNoticeState, type NoticeState } from '../utils/mentionNotices.js';
import { useSyncExternalStore } from 'react';
import { Play } from 'lucide-react';
import { VolumeSlider } from './ui/VolumeSlider.js';
import {
  feedback,
  getFeedbackPrefs,
  setFeedbackPrefs,
  subscribeFeedbackPrefs,
  type FeedbackCategory,
  type FeedbackCue,
} from '../utils/feedback.js';

const CATEGORY_ROWS: Array<{ id: FeedbackCategory; title: string; hint: string; sample: FeedbackCue }> = [
  { id: 'voice', title: 'Voz', hint: 'Entrar y salir, micro, cascos y compartir pantalla', sample: 'join' },
  { id: 'messages', title: 'Mensajes y reacciones', hint: 'Mensajes nuevos que no estás viendo y tus reacciones', sample: 'message' },
  { id: 'playlist', title: 'Playlist', hint: 'Añadir, saltar, volver, guardar y quitar canciones', sample: 'next' },
  { id: 'whiteboard', title: 'Pizarrón', hint: 'Pizarrón vaciado, exportar imagen y quién llega', sample: 'boardCleared' },
  { id: 'system', title: 'Sistema', hint: 'Errores, conexión perdida o recuperada, copiar y subir', sample: 'error' },
];

/** "Sonidos" tab of the settings: applies at once (no save button), like the sticker volume. */
export function SoundSettingsPanel() {
  const prefs = useSyncExternalStore(subscribeFeedbackPrefs, getFeedbackPrefs, getFeedbackPrefs);

  return (
    <div className="modal-form sound-settings">
      <p className="sound-settings-intro">
        Efectos de la app con estética de casete. Los cambios se aplican al momento y no afectan a las voces
        ni a los sonidos de las pegatinas.
      </p>

      <div className="field-label sound-volume">
        <span>Volumen de efectos</span>
        <VolumeSlider
          label="Volumen de efectos"
          value={prefs.volume}
          showValue
          onChange={(volume) => setFeedbackPrefs({ ...prefs, volume })}
        />
      </div>

      <label className="settings-toggle-row">
        <div>
          <strong>No molestar</strong>
          <small>Calla todo salvo la llamada entrante y tus propios errores</small>
        </div>
        <input
          type="checkbox"
          role="switch"
          className="ui-switch"
          checked={prefs.doNotDisturb}
          onChange={(e) => setFeedbackPrefs({ ...prefs, doNotDisturb: e.target.checked })}
        />
      </label>

      <MentionNoticesRow />

      <div role="group" aria-label="Sonidos por categoría" className="sound-categories">
        {CATEGORY_ROWS.map((row) => (
          <div key={row.id} className="settings-toggle-row sound-category-row">
            <label className="sound-category-label">
              <div>
                <strong>{row.title}</strong>
                <small id={`sound-cat-${row.id}`}>{row.hint}</small>
              </div>
              <input
                type="checkbox"
                role="switch"
                className="ui-switch"
                checked={prefs.categories[row.id]}
                aria-describedby={`sound-cat-${row.id}`}
                onChange={(e) =>
                  setFeedbackPrefs({ ...prefs, categories: { ...prefs.categories, [row.id]: e.target.checked } })
                }
              />
            </label>
            <button
              type="button"
              className="icon-btn-sm"
              aria-label={`Probar sonido: ${row.title}`}
              disabled={prefs.volume <= 0}
              onClick={() => feedback(row.sample, { force: true })}
            >
              <Play size={14} />
            </button>
          </div>
        ))}
      </div>

      <label className="settings-toggle-row">
        <div>
          <strong>Clic en los botones</strong>
          <small>Una tecla de casete suave al pulsar botones (dentro de Sistema)</small>
        </div>
        <input
          type="checkbox"
          role="switch"
          className="ui-switch"
          checked={prefs.buttonClicks}
          onChange={(e) => setFeedbackPrefs({ ...prefs, buttonClicks: e.target.checked })}
        />
      </label>

      <small className="sound-settings-note">
        Con la pestaña en segundo plano solo suenan la voz, los mensajes, la llamada y la conexión.
      </small>
    </div>
  );
}

const NOTICE_HINT: Record<Exclude<NoticeState, 'unsupported'>, string> = {
  on: 'Un aviso del sistema cuando te mencionan, te responden o avisan a todos con la app en segundo plano',
  off: 'Desactivados',
  ask: 'Actívalo para que el navegador te pida permiso',
  blocked: 'El navegador los tiene bloqueados para esta web: permítelos en la configuración del sitio',
};

/** System notices for mentions (desktop and browser; Android uses its own pushes). */
function MentionNoticesRow() {
  const state = useMentionNoticeState();
  if (state === 'unsupported') return null;
  return (
    <label className="settings-toggle-row">
      <div>
        <strong>Avisos de menciones</strong>
        <small>{NOTICE_HINT[state]}. Respetan «No molestar»</small>
      </div>
      <input
        type="checkbox"
        role="switch"
        className="ui-switch"
        checked={state === 'on'}
        disabled={state === 'blocked'}
        onChange={(e) => void setMentionNotices(e.target.checked)}
      />
    </label>
  );
}
