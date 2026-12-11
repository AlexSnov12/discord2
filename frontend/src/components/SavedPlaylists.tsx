import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ListPlus, Play, Shuffle, RefreshCw, Trash2, Bookmark, Pencil, ClipboardPaste, Search, X } from 'lucide-react';
import { api } from '../api/client.js';
import type { MediaSearchResult, PlaylistTrack, SavedPlaylistDetail, SavedPlaylistSummary } from '../types/discord.js';
import { formatTimeSec } from '../utils/playlistSync.js';
import { matchesSearch, normalizeSearch } from '../utils/queueSearch.js';
import { getFullscreenElement } from '../utils/fullscreenStage.js';
import { useModalDialog } from '../utils/useModalDialog.js';
import { CassetteArt } from './ui/CassetteArt.js';
import { EmptyState } from './ui/EmptyState.js';

/** Texto con el que se muestra/encola una pista: el original de Spotify/pegado si existe. */
const trackLabel = (t: PlaylistTrack) =>
  t.sourceTitle ? (t.sourceArtist ? `${t.sourceArtist} - ${t.sourceTitle}` : t.sourceTitle) : t.title;

/** ¿La canción coincide con la búsqueda (ya normalizada)? Mira el texto original y el de YouTube. */
const trackMatches = (query: string, t: PlaylistTrack) =>
  matchesSearch(query, t.sourceArtist, t.sourceTitle, t.title, t.channel);

/** Cuántas listas se piden a la vez al buscar dentro de todas. */
const SEARCH_FETCH_CONCURRENCY = 4;

/** Fisher–Yates: orden aleatorio sin sesgo. */
export function shuffleInPlace<T>(list: T[], random: () => number = Math.random): T[] {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [list[i], list[j]] = [list[j]!, list[i]!];
  }
  return list;
}

const STATUS_TEXT: Partial<Record<NonNullable<PlaylistTrack['status']>, string>> = {
  pending: 'Buscando en YouTube…',
  doubtful: 'Coincidencia dudosa',
  unresolved: 'Sin resultado',
};

const SOURCE_CAPTION: Record<SavedPlaylistSummary['source'], string> = {
  youtube: 'YOUTUBE',
  spotify: 'SPOTIFY',
  paste: 'PEGADA',
};

interface SavedPlaylistsProps {
  onAddMany: (items: Array<{ url: string; title?: string }>, play?: boolean) => void;
  /** Cambia cuando se guarda una lista nueva desde otro sitio, para recargar. */
  reloadKey?: number;
  /** Cada cuánto se consultan las listas con pistas pendientes (ms). */
  pollMs?: number;
}

