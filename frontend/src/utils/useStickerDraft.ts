import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import { api } from '../api/client.js';
import type { StickerInfo, VideoStickerClip } from '../types/discord.js';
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
} from './stickerImage.js';

export const SOUND_MAX_BYTES = 300 * 1024;
export const SOUND_MAX_SEC = 10;
const SOUND_PATTERN = /\.(mp3|ogg|opus|m4a)$/i;
/** Side of the square preview canvas, in CSS pixels. */
export const STICKER_PREVIEW = 192;

/** Takes the file out of an <input type="file"> change and clears it, so the same file can be picked again. */
export const takeFile = (e: ChangeEvent<HTMLInputElement>): File | null => {
  const file = e.target.files?.[0] ?? null;
  e.target.value = '';
  return file;
};

/**
 * State and steps of a personal sticker being made: image (or an animated WebP kept as is),
 * square fit, optional sound and name, and saving (image, then sound; a half-made sticker is
 * deleted if the sound is rejected). Shared by the picker's creator and the Stickers activity.
 */
export function useStickerDraft() {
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
    drawFitted(ctx, image.img, image.width, image.height, STICKER_PREVIEW, fit);
  }, [image, fit]);

  const pickImage = useCallback(async (file: File | null) => {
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
  }, []);

  const pickSound = useCallback((file: File | null) => {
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
  }, []);

  /** Saves the sticker; resolves to it, or null when it failed (the error is in `error`). */
  const save = useCallback(async (): Promise<StickerInfo | null> => {
    if (!image && !animated) return null;
    setBusy(true);
    setError(null);
    let created: StickerInfo | null = null;
    try {
      const blob = animated ? animated.file : await renderStickerBlob(image!.img, image!.width, image!.height, fit, 500 * 1024);
      created = await api.createPersonalSticker(blob, name.trim() || 'Sticker');
      if (sound) {
        const { soundMs } = await api.putStickerSound(created.id, sound.file);
        created = { ...created, hasSound: true, soundMs };
      }
      setBusy(false);
      return created;
    } catch (err) {
      // Do not leave a half-made sticker (image saved but sound rejected).
      if (created) await api.deleteSticker(created.id).catch(() => undefined);
      setError(err instanceof Error ? err.message : 'No se pudo crear el sticker');
      setBusy(false);
      return null;
    }
  }, [image, animated, fit, name, sound]);

  /** Uses a clip converted by the server: its animated WebP, and its sound when it has one. */
  const applyClip = useCallback((clip: VideoStickerClip, baseName: string) => {
    const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const image = new File([bytes(clip.image)], 'video.webp', { type: 'image/webp' });
    setImage(null);
    setFit(DEFAULT_FIT);
    setAnimated({ file: image, url: URL.createObjectURL(image) });
    if (clip.sound) {
      const audio = new File([bytes(clip.sound)], 'video.ogg', { type: 'audio/ogg' });
      setSound({ file: audio, url: URL.createObjectURL(audio) });
    } else {
      setSound(null);
    }
    setName((n) => n || baseName.replace(/\.[^.]+$/, '').slice(0, 40));
    setError(null);
  }, []);

  /** Back to an empty draft, to make another one. */
  const reset = useCallback(() => {
    setImage(null);
    setAnimated(null);
    setSound(null);
    setFit(DEFAULT_FIT);
    setName('');
    setError(null);
  }, []);

  return {
    image,
    animated,
    fit,
    setFit,
    sound,
    clearSound: () => setSound(null),
    name,
    setName,
    error,
    busy,
    canvasRef,
    pickImage,
    pickSound,
    applyClip,
    save,
    reset,
    hasImage: Boolean(image || animated),
  };
}

export type StickerDraft = ReturnType<typeof useStickerDraft>;
