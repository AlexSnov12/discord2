import { Plus, X } from 'lucide-react';
import type { MediaSearchResult } from '../types/discord.js';
import { formatTimeSec } from '../utils/playlistSync.js';

interface MediaSearchResultsProps {
  results: MediaSearchResult[];
  onClose: () => void;
  onChoose: (item: MediaSearchResult) => void;
  /** Text of each row's button ("Añadir" in the playlist). */
  actionLabel: string;
}

/** YouTube search results (`api.searchMedia`): the playlist's list, shared with the Stickers activity. */
export function MediaSearchResults({ results, onClose, onChoose, actionLabel }: MediaSearchResultsProps) {
  return (
    <div className="search-results-panel">
      <div className="search-results-header">
        <span>Resultados de YouTube ({results.length})</span>
        <button type="button" className="icon-btn-sm" onClick={onClose} title="Cerrar resultados" aria-label="Cerrar resultados">
          <X size={14} />
        </button>
      </div>
      <div className="search-results-list">
        {results.map((item) => (
          <div key={item.id} className="search-result-row">
            {item.thumbnail && <img src={item.thumbnail} alt="" className="search-thumb" loading="lazy" />}
            <div className="search-meta">
              <div className="search-title">{item.title}</div>
              <div className="search-sub">
                {item.channel}
                {item.durationSec !== null ? ` · ${formatTimeSec(item.durationSec)}` : ''}
              </div>
            </div>
            <button type="button" className="btn-primary btn-sm" onClick={() => onChoose(item)}>
              <Plus size={14} />
              {actionLabel}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