/** Botón "Playlists guardadas" y su ventana: el contenido sale de la copia local del servidor. */
export function SavedPlaylists({ onAddMany, reloadKey = 0, pollMs = 2500 }: SavedPlaylistsProps) {
  const [open, setOpen] = useState(false);
  const [lists, setLists] = useState<SavedPlaylistSummary[] | null>(null);
  const [details, setDetails] = useState<Record<number, SavedPlaylistDetail>>({});
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pasting, setPasting] = useState(false);
  const [pasteName, setPasteName] = useState('');
  const [pasteText, setPasteText] = useState('');
  const [changingId, setChangingId] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const normalizedQuery = normalizeSearch(query);
  const searching = normalizedQuery.length > 0;
  const detailsRef = useRef(details);
  detailsRef.current = details;
  const fetchingRef = useRef(new Set<number>());
  const [searchLoading, setSearchLoading] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const expandedRef = useRef<number | null>(null);
  expandedRef.current = expandedId;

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

  const hasPending = Boolean(lists?.some((l) => (l.pendingCount ?? 0) > 0));
  useEffect(() => {
    if (!open || !hasPending) return;
    const timer = setInterval(() => {
      void (async () => {
        try {
          setLists(await api.listSavedPlaylists());
          const id = expandedRef.current;
          if (id !== null) {
            const detail = await api.getSavedPlaylist(id);
            setDetails((prev) => ({ ...prev, [id]: detail }));
          }
        } catch {
          // transitorio: se reintenta en el siguiente ciclo
        }
      })();
    }, pollMs);
    return () => clearInterval(timer);
  }, [open, hasPending, pollMs]);

  // Para buscar canciones hacen falta todas las listas abiertas: se piden las que falten.
  useEffect(() => {
    if (!open || !searching || !lists) return;
    const missing = lists.map((l) => l.id).filter((id) => !detailsRef.current[id] && !fetchingRef.current.has(id));
    if (missing.length === 0) return;
    let cancelled = false;
    setSearchLoading(true);
    const queue = missing.slice();
    const worker = async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        if (detailsRef.current[id] || fetchingRef.current.has(id)) continue;
        fetchingRef.current.add(id);
        try {
          const detail = await api.getSavedPlaylist(id);
          // Aunque el efecto se haya rehecho (sondeo de pendientes), el resultado sigue valiendo.
          setDetails((prev) => ({ ...prev, [id]: detail }));
        } catch {
          // Una lista que falla no impide buscar en las demás
        } finally {
          fetchingRef.current.delete(id);
        }
      }
    };
    void Promise.all(Array.from({ length: Math.min(SEARCH_FETCH_CONCURRENCY, queue.length) }, worker)).then(
      () => !cancelled && setSearchLoading(false),
    );
    return () => {
      cancelled = true;
      queue.length = 0;
      setSearchLoading(false);
    };
  }, [open, searching, lists]);

  /** Con búsqueda: listas cuyo nombre coincide y, de cada una, las canciones que coinciden. */
  const searchResults = useMemo(() => {
    if (!searching || !lists) return null;
    return lists.flatMap((list) => {
      const tracks = details[list.id]?.tracks.filter((t) => trackMatches(normalizedQuery, t)) ?? [];
      const nameMatch = matchesSearch(normalizedQuery, list.name);
      return nameMatch || tracks.length > 0 ? [{ list, tracks }] : [];
    });
  }, [searching, lists, details, normalizedQuery]);

  const close = useCallback(() => {
    setOpen(false);
    setNotice(null);
    setQuery('');
    // Al reabrir se recargan las listas: una tarjeta abierta se quedaría sin sus canciones.
    setExpandedId(null);
    setChangingId(null);
  }, []);

  const { dialogRef, initialFocusRef: closeRef } = useModalDialog(open, close, triggerRef);

  const upsert = (detail: SavedPlaylistDetail) => {
    setDetails((prev) => ({ ...prev, [detail.id]: detail }));
    setLists((prev) => (prev?.some((l) => l.id === detail.id) ? prev.map((l) => (l.id === detail.id ? { ...l, ...detail } : l)) : prev));
  };

  const savePaste = async () => {
    setError(null);
    setBusyId(-1);
    try {
      const detail = await api.savePastedPlaylist(pasteName.trim(), pasteText);
      setPasting(false);
      setPasteName('');
      setPasteText('');
      await load();
      setExpandedId(detail.id);
      setDetails((prev) => ({ ...prev, [detail.id]: detail }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo guardar la lista');
    } finally {
      setBusyId(null);
    }
  };

  const changeTrack = async (listId: number, track: PlaylistTrack, pick: MediaSearchResult) => {
    if (track.id === undefined) return;
    try {
      upsert(
        await api.replaceSavedTrack(listId, track.id, {
          url: pick.url,
          title: pick.title,
          channel: pick.channel,
          durationSec: pick.durationSec,
          thumbnail: pick.thumbnail,
        }),
      );
      setChangingId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo cambiar la pista');
    }
  };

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

  const enqueue = async (id: number, play: boolean, shuffle = false) => {
    setBusyId(id);
    const detail = await fetchDetail(id);
    setBusyId(null);
    const playable = detail?.tracks.filter((t) => t.url) ?? [];
    if (shuffle) shuffleInPlace(playable);
    if (playable.length > 0) {
      onAddMany(playable.map((t) => ({ url: t.url, title: trackLabel(t) })), play);
      setNotice(`«${detail!.name}»: ${playable.length === 1 ? '1 canción enviada' : `${playable.length} canciones enviadas`} a la cola.`);
    } else if (detail) {
      setError(detail.trackCount > 0 ? 'Todavía no hay pistas resueltas en YouTube en esta lista.' : 'La lista está vacía.');
    }
  };

  const refresh = async (id: number) => {
    setBusyId(id);
    setError(null);
    try {
      const detail = await api.refreshSavedPlaylist(id);
      upsert(detail);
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
      // La tarjeta (y su botón) desaparece: el foco se queda en la ventana.
      dialogRef.current?.focus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo borrar la playlist');
    } finally {
      setBusyId(null);
    }
  };

  const pasteToggle = () => setPasting((v) => !v);

  const body = () => {
    if (lists === null) {
      return error ? (
        <EmptyState
          compact
          art="signal"
          title="Sin señal"
          description="No se pudieron cargar las playlists guardadas."
          actions={
            <button type="button" className="btn-ghost btn-sm" onClick={() => void load()}>
              <RefreshCw size={14} />
              Reintentar
            </button>
          }
        />
      ) : (
        <EmptyState compact art="tape" busy title="Rebobinando" description="Cargando tus cintas…" />
      );
    }
    if (lists.length === 0) {
      return (
        <EmptyState
          compact
          art="blank-tape"
          title="Cinta en blanco"
          description="Pega un enlace de playlist de YouTube o Spotify en el buscador y pulsa «Guardar», o pega una lista de canciones."
          actions={
            !pasting && (
              <button type="button" className="btn-ghost btn-sm" onClick={pasteToggle}>
                <ClipboardPaste size={14} />
                Pegar una lista
              </button>
            )
          }
        />
      );
    }
    if (searchResults) {
      if (searchResults.length === 0) {
        return searchLoading ? (
          <EmptyState compact art="tape" busy title="Buscando" description="Revisando tus cintas…" />
        ) : (
          <EmptyState compact art="vinyl" title="Sin coincidencias" description={`Ninguna lista ni canción coincide con «${query.trim()}».`} />
        );
      }
      return <ul className="saved-grid">{searchResults.map(({ list, tracks }) => card(list, tracks))}</ul>;
    }
    return <ul className="saved-grid">{lists.map((list) => card(list))}</ul>;
  };

  /** `matched`: canciones que coinciden con la búsqueda; si hay, la tarjeta se abre solo con ellas. */
  const card = (list: SavedPlaylistSummary, matched?: PlaylistTrack[]) => {
    const showMatches = Boolean(matched && matched.length > 0);
    const expanded = showMatches || expandedId === list.id;
    const busy = busyId === list.id;
    const pending = list.pendingCount ?? 0;
    const doubtful = list.doubtfulCount ?? 0;
    return (
      <li key={list.id} className={`saved-card${expanded ? ' is-expanded' : ''}`}>
        <div className="saved-card-main">
          <button
            type="button"
            className="saved-card-open"
            aria-expanded={expanded}
            title={expanded ? 'Ocultar las canciones' : 'Ver las canciones'}
            onClick={() => void toggle(list.id)}
          >
            <CassetteArt name={list.name} caption={SOURCE_CAPTION[list.source]} />
            <strong>{list.name}</strong>
            <small>
              {list.trackCount} pistas
              {list.totalDurationSec > 0 ? ` · ${formatTimeSec(list.totalDurationSec)}` : ''}
              {list.createdBy ? ` · ${list.createdBy}` : ''}
              {pending > 0 ? ` · buscando ${pending} en YouTube…` : ''}
              {pending === 0 && doubtful > 0 ? ` · ${doubtful} por revisar` : ''}
            </small>
          </button>
          <div className="saved-card-actions" role="group" aria-label={`Acciones de ${list.name}`}>
            <button
              type="button"
              className="icon-btn-sm"
              disabled={busy}
              aria-label={`Reproducir ${list.name}`}
              title="Añadir a la cola y reproducir"
              onClick={() => void enqueue(list.id, true)}
            >
              <Play size={16} />
            </button>
            <button
              type="button"
              className="icon-btn-sm"
              disabled={busy}
              aria-label={`Reproducir ${list.name} en aleatorio`}
              title="Añadir a la cola en orden aleatorio y reproducir"
              onClick={() => void enqueue(list.id, true, true)}
            >
              <Shuffle size={16} />
            </button>
            <button
              type="button"
              className="icon-btn-sm"
              disabled={busy}
              aria-label={`Añadir ${list.name} a la cola`}
              title="Añadir a la cola"
              onClick={() => void enqueue(list.id, false)}
            >
              <ListPlus size={16} />
            </button>
            <button
              type="button"
              className="icon-btn-sm"
              disabled={busy}
              aria-label={`Actualizar ${list.name}`}
              title="Sincronizar con el origen"
              onClick={() => void refresh(list.id)}
            >
              <RefreshCw size={16} />
            </button>
            {list.canDelete && (
              <button
                type="button"
                className="icon-btn-sm danger saved-card-delete"
                disabled={busy}
                aria-label={`Borrar ${list.name}`}
                title="Borrar playlist"
                onClick={() => void remove(list)}
              >
                <Trash2 size={16} />
              </button>
            )}
          </div>
        </div>
        {expanded &&
          (details[list.id] ? (
            <SavedTrackList
              list={list}
              tracks={showMatches ? matched! : details[list.id]!.tracks}
              changingId={changingId}
              onChange={(id) => setChangingId((cur) => (cur === id ? null : id))}
              onPick={(track, pick) => void changeTrack(list.id, track, pick)}
              onAdd={(track) => {
                onAddMany([{ url: track.url, title: trackLabel(track) }], false);
                setNotice(`«${trackLabel(track)}» añadida a la cola.`);
              }}
            />
          ) : (
            <p className="saved-card-loading" role="status">
              Cargando…
            </p>
          ))}
      </li>
    );
  };

  return (
    <div className="saved-playlists">
      <button
        ref={triggerRef}
        type="button"
        className="btn-ghost saved-playlists-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Playlists guardadas"
        title="Playlists guardadas"
        onClick={() => setOpen(true)}
      >
        <Bookmark size={16} />
        <span>Guardadas</span>
      </button>
      {open &&
        createPortal(
          <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
            <div
              ref={dialogRef}
              className="modal-card saved-modal"
              role="dialog"
              aria-modal="true"
              aria-label="Playlists guardadas"
              tabIndex={-1}
            >
              <header className="modal-header">
                <div className="saved-modal-title">
                  <h3>Playlists guardadas</h3>
                  {lists && <span className="saved-modal-count">{lists.length}</span>}
                  <button
                    type="button"
                    className={`icon-btn${pasting ? ' active' : ''}`}
                    aria-label="Pegar lista"
                    aria-expanded={pasting}
                    title="Pegar lista"
                    onClick={pasteToggle}
                  >
                    <ClipboardPaste size={18} />
                  </button>
                </div>
                <button ref={closeRef} type="button" className="icon-btn" aria-label="Cerrar" title="Cerrar (Esc)" onClick={close}>
                  <X size={18} />
                </button>
              </header>
              <div className="saved-modal-body">
                {error && (
                  <div className="playlist-error" role="alert">
                    {error}
                  </div>
                )}
                <p className="saved-notice" role="status">
                  {notice}
                </p>
                {pasting && (
                  <div className="saved-paste">
                    <input
                      type="text"
                      value={pasteName}
                      maxLength={120}
                      placeholder="Nombre de la lista"
                      aria-label="Nombre de la lista pegada"
                      onChange={(e) => setPasteName(e.target.value)}
                    />
                    <textarea
                      value={pasteText}
                      placeholder={'Una canción por línea: artista - título\n(o CSV: artista,título). Máximo 300 líneas.'}
                      aria-label="Canciones, una por línea"
                      onChange={(e) => setPasteText(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn-primary btn-sm"
                      disabled={busyId === -1 || !pasteName.trim() || !pasteText.trim()}
                      onClick={() => void savePaste()}
                    >
                      <Bookmark size={14} />
                      Guardar y buscar en YouTube
                    </button>
                  </div>
                )}
                {lists && lists.length > 0 && (
                  <label className="queue-filter saved-search">
                    <Search size={14} aria-hidden="true" />
                    <input
                      type="search"
                      value={query}
                      placeholder="Buscar canciones o listas"
                      aria-label="Buscar en las playlists guardadas por canción, artista o nombre de lista"
                      onChange={(e) => setQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape' && query) {
                          e.stopPropagation();
                          setQuery('');
                        }
                      }}
                    />
                    {searching && searchLoading && <small className="saved-search-status">Buscando…</small>}
                    {query && (
                      <button type="button" className="icon-btn-sm" aria-label="Borrar la búsqueda" onClick={() => setQuery('')}>
                        <X size={14} />
                      </button>
                    )}
                  </label>
                )}
                {body()}
              </div>
            </div>
          </div>,
          getFullscreenElement() ?? document.body,
        )}
    </div>
  );
}

function SavedTrackList({
  list,
  tracks,
  changingId,
  onChange,
  onPick,
  onAdd,
}: {
  list: SavedPlaylistSummary;
  tracks: PlaylistTrack[];
  changingId: number | null;
  onChange: (trackId: number) => void;
  /** Añade solo esta canción a la cola. */
  onAdd: (track: PlaylistTrack) => void;
  onPick: (track: PlaylistTrack, pick: MediaSearchResult) => void;
}) {
  return (
    <div className="search-results-list">
      {tracks.map((t, i) => {
        const status = t.status && t.status !== 'ok' && t.status !== 'manual' ? STATUS_TEXT[t.status] : null;
        const resolved = Boolean(t.url);
        return (
          <div key={t.id ?? `${t.url}-${i}`}>
            <div className="search-result-row">
              {t.thumbnail && <img src={t.thumbnail} alt="" className="search-thumb" loading="lazy" />}
              <div className="search-meta">
                <div className="search-title">{trackLabel(t)}</div>
                <div className="search-sub">
                  {resolved && t.sourceTitle ? `→ ${t.title} · ` : ''}
                  {t.channel ?? ''}
                  {t.channel && t.durationSec !== null ? ' · ' : ''}
                  {t.durationSec !== null ? formatTimeSec(t.durationSec) : ''}
                </div>
              </div>
              {status && <span className="saved-track-status">{status}</span>}
              {list.source !== 'youtube' && t.id !== undefined && t.status !== 'pending' && (
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  aria-label={`Cambiar ${trackLabel(t)}`}
                  onClick={() => onChange(t.id!)}
                >
                  <Pencil size={12} />
                  Cambiar
                </button>
              )}
              {resolved && (
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  aria-label={`Añadir ${trackLabel(t)} a la cola`}
                  title="Añadir solo esta canción a la cola"
                  onClick={() => onAdd(t)}
                >
                  <ListPlus size={12} />
                  Añadir
                </button>
              )}
            </div>
            {changingId !== null && changingId === t.id && <TrackChanger track={t} onPick={(pick) => onPick(t, pick)} />}
          </div>
        );
      })}
    </div>
  );
}

/** Búsqueda en YouTube para elegir a mano la pista correcta. */
function TrackChanger({ track, onPick }: { track: PlaylistTrack; onPick: (pick: MediaSearchResult) => void }) {
  const [query, setQuery] = useState(trackLabel(track).replace(' - ', ' '));
  const [results, setResults] = useState<MediaSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const search = async () => {
    setSearching(true);
    setError(null);
    try {
      const found = await api.searchMedia(query.trim());
      setResults(found);
      if (found.length === 0) setError('Sin resultados.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error al buscar en YouTube');
    } finally {
      setSearching(false);
    }
  };

  return (
    <div className="saved-track-change">
      <div className="playlist-import-actions">
        <input type="text" value={query} aria-label="Buscar en YouTube" onChange={(e) => setQuery(e.target.value)} />
        <button type="button" className="btn-primary btn-sm" disabled={searching || !query.trim()} onClick={() => void search()}>
          {searching ? 'Buscando…' : 'Buscar'}
        </button>
      </div>
      {error && <small role="alert">{error}</small>}
      {results.map((r) => (
        <div key={r.id} className="search-result-row">
          {r.thumbnail && <img src={r.thumbnail} alt="" className="search-thumb" loading="lazy" />}
          <div className="search-meta">
            <div className="search-title">{r.title}</div>
            <div className="search-sub">
              {r.channel}
              {r.durationSec !== null ? ` · ${formatTimeSec(r.durationSec)}` : ''}
            </div>
          </div>
          <button type="button" className="btn-primary btn-sm" aria-label={`Elegir ${r.title}`} onClick={() => onPick(r)}>
            Elegir
          </button>
        </div>
      ))}
    </div>
  );
}
