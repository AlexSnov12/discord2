import { useCallback, useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { Bookmark, Check, ListPlus } from 'lucide-react';
import { api } from '../api/client.js';
import { feedback } from '../utils/feedback.js';
import type { PlaylistItem, SavedPlaylistSummary } from '../types/discord.js';

/** Posición fija junto a un ancla (la cola tiene scroll y recortaría un menú absoluto). */
function popoverStyle(anchor: HTMLElement | null, height = 260): CSSProperties {
  const rect = anchor?.getBoundingClientRect();
  if (!rect) return {};
  const openUp = rect.bottom + height > window.innerHeight;
  return {
    position: 'fixed',
    right: Math.max(8, window.innerWidth - rect.right),
    ...(openUp ? { bottom: window.innerHeight - rect.top + 4 } : { top: rect.bottom + 4 }),
  };
}

/** Cierra un popover al pulsar fuera o con Escape. */
function useDismiss(open: boolean, rootRef: React.RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, rootRef, close]);
}

/**
 * "Guardar" en la cabecera de la cola: guarda la cola actual como playlist nueva.
 * El nombre se pide en un campo propio: la app de escritorio (Electron) no soporta window.prompt.
 */
export function SaveQueueButton({ queue, onSaved }: { queue: PlaylistItem[]; onSaved?: () => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [style, setStyle] = useState<CSSProperties>({});
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, rootRef, close);

  const toggle = () => {
    if (!open) {
      setName(`Cola ${new Date().toLocaleDateString('es')}`);
      setError(null);
      setStyle(popoverStyle(rootRef.current, 140));
    }
    setOpen((v) => !v);
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    try {
      await api.saveQueueAsPlaylist(
        trimmed,
        queue.map((item) => ({ url: item.url, title: item.title })),
      );
      setOpen(false);
      setDone(true);
      feedback('playlistSave');
      window.setTimeout(() => setDone(false), 2000);
      onSaved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo guardar la cola');
      feedback('error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="queue-save-anchor" ref={rootRef}>
      <button
        type="button"
        className="btn-ghost btn-xs"
        disabled={queue.length === 0}
        aria-expanded={open}
        title="Guardar la cola actual como playlist"
        onClick={toggle}
      >
        {done ? <Check size={13} /> : <Bookmark size={13} />} {done ? 'Guardada' : 'Guardar'}
      </button>
      {open && (
        <form className="queue-save-menu queue-save-form" style={style} onSubmit={(e) => void save(e)}>
          <label>
            <small>Nombre de la nueva playlist ({queue.length} canciones)</small>
            <input
              type="text"
              value={name}
              maxLength={120}
              autoFocus
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          {error && <p className="error-text">{error}</p>}
          <div className="queue-save-form-actions">
            <button type="button" className="btn-ghost btn-xs" onClick={close}>
              Cancelar
            </button>
            <button type="submit" className="btn-primary btn-xs" disabled={busy || !name.trim()}>
              {busy ? 'Guardando…' : 'Guardar playlist'}
            </button>
          </div>
        </form>
      )}
    </span>
  );
}

/** Botón por canción de la cola: la añade al final de una de las playlists guardadas. */
export function AddToSavedButton({ item, onAdded }: { item: PlaylistItem; onAdded?: () => void }) {
  const [open, setOpen] = useState(false);
  const [lists, setLists] = useState<SavedPlaylistSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [addedTo, setAddedTo] = useState<number | null>(null);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({});
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, rootRef, close);

  const toggle = () => {
    if (!open) setMenuStyle(popoverStyle(rootRef.current));
    setOpen((v) => !v);
  };

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setError(null);
    setAddedTo(null);
    api
      .listSavedPlaylists()
      .then((l) => !cancelled && setLists(l))
      .catch((err) => !cancelled && setError(err instanceof Error ? err.message : 'No se pudieron cargar las playlists'));
    return () => {
      cancelled = true;
    };
  }, [open]);

  const add = async (list: SavedPlaylistSummary) => {
    try {
      await api.addTrackToSavedPlaylist(list.id, { url: item.url, title: item.title });
      setAddedTo(list.id);
      onAdded?.();
      window.setTimeout(() => setOpen(false), 700);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo añadir');
    }
  };

  return (
    <span className="queue-save-anchor" ref={rootRef}>
      <button
        type="button"
        className="icon-btn-sm"
        aria-label={`Guardar ${item.title} en una playlist`}
        aria-expanded={open}
        title="Añadir a una playlist guardada"
        onClick={toggle}
      >
        <ListPlus size={14} />
      </button>
      {open && (
        <div className="queue-save-menu" role="menu" aria-label="Playlists guardadas" style={menuStyle}>
          {error && <p className="error-text">{error}</p>}
          {!error && lists === null && <p className="muted-text">Cargando…</p>}
          {lists?.length === 0 && <p className="muted-text">No hay playlists guardadas.</p>}
          {lists?.map((l) => (
            <button key={l.id} type="button" role="menuitem" onClick={() => void add(l)}>
              {addedTo === l.id ? <Check size={13} /> : <ListPlus size={13} />}
              <span>{l.name}</span>
              <small>{l.trackCount}</small>
            </button>
          ))}
        </div>
      )}
    </span>
  );
}
