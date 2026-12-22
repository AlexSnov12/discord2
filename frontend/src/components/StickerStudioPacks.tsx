import { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, ImageIcon, Pencil, Plus, Trash2, X } from 'lucide-react';
import type { StickerCollection, StickerInfo, StickerPack, User } from '../types/discord.js';
import { StickerCell, StickerThumb } from './StickerCell.js';
import { EmptyState } from './ui/EmptyState.js';

/** A pack being made or edited. */
export interface PackDraft {
  /** null while it is new. */
  id: string | null;
  name: string;
  stickerIds: string[];
  coverId: string | null;
}

/** Where the pack editor picks stickers from. */
export interface PackSources {
  mine: StickerInfo[];
  favorites: StickerInfo[];
  gallery: StickerInfo[];
  base: StickerInfo[];
}

type SourceId = keyof PackSources;
const SOURCE_LABELS: Record<SourceId, string> = { mine: 'Míos', favorites: 'Favoritos', gallery: 'Galería', base: 'Packs base' };

const canEdit = (user: User | null, ownerId: number | null) => !!user && (user.role === 'admin' || ownerId === user.id);

interface StickerStudioPacksProps {
  collections: StickerCollection[];
  basePacks: StickerPack[];
  user: User | null;
  favorites: Set<string>;
  onToggleFavorite: (id: string, value: boolean) => void;
  onToggleBar: (collection: StickerCollection, value: boolean) => void;
  onNew: () => void;
  onEdit: (collection: StickerCollection) => void;
  onDelete: (collection: StickerCollection) => void;
}

