import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Crop, Film, Play, Search, Wand2, X } from 'lucide-react';
import { api, ApiError } from '../api/client.js';
import type { MediaSearchResult, VideoStickerClip } from '../types/discord.js';
import { extractYouTubeId } from '../utils/playlistSync.js';
import { takeFile } from '../utils/useStickerDraft.js';
import { MediaSearchResults } from './MediaSearchResults.js';
import { StickerCropper } from './StickerCropper.js';
import type { CropRect } from '../utils/stickerImage.js';

/** Shortest stretch the server accepts. */
const MIN_CLIP = 0.2;
const round = (n: number) => Math.round(n * 10) / 10;

/** Server answers for a conversion, in Spanish. */
export function videoErrorMessage(err: unknown, maxSec: number): string {
  const status = err instanceof ApiError ? err.status : 0;
  const text = err instanceof Error ? err.message : '';
  if (status === 413) return /download/.test(text) ? 'Ese vídeo pesa demasiado para descargarlo.' : 'El vídeo pesa demasiado.';
  if (status === 429) return 'El servidor está convirtiendo otros vídeos. Prueba en un momento.';
  if (status === 409) return 'Ya estás convirtiendo un vídeo.';
  if (status === 504) return 'La conversión tardó demasiado. Prueba con un tramo más corto.';
  if (status === 503) return 'Este servidor no puede convertir vídeos.';
  if (status === 502) return 'No se pudo descargar ese vídeo.';
  if (status === 422)
    return /detailed/.test(text)
      ? 'El tramo tiene demasiado detalle para un sticker: prueba con uno más corto.'
      : 'No se pudo convertir el vídeo.';
  if (/at most/.test(text)) return `El tramo debe durar como máximo ${maxSec} s.`;
  if (/Choose a stretch/.test(text)) return `El vídeo dura más de ${maxSec} s: elige un tramo.`;
  if (/not a video/.test(text)) return 'Ese archivo no es un vídeo.';
  if (/Invalid URL/.test(text)) return 'Ese enlace no vale.';
  return text || 'No se pudo convertir el vídeo.';
}

interface ClipRangeProps {
  start: number;
  end: number;
  /** Known length of the video, if any. */
  duration: number | null;
  maxSec: number;
  onChange: (start: number, end: number) => void;
}

/** Start and end of the stretch, kept within the video and at most `maxSec` apart. */
export function ClipRange({ start, end, duration, maxSec, onChange }: ClipRangeProps) {
  const limit = duration ?? Math.max(end + maxSec, 600);
  const setStart = (v: number) => {
    const s = Math.max(0, Math.min(round(v), limit - MIN_CLIP));
    const e = Math.min(Math.max(end, s + MIN_CLIP), s + maxSec, limit);
    onChange(s, round(e));
  };
  const setEnd = (v: number) => {
    const e = Math.min(Math.max(round(v), MIN_CLIP), limit);
    const s = Math.max(Math.min(start, e - MIN_CLIP), e - maxSec, 0);
    onChange(round(s), e);
  };
  const length = round(end - start);
  return (
    <div className="studio-clip" role="group" aria-label="Tramo del vídeo">
      <label>
        Inicio (s)
        <input
          type="number"
          min={0}
          step={0.1}
          value={start}
          onChange={(e) => setStart(Number(e.target.value))}
          aria-label="Inicio en segundos"
        />
      </label>
      <label>
        Fin (s)
        <input type="number" min={0} step={0.1} value={end} onChange={(e) => setEnd(Number(e.target.value))} aria-label="Fin en segundos" />
      </label>
      {duration !== null && (
        <input
          type="range"
          min={0}
          max={Math.max(0, duration - MIN_CLIP)}
          step={0.1}
          value={start}
          onChange={(e) => setStart(Number(e.target.value))}
          aria-label="Mover el tramo"
        />
      )}
      <span className="pill-quality">
        {length.toFixed(1)} s de {maxSec} s
      </span>
    </div>
  );
}

interface StickerStudioVideoProps {
  mode: 'video' | 'link';
  maxSec: number;
  maxUploadBytes: number;
  /** A file to start with (a pasted video or animated GIF). */
  initialFile?: File | null;
  /** A converted clip, with a name suggestion. */
  onClip: (clip: VideoStickerClip, name: string) => void;
}

/**
 * Step 1 when the sticker comes from a video: an uploaded file, or a link found with the
 * playlist search. Picks a stretch of up to `maxSec`, previews it and asks the server to convert.
 */
