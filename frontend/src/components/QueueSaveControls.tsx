import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Bookmark, Check, ListPlus } from 'lucide-react';
import { api } from '../api/client.js';
import type { PlaylistItem, SavedPlaylistSummary } from '../types/discord.js';

/** "Guardar" en la cabecera de la cola: guarda la cola actual como playlist nueva. */
export function SaveQueueButton({ queue, onSaved }: { queue: PlaylistItem[]; onSaved?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  const save = async () => {
    const suggested = `Cola ${new Date().toLocaleDateString('es')}`;
    const name = window.prompt('Nombre de la nueva playlist', suggested)?.trim();
    if (!name) return;
    setBusy(true);
    try {
      await api.saveQueueAsPlaylist(
        name,
        queue.map((item) => ({ url: item.url, title: item.title })),
      );
      setDone(true);
      window.setTimeout(() => setDone(false), 2000);
      onSaved?.();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : 'No se pudo guardar la cola');
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      className="btn-ghost btn-xs"
      disabled={busy || queue.length === 0}
      title="Guardar la cola actual como playlist"
      onClick={() => void save()}
    >
      {done ? <Check size={13} /> : <Bookmark size={13} />} {done ? 'Guardada' : 'Guardar'}
    </button>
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

  // The queue scrolls (overflow), so the menu is fixed to the viewport next to the button.
  const toggle = () => {
    if (!open) {
      const rect = rootRef.current?.getBoundingClientRect();
      if (rect) {
        const openUp = rect.bottom + 260 > window.innerHeight;
        setMenuStyle({
          position: 'fixed',
          right: Math.max(8, window.innerWidth - rect.right),
          ...(openUp ? { bottom: window.innerHeight - rect.top + 4 } : { top: rect.bottom + 4 }),
        });
      }
    }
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
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      cancelled = true;
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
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
