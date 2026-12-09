import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { api } from '../api/client.js';
import type { StickerInfo } from '../types/discord.js';
import {
  ANIMATED_MAX_BYTES,
  DEFAULT_FIT,
  STICKER_SIZE,
  drawFitted,
  loadImageFile,
  readAnimatedWebp,
  renderStickerBlob,
  type FitOptions,
  type LoadedImage,
} from '../utils/stickerImage.js';

export const SOUND_MAX_BYTES = 300 * 1024;
export const SOUND_MAX_SEC = 10;
const SOUND_PATTERN = /\.(mp3|ogg|opus|m4a)$/i;
const PREVIEW = 192;

interface StickerCreatorProps {
  onCreated: (sticker: StickerInfo) => void;
  onCancel: () => void;
}

/** Create a personal sticker: pick an image, fit it to a square (512x512 WebP), optional sound, name. */
export function StickerCreator({ onCreated, onCancel }: StickerCreatorProps) {
  const [image, setImage] = useState<LoadedImage | null>(null);
  /** An animated WebP that already fits: uploaded as-is, without crop controls. */
  const [animated, setAnimated] = useState<{ file: File; url: string } | null>(null);
  const [fit, setFit] = useState<FitOptions>(DEFAULT_FIT);
  const [sound, setSound] = useState<{ file: File; url: string } | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(
    () => () => {
      if (image) URL.revokeObjectURL(image.url);
    },
    [image],
  );
  useEffect(
    () => () => {
      if (animated) URL.revokeObjectURL(animated.url);
    },
    [animated],
  );
  useEffect(
    () => () => {
      if (sound) URL.revokeObjectURL(sound.url);
    },
    [sound],
  );

  useEffect(() => {
    const ctx = canvasRef.current?.getContext?.('2d');
    if (!image || !ctx) return;
    drawFitted(ctx, image.img, image.width, image.height, PREVIEW, fit);
  }, [image, fit]);

  const pickImage = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    try {
      const anim = await readAnimatedWebp(file);
      if (anim) {
        if (anim.width > STICKER_SIZE || anim.height > STICKER_SIZE) {
          throw new Error(`El sticker animado debe medir como máximo ${STICKER_SIZE}×${STICKER_SIZE}`);
        }
        if (file.size > ANIMATED_MAX_BYTES) throw new Error('El sticker animado pesa demasiado (máx. 500 KB)');
        setImage(null);
        setAnimated({ file, url: URL.createObjectURL(file) });
        setName((n) => n || file.name.replace(/\.[^.]+$/, '').slice(0, 40));
        return;
      }
      const loaded = await loadImageFile(file);
      setAnimated(null);
      setImage(loaded);
      setFit(DEFAULT_FIT);
      setName((n) => n || file.name.replace(/\.[^.]+$/, '').slice(0, 40));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo leer la imagen');
    }
  };

  const pickSound = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    if (!SOUND_PATTERN.test(file.name)) return setError('El sonido debe ser mp3, ogg, opus o m4a');
    if (file.size > SOUND_MAX_BYTES) return setError('El sonido pesa demasiado (máx. 300 KB)');
    const url = URL.createObjectURL(file);
    const probe = new Audio();
    probe.preload = 'metadata';
    probe.onloadedmetadata = () => {
      if (Number.isFinite(probe.duration) && probe.duration > SOUND_MAX_SEC) {
        URL.revokeObjectURL(url);
        setError(`El sonido dura más de ${SOUND_MAX_SEC} s`);
      } else {
        setSound({ file, url });
      }
    };
    probe.onerror = () => {
      URL.revokeObjectURL(url);
      setError('No se pudo leer el sonido');
    };
    probe.src = url;
  };

  const save = async () => {
    if (!image && !animated) return;
    setBusy(true);
    setError(null);
    let created: StickerInfo | null = null;
    try {
      const blob = animated
        ? animated.file
        : await renderStickerBlob(image!.img, image!.width, image!.height, fit, 500 * 1024);
      created = await api.createPersonalSticker(blob, name.trim() || 'Sticker');
      if (sound) {
        const { soundMs } = await api.putStickerSound(created.id, sound.file);
        created = { ...created, hasSound: true, soundMs };
      }
      onCreated(created);
    } catch (err) {
      // Do not leave a half-made sticker (image saved but sound rejected).
      if (created) await api.deleteSticker(created.id).catch(() => undefined);
      setError(err instanceof Error ? err.message : 'No se pudo crear el sticker');
      setBusy(false);
    }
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
          <button type="button" className="btn-ghost btn-sm" onClick={() => setSound(null)}>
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