export function StickerStudioVideo({ mode, maxSec, maxUploadBytes, initialFile, onClip }: StickerStudioVideoProps) {
  const [file, setFile] = useState<{ file: File; url: string } | null>(null);
  const [link, setLink] = useState<{ url: string; title: string; durationSec: number | null } | null>(null);
  const [duration, setDuration] = useState<number | null>(null);
  const [range, setRange] = useState({ start: 0, end: maxSec });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<MediaSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  /** Part of the frame to keep, chosen on a still of the video (or on the GIF). */
  const [crop, setCrop] = useState<CropRect | null>(null);
  /** The still being cropped, while the cropper is open. */
  const [still, setStill] = useState<{ url: string; revoke: boolean } | null>(null);

  useEffect(
    () => () => {
      if (file) URL.revokeObjectURL(file.url);
    },
    [file],
  );

  // The preview loops over the chosen stretch.
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const loop = () => {
      if (v.currentTime >= range.end || v.currentTime < range.start - 0.25) v.currentTime = range.start;
    };
    v.addEventListener('timeupdate', loop);
    return () => v.removeEventListener('timeupdate', loop);
  }, [range, file]);

  useEffect(
    () => () => {
      if (still?.revoke) URL.revokeObjectURL(still.url);
    },
    [still],
  );

  /** Opens the cropper on the GIF itself, or on the frame the video is showing. */
  const openCropper = async () => {
    if (!file) return;
    if (file.file.type === 'image/gif') return setStill({ url: file.url, revoke: false });
    const v = videoRef.current;
    try {
      if (!v || !v.videoWidth || !v.videoHeight) throw new Error('not ready');
      v.pause();
      const canvas = document.createElement('canvas');
      canvas.width = v.videoWidth;
      canvas.height = v.videoHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('no canvas');
      ctx.drawImage(v, 0, 0);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('no frame');
      setStill({ url: URL.createObjectURL(blob), revoke: true });
    } catch {
      setError('No se pudo tomar un fotograma del vídeo. Espera a que cargue y vuelve a probar.');
    }
  };

  const pickFile = (f: File | null) => {
    if (!f) return;
    setError(null);
    if (!f.type.startsWith('video/') && f.type !== 'image/gif' && !/\.(mp4|webm|mov|mkv|m4v|gif)$/i.test(f.name))
      return setError('Elige un archivo de vídeo.');
    if (f.size > maxUploadBytes) return setError(`El vídeo pesa demasiado (máx. ${Math.round(maxUploadBytes / 1024 / 1024)} MB).`);
    setFile({ file: f, url: URL.createObjectURL(f) });
    setCrop(null);
    setDuration(null);
    setRange({ start: 0, end: maxSec });
  };

  // Started with a pasted file: load it once, as if it had been chosen.
  const [initial] = useState(initialFile);
  useEffect(() => {
    if (initial) pickFile(initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial]);

  const chooseLink = (url: string, title: string, durationSec: number | null) => {
    setLink({ url, title, durationSec });
    setDuration(durationSec);
    setRange({ start: 0, end: Math.min(maxSec, durationSec ?? maxSec) });
    setResults([]);
    setError(null);
  };

  const search = async (e: FormEvent) => {
    e.preventDefault();
    const q = query.trim();
    if (!q) return;
    if (/^https?:\/\//i.test(q)) {
      chooseLink(q, q, null);
      return;
    }
    setSearching(true);
    setError(null);
    try {
      const found = await api.searchMedia(q);
      setResults(found);
      if (found.length === 0) setError('No se encontraron resultados en YouTube.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error al buscar en YouTube');
    } finally {
      setSearching(false);
    }
  };

  const convert = async () => {
    setBusy(true);
    setError(null);
    try {
      if (mode === 'video' && file) {
        const whole = duration !== null && duration <= maxSec && range.start === 0 && range.end >= duration;
        const clip = whole
          ? await api.convertVideoToSticker(file.file, undefined, undefined, crop)
          : await api.convertVideoToSticker(file.file, range.start, range.end, crop);
        onClip(clip, file.file.name);
      } else if (mode === 'link' && link) {
        onClip(await api.convertLinkToSticker(link.url, range.start, range.end), link.title);
      }
    } catch (err) {
      setError(videoErrorMessage(err, maxSec));
    } finally {
      setBusy(false);
    }
  };

  const youtubeId = link ? extractYouTubeId(link.url) : null;
  const ready = mode === 'video' ? Boolean(file) : Boolean(link);

  return (
    <div className="studio-video">
      {mode === 'video' ? (
        <label className="studio-dropzone studio-dropzone-sm">
          <Film size={20} aria-hidden="true" />
          <span>{file ? 'Cambiar vídeo' : 'Elegir vídeo'}</span>
          <small>mp4, webm o mov; se usa un tramo de hasta {maxSec} s</small>
          <input
            type="file"
            accept="video/*"
            className="sr-only"
            aria-label={file ? 'Cambiar vídeo' : 'Elegir vídeo'}
            onChange={(e) => pickFile(takeFile(e))}
          />
        </label>
      ) : (
        <>
          <form className="studio-row" onSubmit={(e) => void search(e)}>
            <input
              type="search"
              className="studio-grow"
              placeholder="Busca en YouTube o pega un enlace"
              aria-label="Buscar vídeo o pegar enlace"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button type="submit" className="btn-ghost btn-sm" disabled={searching || !query.trim()}>
              <Search size={14} /> {searching ? 'Buscando…' : 'Buscar'}
            </button>
          </form>
          {results.length > 0 && (
            <MediaSearchResults
              results={results}
              actionLabel="Elegir"
              onClose={() => setResults([])}
              onChoose={(item) => chooseLink(item.url, item.title, item.durationSec)}
            />
          )}
        </>
      )}

      {mode === 'video' && file && file.file.type === 'image/gif' && (
        <img className="studio-video-preview studio-gif-preview" src={file.url} alt="Vista previa del GIF" />
      )}

      {mode === 'video' && file && file.file.type !== 'image/gif' && (
        <video
          ref={videoRef}
          className="studio-video-preview"
          src={file.url}
          controls
          muted={false}
          preload="metadata"
          aria-label="Vista previa del vídeo"
          onLoadedMetadata={(e) => {
            const d = e.currentTarget.duration;
            if (Number.isFinite(d) && d > 0) {
              setDuration(d);
              setRange({ start: 0, end: round(Math.min(d, maxSec)) });
            }
          }}
        />
      )}

      {mode === 'link' && link && (
        <>
          <p className="studio-hint">
            <strong>{link.title}</strong>
          </p>
          {youtubeId ? (
            <iframe
              key={`${youtubeId}-${Math.floor(range.start)}-${Math.ceil(range.end)}`}
              className="studio-video-preview"
              title="Vista previa del tramo"
              src={`https://www.youtube.com/embed/${youtubeId}?start=${Math.floor(range.start)}&end=${Math.ceil(range.end)}&rel=0&modestbranding=1`}
              allow="autoplay; encrypted-media"
              referrerPolicy="strict-origin-when-cross-origin"
            />
          ) : (
            <p className="studio-hint">Sin vista previa para este sitio: al convertir verás el resultado.</p>
          )}
        </>
      )}

      {ready && (
        <>
          <ClipRange
            start={range.start}
            end={range.end}
            duration={duration}
            maxSec={maxSec}
            onChange={(start, end) => setRange({ start, end })}
          />
          <div className="studio-row">
            {mode === 'video' && file?.file.type !== 'image/gif' && (
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => {
                  const v = videoRef.current;
                  if (!v) return;
                  v.currentTime = range.start;
                  void v.play().catch(() => undefined);
                }}
              >
                <Play size={14} /> Ver tramo
              </button>
            )}
            {mode === 'video' && (
              <button type="button" className={`btn-ghost btn-sm ${crop ? 'active' : ''}`} onClick={() => void openCropper()}>
                <Crop size={14} aria-hidden="true" /> {crop ? 'Cambiar recorte' : 'Recortar'}
              </button>
            )}
            {mode === 'video' && crop && (
              <button type="button" className="btn-ghost btn-sm" onClick={() => setCrop(null)}>
                <X size={14} aria-hidden="true" /> Quitar recorte
              </button>
            )}
            <button type="button" className="btn-primary btn-sm" disabled={busy} onClick={() => void convert()}>
              <Wand2 size={14} /> {busy ? 'Convirtiendo…' : 'Convertir en sticker'}
            </button>
          </div>
          {busy && (
            <p className="studio-hint" role="status">
              El servidor convierte un vídeo a la vez: puede tardar unos segundos.
            </p>
          )}
        </>
      )}

      {still && (
        <StickerCropper
          src={still.url}
          alt="Fotograma del vídeo"
          initial={crop}
          onCancel={() => setStill(null)}
          onUse={(c) => {
            setCrop(c);
            setStill(null);
          }}
        />
      )}

      {error && (
        <div className="alert-banner" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
