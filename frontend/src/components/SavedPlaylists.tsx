import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, ListPlus, Play, RefreshCw, Trash2, Bookmark } from 'lucide-react';
import { api } from '../api/client.js';
import type { SavedPlaylistDetail, SavedPlaylistSummary } from '../types/discord.js';
import { formatTimeSec } from '../utils/playlistSync.js';
import { TrackList } from './PlaylistImportCard.js';

interface SavedPlaylistsProps {
  onAddMany: (items: Array<{ url: string; title?: string }>, play?: boolean) => void;
  /** Cambia cuando se guarda una lista nueva desde otro sitio, para recargar. */
  reloadKey?: number;
}

/** Sección plegable "Playlists guardadas": el contenido sale de la copia local del servidor. */
export function SavedPlaylists({ onAddMany, reloadKey = 0 }: SavedPlaylistsProps) {
  const [open, setOpen] = useState(false);
  const [lists, setLists] = useState<SavedPlaylistSummary[] | null>(null);
  const [details, setDetails] = useState<Record<number, SavedPlaylistDetail>>({});
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setLists(await api.listSavedPlaylists());
      setDetails({});
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudieron cargar las playlists guardadas');
    }
  }, []);

  useEffect(() => {
    if (open) void load();
  }, [open, load, reloadKey]);

  const fetchDetail = async (id: number): Promise<SavedPlaylistDetail | null> => {
    if (details[id]) return details[id]!;
    try {
      const detail = await api.getSavedPlaylist(id);
      setDetails((prev) => ({ ...prev, [id]: detail }));
      return detail;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo abrir la playlist');
      return null;
    }
  };

  const toggle = async (id: number) => {
    if (expandedId === id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(id);
    await fetchDetail(id);
  };

  const enqueue = async (id: number, play: boolean) => {
    setBusyId(id);
    const detail = await fetchDetail(id);
    setBusyId(null);
    if (detail && detail.tracks.length > 0) {
      onAddMany(detail.tracks.map((t) => ({ url: t.url, title: t.title })), play);
    }
  };

  const refresh = async (id: number) => {
    setBusyId(id);
    setError(null);
    try {
      const detail = await api.refreshSavedPlaylist(id);
      setDetails((prev) => ({ ...prev, [id]: detail }));
      setLists((prev) => prev?.map((l) => (l.id === id ? { ...l, ...detail } : l)) ?? prev);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo actualizar la playlist');
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (list: SavedPlaylistSummary) => {
    if (!window.confirm(`¿Borrar la playlist guardada "${list.name}"?`)) return;
    setBusyId(list.id);
    try {
      await api.deleteSavedPlaylist(list.id);
      setLists((prev) => prev?.filter((l) => l.id !== list.id) ?? prev);
      if (expandedId === list.id) setExpandedId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo borrar la playlist');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="saved-playlists">
      <button
        type="button"
        className="saved-playlists-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <Bookmark size={14} />
        Playlists guardadas
        {lists ? ` (${lists.length})` : ''}
      </button>
      {open && (
        <div className="saved-playlists-body">
          {error && (
            <div className="playlist-error" role="alert">
              {error}
            </div>
          )}
          {lists && lists.length === 0 && (
            <p className="empty-state">
              Aún no hay listas guardadas. Pega un enlace de playlist de YouTube y pulsa «Guardar».
            </p>
          )}
          {lists?.map((list) => {
            const expanded = expandedId === list.id;
            const busy = busyId === list.id;
            return (
              <div key={list.id} className="saved-playlist">
                <div className="saved-playlist-head">
                  <button
                    type="button"
                    className="saved-playlist-title"
                    aria-expanded={expanded}
                    onClick={() => void toggle(list.id)}
                  >
                    {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    <strong>{list.name}</strong>
                    <small>
                      {list.trackCount} pistas
                      {list.totalDurationSec > 0 ? ` · ${formatTimeSec(list.totalDurationSec)}` : ''}
                      {list.createdBy ? ` · ${list.createdBy}` : ''}
                    </small>
                  </button>
                  <button
                    type="button"
                    className="icon-btn-sm"
                    disabled={busy}
                    aria-label={`Reproducir ${list.name}`}
                    title="Añadir a la cola y reproducir"
                    onClick={() => void enqueue(list.id, true)}
                  >
                    <Play size={14} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn-sm"
                    disabled={busy}
                    aria-label={`Añadir ${list.name} a la cola`}
                    title="Añadir a la cola"
                    onClick={() => void enqueue(list.id, false)}
                  >
                    <ListPlus size={14} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn-sm"
                    disabled={busy}
                    aria-label={`Actualizar ${list.name}`}
                    title="Actualizar desde YouTube"
                    onClick={() => void refresh(list.id)}
                  >
                    <RefreshCw size={14} />
                  </button>
                  {list.canDelete && (
                    <button
                      type="button"
                      className="icon-btn-sm danger"
                      disabled={busy}
                      aria-label={`Borrar ${list.name}`}
                      onClick={() => void remove(list)}
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
                {expanded && (
                  details[list.id] ? <TrackList tracks={details[list.id]!.tracks} /> : <p className="empty-state">Cargando…</p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
