import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Pause, Play, RotateCcw, Upload } from 'lucide-react';
import { api, type RingSoundStatus } from '../api/client.js';
import { feedback } from '../utils/feedback.js';

/** Formats the file picker offers; the server decides by the bytes, not by this list. */
export const RING_SOUND_ACCEPT = '.mp3,.wav,.ogg,.oga,.opus,.m4a,.aac,.mp4,.flac,.webm,audio/*';

function formatSeconds(ms: number): string {
  const s = ms / 1000;
  return s < 10 ? `${s.toFixed(1).replace('.', ',')} s` : `${Math.round(s)} s`;
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(bytes >= 1024 * 1024 ? 1 : 2).replace('.', ',')} MB`;
}

/**
 * «Servidor» tab (admin): the sound of «Llamar a todos». Uploading one replaces the previous (the server keeps only
 * the last); «Volver al sonido por defecto» deletes it. Each ring carries the sound's URL, so every app picks up the
 * new one at the next call without reinstalling.
 */
export function RingSoundPanel() {
  const [status, setStatus] = useState<RingSoundStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    let alive = true;
    api
      .getRingSound()
      .then((s) => alive && setStatus(s))
      .catch((err) => alive && setError(err instanceof Error ? err.message : 'No se pudo leer el sonido actual'));
    return () => {
      alive = false;
      audioRef.current?.pause();
    };
  }, []);

  const stopPreview = () => {
    audioRef.current?.pause();
    setPlaying(false);
  };

  const apply = async (task: () => Promise<RingSoundStatus>, message: string) => {
    stopPreview();
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      setStatus(await task());
      setDone(message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo cambiar el sonido');
      feedback('error');
    } finally {
      setBusy(false);
    }
  };

  const pickFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (status && file.size > status.maxBytes) {
      setDone(null);
      setError(`El archivo pesa más de ${formatMb(status.maxBytes)}.`);
      return;
    }
    void apply(() => api.uploadRingSound(file), 'Sonido cambiado. Sonará en la próxima llamada.');
  };

  const togglePreview = () => {
    const el = audioRef.current;
    if (!el) return;
    if (playing) {
      stopPreview();
      return;
    }
    el.currentTime = 0;
    void el
      .play()
      .then(() => setPlaying(true))
      .catch(() => setError('El navegador no pudo reproducir este sonido.'));
  };

  const custom = status?.custom ?? null;

  return (
    <section className="modal-form ring-sound" aria-labelledby="ring-sound-title">
      <h3 id="ring-sound-title" className="section-label">
        Sonido de «Llamar a todos»
      </h3>
      <p className="sound-settings-intro">
        Lo que oyen los demás cuando alguien pulsa «Llamar a todos». Si es corto se repite en bucle; la llamada suena
        {status ? ` ${status.callSeconds} s` : ''} o hasta que la aceptan o la ignoran, y un sonido más largo se corta
        ahí. Solo se guarda el último que subas.
      </p>

      <div className="ring-sound-current" aria-live="polite">
        <span className="brand-preview-label">Ahora suena</span>
        {status === null ? (
          <span className="ring-sound-name">Cargando…</span>
        ) : custom ? (
          <span className="ring-sound-name" title={custom.name}>
            <span className="ring-sound-file">{custom.name}</span>
            <small className="ring-sound-meta">
              {formatSeconds(custom.durationMs)} · {formatMb(custom.size)}
            </small>
          </span>
        ) : (
          <span className="ring-sound-name">Sonido por defecto</span>
        )}
        {status && (
          <>
            <audio ref={audioRef} src={status.url} preload="none" loop onEnded={() => setPlaying(false)} />
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              onClick={togglePreview}
              aria-label={playing ? 'Parar la escucha' : 'Escuchar el sonido'}
              aria-pressed={playing}
              disabled={busy}
            >
              {playing ? <Pause size={16} /> : <Play size={16} />}
            </button>
          </>
        )}
      </div>

      <small className="brand-hint">
        MP3, WAV, OGG, Opus, M4A/AAC, FLAC o WebM
        {status ? `; hasta ${formatMb(status.maxBytes)} y ${status.maxSeconds} s` : ''}.
      </small>

      {error && (
        <div className="alert-banner" role="alert">
          {error}
        </div>
      )}
      {done && (
        <div className="brand-saved" role="status">
          {done}
        </div>
      )}

      <div className="ring-sound-actions">
        {custom && (
          <button
            type="button"
            className="btn-ghost btn-sm"
            disabled={busy}
            onClick={() => void apply(() => api.resetRingSound(), 'Vuelve a sonar el sonido por defecto.')}
          >
            <RotateCcw size={14} />
            Volver al sonido por defecto
          </button>
        )}
        <label className={`btn-ghost btn-sm file-upload-btn${busy || !status ? ' is-disabled' : ''}`}>
          <Upload size={14} />
          {busy ? 'Subiendo…' : 'Subir sonido'}
          <input type="file" accept={RING_SOUND_ACCEPT} onChange={pickFile} disabled={busy || !status} hidden />
        </label>
      </div>
    </section>
  );
}
