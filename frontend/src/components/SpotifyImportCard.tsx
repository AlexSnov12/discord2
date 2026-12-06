import { Bookmark, X } from 'lucide-react';
import type { SpotifyPreview } from '../types/discord.js';
import { formatTimeSec } from '../utils/playlistSync.js';

interface SpotifyImportCardProps {
  preview: SpotifyPreview;
  saving: boolean;
  onSave: () => void;
  onCancel: () => void;
}

/** Vista previa de una lista pública de Spotify (solo título y artista; se busca en YouTube al guardar). */
export function SpotifyImportCard({ preview, saving, onSave, onCancel }: SpotifyImportCardProps) {
  return (
    <div className="search-results-panel playlist-import-card" role="region" aria-label="Lista de Spotify">
      <div className="search-results-header">
        <span>
          <strong>{preview.title}</strong> · {preview.tracks.length} pistas (Spotify)
        </span>
        <button type="button" className="icon-btn-sm" onClick={onCancel} title="Cancelar" aria-label="Cancelar importación">
          <X size={14} />
        </button>
      </div>
      <p className="spotify-note">
        Spotify no se puede reproducir aquí: se guardará la lista y cada canción se buscará en YouTube (puede tardar un
        poco y algunas coincidencias saldrán marcadas como dudosas). El enlace público suele traer solo unas ~100 pistas;
        si falta alguna, usa «Pegar lista».
      </p>
      <div className="playlist-import-actions">
        <button type="button" className="btn-primary btn-sm" disabled={saving} onClick={onSave}>
          <Bookmark size={14} />
          {saving ? 'Guardando…' : 'Guardar y buscar en YouTube'}
        </button>
      </div>
      <div className="search-results-list">
        {preview.tracks.map((t, i) => (
          <div key={`${t.artist}-${t.title}-${i}`} className="search-result-row">
            <div className="search-meta">
              <div className="search-title">{t.title}</div>
              <div className="search-sub">
                {t.artist}
                {t.artist && t.durationSec !== null ? ' · ' : ''}
                {t.durationSec !== null ? formatTimeSec(t.durationSec) : ''}
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
