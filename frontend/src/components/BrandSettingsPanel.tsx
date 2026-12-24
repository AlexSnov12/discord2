import { useState, type FormEvent } from 'react';
import { api } from '../api/client.js';
import { BRAND_TAGLINE_MAX, DOCUMENT_TITLE, setBrand, useBrand } from '../utils/brand.js';
import { feedback } from '../utils/feedback.js';
import { BrandTitle } from './ui/BrandTitle.js';

/** «12/60» counter; turns to the warning colour near the limit. */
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
 * «Servidor» tab of the settings (admin only): the tagline under «Concord» (the name itself is fixed).
 * Saving broadcasts the change to every connected client through the WebSocket hub.
 */
export function BrandSettingsPanel() {
  const brand = useBrand();
  const [tagline, setTagline] = useState(brand.tagline);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const preview = { tagline: tagline.trim().replace(/\s+/g, ' ') };
  const dirty = preview.tagline !== brand.tagline;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const next = await api.updateBrand({ tagline });
      setBrand(next);
      setTagline(next.tagline);
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo guardar el subtítulo');
      feedback('error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="modal-form brand-settings" onSubmit={(e) => void handleSubmit(e)}>
      <p className="sound-settings-intro">
        El subtítulo que ve todo el mundo bajo «Concord» en la barra lateral y en el inicio de sesión. Al guardar
        se actualiza al momento para quien esté conectado.
      </p>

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
        {/* Mismo ancho que la barra lateral, para ver si el subtítulo cabe. */}
        <div className="brand-preview-sidebar" data-testid="brand-preview">
          <BrandTitle brand={preview} />
          <span className="ws-pill ws-connected">
            <span className="ws-pill-text">En línea</span>
          </span>
        </div>
        <span className="brand-preview-window">{DOCUMENT_TITLE}</span>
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
          {saving ? 'Guardando...' : 'Guardar subtítulo'}
        </button>
      </div>
    </form>
  );
}
