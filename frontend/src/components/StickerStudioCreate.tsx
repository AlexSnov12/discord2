import { useCallback, useEffect, useState, type ChangeEvent, type DragEvent } from 'react';
import { ClipboardPaste, Film, ImagePlus, Link2, Music, Plus, Save } from 'lucide-react';
import { api } from '../api/client.js';
import type { StickerInfo } from '../types/discord.js';
import {
  canReadClipboard,
  isAnimatedGif,
  isTextTarget,
  pastedFile,
  pastedUrl,
  readClipboard,
  STICKER_IMAGE_TYPES,
} from '../utils/clipboardMedia.js';
import { SOUND_MAX_SEC, STICKER_PREVIEW, takeFile, useStickerDraft } from '../utils/useStickerDraft.js';
import { StickerThumb } from './StickerCell.js';
import { StickerStudioVideo } from './StickerStudioVideo.js';

type Source = 'image' | 'video' | 'link';
const SOURCES: Array<{ id: Source; label: string; icon: typeof Film }> = [
  { id: 'image', label: 'Imagen', icon: ImagePlus },
  { id: 'video', label: 'Vídeo', icon: Film },
  { id: 'link', label: 'Enlace', icon: Link2 },
];

interface StickerStudioCreateProps {
  /** Called once the sticker (and its sound) is saved. */
  onCreated: (sticker: StickerInfo) => void;
  /** "Añadir a un pack…" after saving. */
  onAddToPack: (sticker: StickerInfo) => void;
  /** Set while making a sticker for the pack being edited: saving goes back to it. */
  forPack?: string | null;
}

/**
 * "Crear" tab: the same options as the picker's creator (image, square fit, optional sound, name),
 * laid out as four visible steps instead of one compact column.
 */
