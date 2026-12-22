import { useEffect, useMemo, useState } from 'react';
import { Pencil, Star, Trash2 } from 'lucide-react';
import { stickerSoundUrl } from '../api/client.js';
import type { StickerGalleryAuthor, StickerInfo, User } from '../types/discord.js';
import { Avatar } from './Avatar.js';
import { StickerCell } from './StickerCell.js';
import { EmptyState } from './ui/EmptyState.js';

interface StickerStudioGalleryProps {
  authors: StickerGalleryAuthor[];
  user: User | null;
  favorites: Set<string>;
  onToggleFavorite: (id: string, value: boolean) => void;
  onRename: (id: string, name: string) => Promise<void>;
  onDelete: (sticker: StickerInfo) => Promise<void>;
  onCreate: () => void;
}

/** Accent and case insensitive. */
export const normText = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** "Galería" tab: every sticker made by people, grouped by author, for anyone to star. */
export function StickerStudioGallery({ authors, user, favorites, onToggleFavorite, onRename, onDelete, onCreate }: StickerStudioGalleryProps) {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<{ sticker: StickerInfo; author: StickerGalleryAuthor } | null>(null);
  const [renameTo, setRenameTo] = useState('');

  const shown = useMemo(() => {
    const q = normText(query.trim());
    if (!q) return authors;
    return authors.flatMap((a) => {
      if (normText(a.username).includes(q)) return [a];
      const stickers = a.stickers.filter((s) => normText(s.name ?? '').includes(q));
      return stickers.length ? [{ ...a, stickers }] : [];
    });
  }, [authors, query]);

  // A sticker that left the gallery (deleted, or by someone else) is no longer selected.
  useEffect(() => {
    if (!selected) return;
    const still = authors.find((a) => a.userId === selected.author.userId)?.stickers.find((s) => s.id === selected.sticker.id);
    if (!still) setSelected(null);
    else if (still !== selected.sticker) setSelected({ sticker: still, author: selected.author });
  }, [authors, selected]);

  useEffect(() => setRenameTo(selected?.sticker.name ?? ''), [selected?.sticker.id, selected?.sticker.name]);

  if (authors.length === 0) {
    return (
      <EmptyState
        art="blank-tape"
        title="Galería en blanco"
        description="Nadie ha creado stickers todavía. Estrena la galería con el primero."
        actions={
          <button type="button" className="btn-primary" onClick={onCreate}>
            Crear sticker
          </button>
        }
      />
    );
  }

  const canManage = selected && user && (user.role === 'admin' || selected.author.userId === user.id);
  const total = authors.reduce((n, a) => n + a.stickers.length, 0);

  return (
    <div className="studio-gallery">
      <div className="studio-toolbar">
        <input
          type="search"
          placeholder="Buscar por nombre o autor…"
          aria-label="Buscar stickers por nombre o autor"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <span className="pill-quality">
          {total} stickers · {authors.length} {authors.length === 1 ? 'autor' : 'autores'}
        </span>
      </div>

      {shown.length === 0 && <p className="studio-hint">Sin resultados.</p>}
      {shown.map((a) => (
        <section key={a.userId} className="studio-author" aria-label={`Stickers de ${a.username}`}>
          <h3 className="studio-author-name">
            <Avatar name={a.username} className="small" />
            <span>{a.username}</span>
            <small className="pill-quality">{a.stickers.length}</small>
          </h3>
          <div className="studio-grid">
            {a.stickers.map((s) => (
              <StickerCell
                key={s.id}
                sticker={s}
                title={s.name ?? undefined}
                label={s.name ? `Sticker ${s.name}` : 'Sticker'}
                favorite={favorites.has(s.id)}
                onToggleFavorite={(value) => onToggleFavorite(s.id, value)}
                pressed={selected?.sticker.id === s.id}
                onActivate={() => setSelected(selected?.sticker.id === s.id ? null : { sticker: s, author: a })}
              />
            ))}
          </div>
        </section>
      ))}

      {selected && (
        <div className="studio-card studio-selection" role="region" aria-label="Sticker elegido">
          <div className="studio-selection-text">
            <strong>{selected.sticker.name ?? 'Sticker'}</strong>
            <small>de {selected.author.username}</small>
          </div>
          {selected.sticker.hasSound && (
            <audio controls preload="none" src={stickerSoundUrl(selected.sticker.id)} aria-label="Escuchar el sonido" />
          )}
          <button
            type="button"
            className={`btn-ghost btn-sm ${favorites.has(selected.sticker.id) ? 'active' : ''}`}
            aria-pressed={favorites.has(selected.sticker.id)}
            onClick={() => onToggleFavorite(selected.sticker.id, !favorites.has(selected.sticker.id))}
          >
            <Star size={14} fill={favorites.has(selected.sticker.id) ? 'currentColor' : 'none'} />
            {favorites.has(selected.sticker.id) ? 'En favoritos' : 'Añadir a favoritos'}
          </button>
          {canManage && (
            <>
              <span className="toolbar-sep" aria-hidden="true" />
              <input
                aria-label="Nuevo nombre"
                maxLength={40}
                value={renameTo}
                onChange={(e) => setRenameTo(e.target.value)}
              />
              <button
                type="button"
                className="btn-ghost btn-sm"
                disabled={!renameTo.trim() || renameTo.trim() === selected.sticker.name}
                onClick={() => void onRename(selected.sticker.id, renameTo.trim())}
              >
                <Pencil size={14} /> Renombrar
              </button>
              <button type="button" className="btn-danger btn-sm" onClick={() => void onDelete(selected.sticker)}>
                <Trash2 size={14} /> Borrar
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
