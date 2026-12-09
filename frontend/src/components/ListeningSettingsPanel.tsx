import { VolumeSlider } from './ui/VolumeSlider.js';
import { updateListeningPrefs, useListeningPrefs } from '../utils/listeningPrefs.js';
import { DUCK_DB } from '../utils/playlistDucking.js';
import { isBoosted, VOICE_SLIDER_MAX } from '../utils/volumeCurve.js';

/**
 * "Escucha" block of Settings › Audio: call master volume (up to 200 %), voice leveling and
 * playlist ducking. Applies at once, independent of the "Aplicar audio" button.
 */
export function ListeningSettingsPanel() {
  const prefs = useListeningPrefs();
  const boosted = isBoosted(prefs.voiceMaster);

  return (
    <fieldset className="listening-settings" aria-label="Escucha">
      <div className="field-label">
        <span>Volumen general de la llamada</span>
        <VolumeSlider
          label="Volumen general de la llamada"
          value={prefs.voiceMaster}
          max={VOICE_SLIDER_MAX}
          showValue
          onChange={(voiceMaster) => updateListeningPrefs({ voiceMaster })}
        />
        <p className={`listening-settings-hint${boosted ? ' is-boosted' : ''}`}>
          {boosted
            ? 'Por encima del 100 % se amplifica: un limitador evita que sature, pero puede sonar más comprimido.'
            : 'Voces y audio de las transmisiones. Cada persona tiene además su propio volumen (hasta 200 %). Se aplica al momento.'}
        </p>
      </div>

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
          <strong>Bajar la playlist cuando alguien habla</strong>
          <small>La música baja {Math.abs(DUCK_DB)} dB mientras otra persona habla y vuelve sola</small>
        </div>
        <input
          type="checkbox"
          role="switch"
          className="ui-switch"
          checked={prefs.duckPlaylist}
          onChange={(e) => updateListeningPrefs({ duckPlaylist: e.target.checked })}
        />
      </label>
    </fieldset>
  );
}
