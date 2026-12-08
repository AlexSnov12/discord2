import { useState, type FormEvent } from 'react';
import { api } from '../api/client.js';
import {
  BRAND_TAGLINE_MAX,
  BRAND_WORD_MAX,
  brandDocumentTitle,
  brandNameSize,
  setBrand,
  useBrand,
} from '../utils/brand.js';
import { feedback } from '../utils/feedback.js';
import { BrandTitle } from './ui/BrandTitle.js';

/** «12/24» counter; turns to the warning colour near the limit. */
function CharCount({ value, max, id }: { value: string; max: number; id: string }) {
  const used = [...value.trim().replace(/\s+/g, ' ')].length;
  const near = used >= max - 3;
  return (
    <small id={id} className={`brand-count${near ? ' is-near' : ''}`} aria-label={`${used} de ${max} caracteres`}>
      {used}/{max}
    </small>
  );
}

/**
 * «Servidor» tab of the settings (admin only): the visible name «Yo y los X» and the tagline.
 * Saving broadcasts the change to every connected client through the WebSocket hub.
 */
export function BrandSettingsPanel() {
  const brand = useBrand();
  const [word, setWord] = useState(brand.word);
  const [tagline, setTagline] = useState(brand.tagline);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const preview = { word: word.trim().replace(/\s+/g, ' ') || brand.word, tagline: tagline.trim().replace(/\s+/g, ' ') };
  const dirty = preview.word !== brand.word || preview.tagline !== brand.tagline;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!word.trim()) {
      setError('Escribe la palabra que va detrás de «Yo y los».');
      return;
    }
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const next = await api.updateBrand({ word, tagline });
      setBrand(next);
      setWord(next.word);
      setTagline(next.tagline);
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo guardar el nombre');
      feedback('error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="modal-form brand-settings" onSubmit={(e) => void handleSubmit(e)}>
      <p className="sound-settings-intro">
        El nombre y el subtítulo que ve todo el mundo en la barra lateral, el inicio de sesión y el título de la
        ventana. Al guardar se actualiza al momento para quien esté conectado.
      </p>

      <label className="field-label">
        <span>
          Nombre visible: «Yo y los…»
        </span>
        <span className="brand-word-row">
          <span className="brand-word-prefix" aria-hidden="true">
            Yo y los
          </span>
          <input
            type="text"
            value={word}
            onChange={(e) => {
              setWord(e.target.value);
              setSaved(false);
              setError(null);
            }}
            maxLength={BRAND_WORD_MAX}
            placeholder="Panas"
            aria-label="Palabra que sigue a «Yo y los»"
            aria-describedby="brand-word-hint brand-word-count"
            disabled={saving}
          />
        </span>
        <span className="brand-hint-row">
          <small id="brand-word-hint" className="brand-hint">
            Letras, números, espacios y . - ' &amp;
          </small>
          <CharCount value={word} max={BRAND_WORD_MAX} id="brand-word-count" />
        </span>
      </label>

      <label className="field-label">
        Subtítulo
        <input
          type="text"
          value={tagline}
          onChange={(e) => {
            setTagline(e.target.value);
            setSaved(false);
            setError(null);
          }}
          maxLength={BRAND_TAGLINE_MAX}
          placeholder="Esta vez es personal"
          aria-describedby="brand-tagline-hint brand-tagline-count"
          disabled={saving}
        />
        <span className="brand-hint-row">
          <small id="brand-tagline-hint" className="brand-hint">
            Opcional.
          </small>
          <CharCount value={tagline} max={BRAND_TAGLINE_MAX} id="brand-tagline-count" />
        </span>
      </label>

      <div className="brand-preview" aria-label="Vista previa">
        <span className="brand-preview-label">Vista previa</span>
        {/* Mismo ancho que la barra lateral, para ver si el nombre cabe. */}
        <div className="brand-preview-sidebar" data-testid="brand-preview">
          <BrandTitle brand={preview} />
          <span className={`ws-pill ws-connected${brandNameSize(preview) !== 's' ? ' ws-pill-compact' : ''}`}>
            <span className="ws-pill-text">En línea</span>
          </span>
        </div>
        <span className="brand-preview-window">{brandDocumentTitle(preview)}</span>
      </div>

      {error && (
        <div className="alert-banner" role="alert">
          {error}
        </div>
      )}
      {saved && !dirty && (
        <div className="brand-saved" role="status">
          Guardado. Ya lo ve todo el mundo.
        </div>
      )}

      <div className="modal-actions">
        <button type="submit" className="btn-primary" disabled={saving || !dirty}>
          {saving ? 'Guardando...' : 'Guardar nombre'}
        </button>
      </div>
    </form>
  );
}
