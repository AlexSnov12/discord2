import type { ChangeEvent } from 'react';
import type { StickerInfo } from '../types/discord.js';
import { STICKER_PREVIEW as PREVIEW, takeFile, useStickerDraft } from '../utils/useStickerDraft.js';

export { SOUND_MAX_BYTES, SOUND_MAX_SEC } from '../utils/useStickerDraft.js';

interface StickerCreatorProps {
  onCreated: (sticker: StickerInfo) => void;
  onCancel: () => void;
}

/** Create a personal sticker: pick an image, fit it to a square (512x512 WebP), optional sound, name. */
export function StickerCreator({ onCreated, onCancel }: StickerCreatorProps) {
  const draft = useStickerDraft();
  const { image, animated, fit, setFit, sound, name, setName, error, busy, canvasRef } = draft;
  const pickImage = (e: ChangeEvent<HTMLInputElement>) => draft.pickImage(takeFile(e));
  const pickSound = (e: ChangeEvent<HTMLInputElement>) => draft.pickSound(takeFile(e));
  const save = async () => {
    const created = await draft.save();
    if (created) onCreated(created);
  };

  const setNum = (key: 'zoom' | 'offsetX' | 'offsetY') => (e: ChangeEvent<HTMLInputElement>) =>
    setFit((f) => ({ ...f, [key]: Number(e.target.value) }));

  return (
    <div className="sticker-creator" role="group" aria-label="Crear sticker">
      <div className="sticker-creator-row">
        <label className="btn-ghost btn-sm">
          {image || animated ? 'Cambiar imagen' : 'Elegir imagen'}
          <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden onChange={(e) => void pickImage(e)} />
        </label>
        <label className="btn-ghost btn-sm">
          {sound ? 'Cambiar sonido' : 'Añadir sonido'}
          <input type="file" accept=".mp3,.ogg,.opus,.m4a,audio/*" hidden onChange={pickSound} />
        </label>
        {sound && (
          <button type="button" className="btn-ghost btn-sm" onClick={draft.clearSound}>
            Quitar sonido
          </button>
        )}
      </div>
      <p className="sticker-creator-hint">
        Imagen png, jpg, webp o gif (los WebP animados se guardan animados) · sonido opcional mp3/ogg/opus/m4a, ≤10 s, ≤300 KB
      </p>
      {animated && (
        <div className="sticker-creator-editor">
          <img src={animated.url} className="sticker-creator-preview" width={PREVIEW} height={PREVIEW} alt="Vista previa" aria-label="Vista previa" />
          <p className="sticker-creator-hint">Sticker animado: se guarda tal cual, sin recortar.</p>
        </div>
      )}
      {image && (
        <div className="sticker-creator-editor">
          <canvas ref={canvasRef} className="sticker-creator-preview" width={PREVIEW} height={PREVIEW} aria-label="Vista previa" />
          <div className="sticker-creator-controls">
            <div className="sticker-creator-row">
              <button type="button" className={`btn-ghost btn-sm ${fit.mode === 'cover' ? 'active' : ''}`} aria-pressed={fit.mode === 'cover'} onClick={() => setFit((f) => ({ ...f, mode: 'cover' }))}>
                Recortar
              </button>
              <button type="button" className={`btn-ghost btn-sm ${fit.mode === 'contain' ? 'active' : ''}`} aria-pressed={fit.mode === 'contain'} onClick={() => setFit((f) => ({ ...f, mode: 'contain' }))}>
                Encajar
              </button>
            </div>
            {fit.mode === 'cover' && (
              <div className="sticker-creator-sliders">
                <label>Zoom <input type="range" min={1} max={3} step={0.05} value={fit.zoom} onChange={setNum('zoom')} aria-label="Zoom" /></label>
                <label>Horizontal <input type="range" min={-1} max={1} step={0.05} value={fit.offsetX} onChange={setNum('offsetX')} aria-label="Posición horizontal" /></label>
                <label>Vertical <input type="range" min={-1} max={1} step={0.05} value={fit.offsetY} onChange={setNum('offsetY')} aria-label="Posición vertical" /></label>
              </div>
            )}
          </div>
        </div>
      )}
      {sound && <audio controls src={sound.url} aria-label="Vista previa del sonido" />}
      <input
        className="sticker-search"
        placeholder="Nombre del sticker"
        aria-label="Nombre del sticker"
        maxLength={40}
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      {error && (
        <div className="alert-banner" role="alert">
          {error}
        </div>
      )}
      <div className="sticker-creator-row">
        <button type="button" className="btn-primary btn-sm" disabled={(!image && !animated) || busy} onClick={() => void save()}>
          {busy ? 'Guardando…' : 'Guardar sticker'}
        </button>
        <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={onCancel}>
          Cancelar
        </button>
      </div>
    </div>
  );
}
