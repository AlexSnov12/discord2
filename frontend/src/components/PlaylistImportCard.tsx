import { useState } from 'react';
import { Bookmark, Check, ListPlus, Play, Plus, X } from 'lucide-react';
import type { PlaylistPreview } from '../types/discord.js';
import { formatTimeSec } from '../utils/playlistSync.js';

interface PlaylistImportCardProps {
  preview: PlaylistPreview;
  onAddAll: () => void;
  /** Adds one track of the preview to the queue; the card stays open so more can be picked. */
  onAddTrack?: (track: PlaylistPreview['tracks'][number]) => void;
  onPlayAll: () => void;
  onCancel: () => void;
  onSave?: () => void;
  saving?: boolean;
  /** Present when the pasted link also pointed at one video (`watch?v=…&list=…`). */
  onOnlyVideo?: () => void;
}

export function PlaylistImportCard({
  preview,
  onAddAll,
  onAddTrack,
  onPlayAll,
  onCancel,
  onSave,
  saving = false,
  onOnlyVideo,
}: PlaylistImportCardProps) {
  const totalSec = preview.tracks.reduce((acc, t) => acc + (t.durationSec ?? 0), 0);
  return (
    <div className="search-results-panel playlist-import-card" role="region" aria-label="Playlist importada">
      <div className="search-results-header">
        <span>
          <strong>{preview.title}</strong> · {preview.tracks.length} pistas
          {totalSec > 0 ? ` · ${formatTimeSec(totalSec)}` : ''}
        </span>
        <button type="button" className="icon-btn-sm" onClick={onCancel} title="Cancelar" aria-label="Cancelar importación">
          <X size={14} />
        </button>
      </div>
      <div className="playlist-import-actions">
        <button type="button" className="btn-primary btn-sm" onClick={onAddAll}>
          <ListPlus size={14} />
          Añadir todas a la cola
        </button>
        <button type="button" className="btn-ghost btn-sm" onClick={onPlayAll}>
          <Play size={14} />
          Añadir y reproducir
        </button>
        {onSave && (
          <button type="button" className="btn-ghost btn-sm" disabled={saving} onClick={onSave}>
            <Bookmark size={14} />
            {saving ? 'Guardando…' : 'Guardar'}
          </button>
        )}
        {onOnlyVideo && (
          <button type="button" className="btn-ghost btn-sm" onClick={onOnlyVideo}>
            Solo este vídeo
          </button>
        )}
      </div>
      <TrackList tracks={preview.tracks} onAddTrack={onAddTrack} />
    </div>
  );
}

export function TrackList({
  tracks,
  onAddTrack,
}: {
  tracks: PlaylistPreview['tracks'];
  onAddTrack?: (track: PlaylistPreview['tracks'][number]) => void;
}) {
  // Row indexes already sent to the queue in this preview (visual feedback only; adding again is allowed).
  const [added, setAdded] = useState<ReadonlySet<number>>(() => new Set());
  return (
    <div className="search-results-list">
      {tracks.map((t, i) => (
        <div key={`${t.url}-${i}`} className="search-result-row">
          {t.thumbnail && <img src={t.thumbnail} alt="" className="search-thumb" loading="lazy" />}
          <div className="search-meta">
            <div className="search-title">{t.title}</div>
            <div className="search-sub">
              {t.channel ?? ''}
              {t.channel && t.durationSec !== null ? ' · ' : ''}
              {t.durationSec !== null ? formatTimeSec(t.durationSec) : ''}
            </div>
          </div>
          {onAddTrack && (
            <button
              type="button"
              className={added.has(i) ? 'btn-ghost btn-sm' : 'btn-primary btn-sm'}
              aria-label={`Añadir «${t.title}» a la cola`}
              title="Añadir a la cola"
              onClick={() => {
                onAddTrack(t);
                setAdded((prev) => new Set(prev).add(i));
              }}
            >
              {added.has(i) ? <Check size={14} /> : <Plus size={14} />}
              {added.has(i) ? 'Añadida' : 'Añadir'}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
