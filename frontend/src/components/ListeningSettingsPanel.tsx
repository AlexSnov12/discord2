import { AudioMixerPanel } from './AudioMixerPanel.js';
import { updateListeningPrefs, useListeningPrefs } from '../utils/listeningPrefs.js';
import { DUCK_DB } from '../utils/playlistDucking.js';

/**
 * "Mezcla" block of Settings › Audio: one fader per source (voices, streams, playlist, effects,
 * stickers) and your microphone's gain and level, plus voice leveling and ducking. Applies at
 * once, independent of the "Aplicar audio" button.
 */
export function ListeningSettingsPanel() {
  const prefs = useListeningPrefs();

  return (
    <fieldset className="listening-settings" aria-label="Mezcla de audio">
      <AudioMixerPanel />

      <label className="settings-toggle-row">
        <div>
          <strong>Igualar volumen de voces</strong>
          <small>Sube a quien se oye bajo y modera a quien habla muy fuerte</small>
        </div>
        <input
          type="checkbox"
          role="switch"
          className="ui-switch"
          checked={prefs.levelVoices}
          onChange={(e) => updateListeningPrefs({ levelVoices: e.target.checked })}
        />
      </label>

      <label className="settings-toggle-row">
        <div>
          <strong>Bajar la música y las transmisiones cuando alguien habla</strong>
          <small>
            La playlist y el audio de las pantallas compartidas bajan {Math.abs(DUCK_DB)} dB mientras otra
            persona habla y vuelven solos
          </small>
        </div>
        <input
          type="checkbox"
          role="switch"
          className="ui-switch"
          checked={prefs.duckMedia}
          onChange={(e) => updateListeningPrefs({ duckMedia: e.target.checked })}
        />
      </label>
    </fieldset>
  );
}