export function StickerStudioCreate({ onCreated, onAddToPack, forPack }: StickerStudioCreateProps) {
  const draft = useStickerDraft();
  const { image, animated, fit, setFit, sound, name, setName, error, busy, canvasRef, hasImage } = draft;
  const [created, setCreated] = useState<StickerInfo | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [source, setSource] = useState<Source>('image');
  /** Video options, when the server has ffmpeg. */
  const [video, setVideo] = useState<{ maxSec: number; maxUploadBytes: number } | null>(null);
  const [clipMs, setClipMs] = useState<number | null>(null);
  /** A pasted video or animated GIF, handed to the "Vídeo" step. */
  const [pastedVideo, setPastedVideo] = useState<File | null>(null);
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api
      .getVideoStickerStatus()
      .then((st) => alive && st.available && setVideo({ maxSec: st.maxSec, maxUploadBytes: st.maxUploadBytes }))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const save = async () => {
    const sticker = await draft.save();
    if (!sticker) return;
    onCreated(sticker);
    if (!forPack) setCreated(sticker);
  };

  const again = () => {
    draft.reset();
    setClipMs(null);
    setCreated(null);
  };

  const onDrop = (e: DragEvent<HTMLElement>) => {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      setClipMs(null);
      void draft.pickImage(file);
    }
  };

  /** Pasted media: images go to the image step; videos and animated GIFs to "Vídeo" when available. */
  const takePasted = useCallback(
    async (file: File) => {
      setPasteNotice(null);
      const moving = file.type.startsWith('video/') || (await isAnimatedGif(file));
      if (moving && video) {
        setPastedVideo(file);
        setSource('video');
        return;
      }
      if (file.type.startsWith('video/')) {
        setPasteNotice('Has pegado un vídeo, pero este servidor no convierte vídeos. Pega una imagen.');
        return;
      }
      setSource('image');
      setClipMs(null);
      void draft.pickImage(file);
    },
    [video, draft.pickImage],
  );

  const acceptPaste = (type: string) => STICKER_IMAGE_TYPES.includes(type) || type.startsWith('video/');
  const LINK_NOTICE = 'Has copiado un enlace, no la imagen. Copia la imagen en sí, o usa «Enlace» para un vídeo.';

  // Ctrl+V anywhere in the Crear tab while the image step is shown (not while typing in a field).
  useEffect(() => {
    if (created || source !== 'image') return;
    const onPaste = (e: ClipboardEvent) => {
      if (isTextTarget(e.target)) return;
      const file = pastedFile(e.clipboardData, acceptPaste);
      if (file) {
        e.preventDefault();
        void takePasted(file);
        return;
      }
      if (pastedUrl(e.clipboardData?.getData('text/plain'))) {
        e.preventDefault();
        setPasteNotice(LINK_NOTICE);
      }
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [created, source, takePasted]);

  const pasteButton = async () => {
    setPasteNotice(null);
    try {
      const got = await readClipboard(acceptPaste);
      if (got.kind === 'file') await takePasted(got.file);
      else if (got.kind === 'url') setPasteNotice(LINK_NOTICE);
      else setPasteNotice('No hay ninguna imagen en el portapapeles. Copia una imagen (png, jpg, webp o gif) y vuelve a probar.');
    } catch {
      setPasteNotice('El navegador no dejó leer el portapapeles. Pulsa Ctrl+V aquí, o elige el archivo.');
    }
  };

  const setNum = (key: 'zoom' | 'offsetX' | 'offsetY') => (e: ChangeEvent<HTMLInputElement>) =>
    setFit((f) => ({ ...f, [key]: Number(e.target.value) }));

  if (created) {
    return (
      <div className="studio-card studio-done" role="status">
        <span className="studio-done-thumb">
          <StickerThumb sticker={created} />
        </span>
        <div className="studio-done-text">
          <h3 className="studio-heading">Sticker creado</h3>
          <p className="studio-hint">«{created.name ?? 'Sticker'}» ya está en la galería y en «Mis stickers».</p>
          <div className="studio-row">
            <button type="button" className="btn-primary btn-sm" onClick={again}>
              <Plus size={14} /> Crear otro
            </button>
            <button type="button" className="btn-ghost btn-sm" onClick={() => onAddToPack(created)}>
              Añadir a un pack…
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="studio-create">
      <p className="studio-hint">
        {forPack ? `Al guardarlo se añade al pack «${forPack}». ` : ''}
        Los stickers que crees los verá todo el servidor en la galería, y cualquiera podrá guardarlos en favoritos.
      </p>
      <ol className="studio-steps">
        <li className={`studio-card studio-step${source !== 'image' ? ' studio-step-wide' : ''}`}>
          <h3 className="studio-heading">
            <span className="studio-step-num">1</span> {source === 'image' ? 'Imagen' : source === 'video' ? 'Vídeo' : 'Enlace'}
          </h3>
          {video && (
            <div className="btn-group" role="group" aria-label="De dónde sale el sticker">
              {SOURCES.map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  className={`btn-ghost btn-sm ${source === id ? 'active' : ''}`}
                  aria-pressed={source === id}
                  onClick={() => {
                    setSource(id);
                    setPastedVideo(null);
                    setPasteNotice(null);
                  }}
                >
                  <Icon size={14} aria-hidden="true" /> {label}
                </button>
              ))}
            </div>
          )}
          {source === 'image' ? (
            <>
              <label
                className={`studio-dropzone${dragOver ? ' is-over' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={onDrop}
              >
                <ImagePlus size={22} aria-hidden="true" />
                <span>{hasImage ? 'Cambiar imagen' : 'Elegir imagen'}</span>
                <small>o arrástrala aquí, o pégala con Ctrl+V</small>
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  className="sr-only"
                  aria-label={hasImage ? 'Cambiar imagen' : 'Elegir imagen'}
                  onChange={(e) => {
                    setClipMs(null);
                    void draft.pickImage(takeFile(e));
                  }}
                />
              </label>
              {canReadClipboard() && (
                <button type="button" className="btn-ghost btn-sm" onClick={() => void pasteButton()}>
                  <ClipboardPaste size={14} aria-hidden="true" /> Pegar del portapapeles
                </button>
              )}
              <p className="studio-hint">png, jpg, webp o gif. Los WebP animados se guardan animados.</p>
            </>
          ) : (
            <StickerStudioVideo
              key={`${source}-${pastedVideo ? pastedVideo.name + pastedVideo.size : ''}`}
              mode={source}
              initialFile={source === 'video' ? pastedVideo : null}
              maxSec={video!.maxSec}
              maxUploadBytes={video!.maxUploadBytes}
              onClip={(clip, base) => {
                draft.applyClip(clip, base);
                setClipMs(clip.durationMs);
              }}
            />
          )}
          {pasteNotice && (
            <p className="studio-hint studio-notice" role="status">
              {pasteNotice}
            </p>
          )}
        </li>

        <li className="studio-card studio-step">
          <h3 className="studio-heading">
            <span className="studio-step-num">2</span> Ajustar
          </h3>
          {!hasImage && <p className="studio-hint">Elige una imagen para ver la vista previa.</p>}
          {animated && (
            <>
              <img
                src={animated.url}
                className="sticker-creator-preview"
                width={STICKER_PREVIEW}
                height={STICKER_PREVIEW}
                alt="Vista previa"
              />
              <p className="studio-hint">
                {clipMs !== null
                  ? `Sticker animado sacado del vídeo (${(clipMs / 1000).toFixed(1)} s${sound ? ', con su sonido' : ', sin sonido'}).`
                  : 'Sticker animado: se guarda tal cual, sin recortar.'}
              </p>
            </>
          )}
          {image && (
            <div className="sticker-creator-editor">
              <canvas
                ref={canvasRef}
                className="sticker-creator-preview"
                width={STICKER_PREVIEW}
                height={STICKER_PREVIEW}
                aria-label="Vista previa"
              />
              <div className="sticker-creator-controls">
                <div className="btn-group" role="group" aria-label="Encuadre">
                  <button
                    type="button"
                    className={`btn-ghost btn-sm ${fit.mode === 'cover' ? 'active' : ''}`}
                    aria-pressed={fit.mode === 'cover'}
                    onClick={() => setFit((f) => ({ ...f, mode: 'cover' }))}
                  >
                    Recortar
                  </button>
                  <button
                    type="button"
                    className={`btn-ghost btn-sm ${fit.mode === 'contain' ? 'active' : ''}`}
                    aria-pressed={fit.mode === 'contain'}
                    onClick={() => setFit((f) => ({ ...f, mode: 'contain' }))}
                  >
                    Encajar
                  </button>
                </div>
                {fit.mode === 'cover' && (
                  <div className="sticker-creator-sliders">
                    <label>
                      Zoom <input type="range" min={1} max={3} step={0.05} value={fit.zoom} onChange={setNum('zoom')} aria-label="Zoom" />
                    </label>
                    <label>
                      Horizontal{' '}
                      <input
                        type="range"
                        min={-1}
                        max={1}
                        step={0.05}
                        value={fit.offsetX}
                        onChange={setNum('offsetX')}
                        aria-label="Posición horizontal"
                      />
                    </label>
                    <label>
                      Vertical{' '}
                      <input
                        type="range"
                        min={-1}
                        max={1}
                        step={0.05}
                        value={fit.offsetY}
                        onChange={setNum('offsetY')}
                        aria-label="Posición vertical"
                      />
                    </label>
                  </div>
                )}
              </div>
            </div>
          )}
        </li>

        <li className="studio-card studio-step">
          <h3 className="studio-heading">
            <span className="studio-step-num">3</span> Sonido <small>(opcional)</small>
          </h3>
          <div className="studio-row">
            <label className="btn-ghost btn-sm">
              <Music size={14} aria-hidden="true" /> {sound ? 'Cambiar sonido' : 'Añadir sonido'}
              <input type="file" accept=".mp3,.ogg,.opus,.m4a,audio/*" className="sr-only" onChange={(e) => draft.pickSound(takeFile(e))} />
            </label>
            {sound && (
              <button type="button" className="btn-ghost btn-sm" onClick={draft.clearSound}>
                Quitar sonido
              </button>
            )}
          </div>
          {sound && <audio controls src={sound.url} aria-label="Vista previa del sonido" />}
          <p className="studio-hint">mp3, ogg, opus o m4a; hasta {SOUND_MAX_SEC} s y 300 KB. Suena al enviarlo.</p>
        </li>

        <li className="studio-card studio-step">
          <h3 className="studio-heading">
            <span className="studio-step-num">4</span> Nombre
          </h3>
          <input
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
          <button type="button" className="btn-primary" disabled={!hasImage || busy} onClick={() => void save()}>
            <Save size={15} /> {busy ? 'Guardando…' : 'Guardar sticker'}
          </button>
        </li>
      </ol>
    </div>
  );
}
