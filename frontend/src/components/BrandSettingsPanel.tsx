import { useState, type FormEvent } from 'react';
import { api } from '../api/client.js';
import {
  BRAND_TAGLINE_MAX,
  BRAND_WORD_MAX,
  brandDocumentTitle,
  brandName,
  setBrand,
  useBrand,
} from '../utils/brand.js';
import { feedback } from '../utils/feedback.js';
import { BrandMark } from './ui/BrandMark.js';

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
            aria-describedby="brand-word-hint"
            disabled={saving}
          />
        </span>
        <small id="brand-word-hint" className="brand-hint">
          Hasta {BRAND_WORD_MAX} caracteres: letras, números, espacios y . - ' &amp;
        </small>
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
          aria-describedby="brand-tagline-hint"
          disabled={saving}
        />
        <small id="brand-tagline-hint" className="brand-hint">
          Opcional, hasta {BRAND_TAGLINE_MAX} caracteres.
        </small>
      </label>

      <div className="brand-preview" aria-label="Vista previa">
        <span className="brand-preview-label">Vista previa</span>
        <div className="server-title">
          <BrandMark size={34} />
          <div className="server-title-text">
            <span data-testid="brand-preview-name">{brandName(preview)}</span>
            {preview.tagline && <small className="server-subtitle">{preview.tagline}</small>}
          </div>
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