/** "Packs" tab: everybody's packs (created here and imported), to add to one's bar. */
export function StickerStudioPacks({
  collections,
  basePacks,
  user,
  favorites,
  onToggleFavorite,
  onToggleBar,
  onNew,
  onEdit,
  onDelete,
}: StickerStudioPacksProps) {
  const [openId, setOpenId] = useState<string | null>(null);

  const grid = (stickers: StickerInfo[]) => (
    <div className="studio-grid">
      {stickers.map((s) => (
        <StickerCell
          key={s.id}
          sticker={s}
          title={s.name ?? undefined}
          label={s.name ? `Sticker ${s.name}` : 'Sticker'}
          favorite={favorites.has(s.id)}
          onToggleFavorite={(value) => onToggleFavorite(s.id, value)}
          onActivate={() => onToggleFavorite(s.id, !favorites.has(s.id))}
        />
      ))}
    </div>
  );

  const cover = (s: StickerInfo | undefined) => (
    <span className="studio-pack-cover" aria-hidden="true">
      {s ? <StickerThumb sticker={s} /> : <ImageIcon size={22} />}
    </span>
  );

  return (
    <div className="studio-packs">
      <div className="studio-toolbar">
        <p className="studio-hint">
          Pon en tu barra de stickers los packs que quieras tener a mano. Los packs base salen siempre.
        </p>
        <button type="button" className="btn-primary btn-sm" onClick={onNew}>
          <Plus size={14} /> Nuevo pack
        </button>
      </div>

      <h3 className="studio-section-label">Packs creados</h3>
      {collections.length === 0 ? (
        <EmptyState
          compact
          art="blank-tape"
          title="Sin packs todavía"
          description="Junta tus stickers favoritos, o los de cualquiera, en un pack."
        />
      ) : (
        <ul className="studio-pack-list">
          {collections.map((c) => {
            const open = openId === c.id;
            return (
              <li key={c.id} className="studio-card studio-pack">
                <div className="studio-pack-head">
                  {cover(c.stickers.find((s) => s.id === c.coverId))}
                  <div className="studio-pack-text">
                    <strong>{c.name}</strong>
                    <small>
                      de {c.username ?? 'autor desconocido'} · {c.stickers.length} stickers
                    </small>
                  </div>
                  <label className="switch-field">
                    <input
                      type="checkbox"
                      role="switch"
                      className="ui-switch"
                      checked={c.inBar}
                      aria-label={`Pack ${c.name} en mi barra`}
                      onChange={(e) => onToggleBar(c, e.target.checked)}
                    />
                    <span>En mi barra</span>
                  </label>
                  <div className="btn-group" role="group" aria-label={`Acciones del pack ${c.name}`}>
                    <button type="button" className={`btn-ghost btn-sm ${open ? 'active' : ''}`} aria-expanded={open} onClick={() => setOpenId(open ? null : c.id)}>
                      {open ? 'Ocultar' : 'Ver'}
                    </button>
                    {canEdit(user, c.userId) && (
                      <>
                        <button type="button" className="btn-ghost btn-sm" aria-label={`Editar el pack ${c.name}`} onClick={() => onEdit(c)}>
                          <Pencil size={14} /> <span>Editar</span>
                        </button>
                        <button type="button" className="btn-ghost btn-sm" aria-label={`Borrar el pack ${c.name}`} onClick={() => onDelete(c)}>
                          <Trash2 size={14} /> <span>Borrar</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>
                {open && (c.stickers.length ? grid(c.stickers) : <p className="studio-hint">Este pack se ha quedado vacío.</p>)}
              </li>
            );
          })}
        </ul>
      )}

      {basePacks.length > 0 && (
        <>
          <h3 className="studio-section-label">Packs base</h3>
          <ul className="studio-pack-list">
            {basePacks.map((p) => {
              const open = openId === p.id;
              return (
                <li key={p.id} className="studio-card studio-pack">
                  <div className="studio-pack-head">
                    {cover(p.stickers[0])}
                    <div className="studio-pack-text">
                      <strong>{p.name}</strong>
                      <small>
                        {p.author ?? p.username ?? 'Importado'} · {p.stickers.length} stickers · siempre en la barra
                      </small>
                    </div>
                    <button type="button" className={`btn-ghost btn-sm ${open ? 'active' : ''}`} aria-expanded={open} onClick={() => setOpenId(open ? null : p.id)}>
                      {open ? 'Ocultar' : 'Ver'}
                    </button>
                  </div>
                  {open && grid(p.stickers)}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}

interface PackEditorProps {
  draft: PackDraft;
  onChange: (draft: PackDraft) => void;
  sources: PackSources;
  /** Any sticker the editor may show, by id. */
  lookup: Map<string, StickerInfo>;
  maxSize: number;
  busy: boolean;
  error: string | null;
  onSave: () => void;
  onCancel: () => void;
  onCreateSticker: () => void;
}

/** Name, chosen stickers (ordered), cover and where to pick them from. */
export function PackEditor({ draft, onChange, sources, lookup, maxSize, busy, error, onSave, onCancel, onCreateSticker }: PackEditorProps) {
  const [source, setSource] = useState<SourceId>(sources.mine.length ? 'mine' : 'gallery');
  const chosen = useMemo(() => new Set(draft.stickerIds), [draft.stickerIds]);
  const coverId = draft.coverId && chosen.has(draft.coverId) ? draft.coverId : (draft.stickerIds[0] ?? null);
  const full = draft.stickerIds.length >= maxSize;

  const toggle = (id: string) =>
    onChange({
      ...draft,
      stickerIds: chosen.has(id) ? draft.stickerIds.filter((x) => x !== id) : full ? draft.stickerIds : [...draft.stickerIds, id],
    });
  const move = (index: number, by: -1 | 1) => {
    const ids = [...draft.stickerIds];
    const to = index + by;
    if (to < 0 || to >= ids.length) return;
    [ids[index], ids[to]] = [ids[to]!, ids[index]!];
    onChange({ ...draft, stickerIds: ids });
  };

  return (
    <div className="studio-editor">
      <div className="studio-card studio-editor-main">
        <h3 className="studio-heading">{draft.id ? 'Editar pack' : 'Nuevo pack'}</h3>
        <input
          placeholder="Nombre del pack"
          aria-label="Nombre del pack"
          maxLength={40}
          value={draft.name}
          onChange={(e) => onChange({ ...draft, name: e.target.value })}
        />
        <p className="studio-hint">
          Elegidos: {draft.stickerIds.length} de {maxSize}. La portada es el sticker marcado; si no eliges, el primero.
        </p>
        {draft.stickerIds.length === 0 ? (
          <p className="studio-hint">Aún no has elegido stickers: tócalos abajo para añadirlos.</p>
        ) : (
          <ol className="studio-chosen" aria-label="Stickers del pack">
            {draft.stickerIds.map((id, i) => {
              const s = lookup.get(id);
              const isCover = id === coverId;
              return (
                <li key={id} className={`studio-chosen-item${isCover ? ' is-cover' : ''}`}>
                  <span className="studio-chosen-thumb">{s ? <StickerThumb sticker={s} /> : null}</span>
                  {isCover && <span className="studio-cover-tag">Portada</span>}
                  <div className="studio-chosen-actions">
                    <button type="button" className="icon-btn-sm" aria-label="Mover antes" disabled={i === 0} onClick={() => move(i, -1)}>
                      <ChevronLeft size={14} />
                    </button>
                    <button
                      type="button"
                      className={`icon-btn-sm ${isCover ? 'active' : ''}`}
                      aria-label="Usar como portada"
                      aria-pressed={isCover}
                      onClick={() => onChange({ ...draft, coverId: id })}
                    >
                      <ImageIcon size={14} />
                    </button>
                    <button type="button" className="icon-btn-sm" aria-label="Quitar del pack" onClick={() => toggle(id)}>
                      <X size={14} />
                    </button>
                    <button type="button" className="icon-btn-sm" aria-label="Mover después" disabled={i === draft.stickerIds.length - 1} onClick={() => move(i, 1)}>
                      <ChevronRight size={14} />
                    </button>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
        {error && (
          <div className="alert-banner" role="alert">
            {error}
          </div>
        )}
        <div className="studio-row studio-row-end">
          <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={onCancel}>
            Cancelar
          </button>
          <button
            type="button"
            className="btn-primary btn-sm"
            disabled={busy || !draft.name.trim() || draft.stickerIds.length === 0}
            onClick={onSave}
          >
            {busy ? 'Guardando…' : draft.id ? 'Guardar cambios' : 'Crear pack'}
          </button>
        </div>
      </div>

      <div className="studio-card studio-editor-source">
        <div className="studio-toolbar">
          <div className="btn-group" role="group" aria-label="Elegir stickers de">
            {(Object.keys(SOURCE_LABELS) as SourceId[]).map((id) => (
              <button
                key={id}
                type="button"
                className={`btn-ghost btn-sm ${source === id ? 'active' : ''}`}
                aria-pressed={source === id}
                onClick={() => setSource(id)}
              >
                {SOURCE_LABELS[id]} <span className="pill-quality">{sources[id].length}</span>
              </button>
            ))}
          </div>
          <button type="button" className="btn-ghost btn-sm" onClick={onCreateSticker}>
            <Plus size={14} /> Crear sticker aquí
          </button>
        </div>
        {full && <p className="studio-hint">El pack está lleno ({maxSize}). Quita alguno para añadir otros.</p>}
        {sources[source].length === 0 ? (
          <p className="studio-hint">No hay stickers aquí.</p>
        ) : (
          <div className="studio-grid">
            {sources[source].map((s) => (
              <StickerCell
                key={s.id}
                sticker={s}
                title={s.name ?? undefined}
                label={`${chosen.has(s.id) ? 'Quitar' : 'Añadir'} ${s.name ?? 'sticker'}`}
                pressed={chosen.has(s.id)}
                disabled={!chosen.has(s.id) && full}
                onActivate={() => toggle(s.id)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
