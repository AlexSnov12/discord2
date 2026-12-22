import { useCallback, useEffect, useMemo, useState } from 'react';
import { Layers, Palette, Sticker, UsersRound } from 'lucide-react';
import { api } from '../api/client.js';
import type { StickerCollection, StickerGalleryAuthor, StickerInfo, StickerPack, User } from '../types/discord.js';
import { refreshStickerFavorites, setStickerFavorite, useStickerFavorites } from '../utils/stickerFavorites.js';
import { invalidateStickerSound } from '../utils/stickerSound.js';
import { EmptyState } from './ui/EmptyState.js';
import { StickerStudioCreate } from './StickerStudioCreate.js';
import { StickerStudioGallery } from './StickerStudioGallery.js';
import { PackEditor, StickerStudioPacks, type PackDraft, type PackSources } from './StickerStudioPacks.js';

type Tab = 'create' | 'gallery' | 'packs';
const TABS: Array<{ id: Tab; label: string; icon: typeof Palette }> = [
  { id: 'create', label: 'Crear', icon: Palette },
  { id: 'gallery', label: 'Galería', icon: UsersRound },
  { id: 'packs', label: 'Packs', icon: Layers },
];

/** Same default as the server (STICKER_COLLECTION_SIZE_MAX); the server has the last word. */
export const PACK_SIZE_MAX = 60;

/** Server messages that people may see from this view, in Spanish. */
function message(err: unknown, fallback: string): string {
  const text = err instanceof Error ? err.message : '';
  if (/at most \d+ packs/.test(text)) return 'Ya tienes el máximo de packs. Borra alguno para crear otro.';
  if (/at most \d+ stickers/.test(text)) return 'El pack tiene demasiados stickers.';
  if (/bar can hold/.test(text)) return 'Tu barra ya tiene el máximo de packs.';
  if (/Unknown sticker/.test(text)) return 'Alguno de los stickers ya no existe. Revisa el pack.';
  return text || fallback;
}

/**
 * The "Creación de stickers" shared activity: make stickers, browse everyone's by author,
 * and make packs or add anyone's to the sticker bar.
 */
export function StickerStudio({ user }: { user: User | null }) {
  const [tab, setTab] = useState<Tab>('create');
  const [gallery, setGallery] = useState<StickerGalleryAuthor[] | null>(null);
  const [collections, setCollections] = useState<StickerCollection[] | null>(null);
  const [basePacks, setBasePacks] = useState<StickerPack[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [editor, setEditor] = useState<PackDraft | null>(null);
  const [editorBusy, setEditorBusy] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);
  /** Making a sticker from the pack editor: saving adds it to the draft and goes back. */
  const [creatingForPack, setCreatingForPack] = useState(false);
  const { ids: favoriteIds, infos: favoriteInfos } = useStickerFavorites();
  const favorites = useMemo(() => new Set(favoriteIds), [favoriteIds]);

  const load = useCallback(async () => {
    try {
      const [authors, packs, base] = await Promise.all([
        api.listStickerGallery(),
        api.listStickerCollections(),
        api.listStickers(),
      ]);
      setGallery(authors);
      setCollections(packs);
      setBasePacks(base);
      setError(null);
    } catch (err) {
      setGallery((g) => g ?? []);
      setCollections((c) => c ?? []);
      setError(message(err, 'No se pudieron cargar los stickers'));
    }
  }, []);

  useEffect(() => {
    void load();
    void refreshStickerFavorites();
  }, [load]);

  const toggleFavorite = useCallback(async (id: string, value: boolean) => {
    try {
      await setStickerFavorite(id, value);
    } catch (err) {
      setError(message(err, 'No se pudo actualizar el favorito'));
    }
  }, []);

  const lookup = useMemo(() => {
    const map = new Map<string, StickerInfo>();
    for (const f of favoriteInfos.values()) map.set(f.id, f);
    for (const p of basePacks) for (const s of p.stickers) map.set(s.id, s);
    for (const c of collections ?? []) for (const s of c.stickers) map.set(s.id, s);
    for (const a of gallery ?? []) for (const s of a.stickers) map.set(s.id, s);
    return map;
  }, [favoriteInfos, basePacks, collections, gallery]);

  const sources = useMemo<PackSources>(() => {
    const all = (gallery ?? []).flatMap((a) => a.stickers);
    return {
      mine: (gallery ?? []).find((a) => a.userId === user?.id)?.stickers ?? [],
      // Deleted stickers kept in favorites cannot go into a pack.
      favorites: favoriteIds.flatMap((id) => {
        const s = lookup.get(id);
        return s && (all.some((g) => g.id === id) || basePacks.some((p) => p.stickers.some((b) => b.id === id))) ? [s] : [];
      }),
      gallery: all,
      base: basePacks.flatMap((p) => p.stickers),
    };
  }, [gallery, user?.id, favoriteIds, lookup, basePacks]);

  const openEditor = (draft: PackDraft) => {
    setEditorError(null);
    setEditor(draft);
    setTab('packs');
  };

  const saveEditor = async () => {
    if (!editor) return;
    setEditorBusy(true);
    setEditorError(null);
    try {
      const body = { name: editor.name.trim(), stickerIds: editor.stickerIds, coverId: editor.coverId };
      if (editor.id) await api.updateStickerCollection(editor.id, body);
      else await api.createStickerCollection(body);
      setEditor(null);
      await load();
    } catch (err) {
      setEditorError(message(err, 'No se pudo guardar el pack'));
    } finally {
      setEditorBusy(false);
    }
  };

  const deleteCollection = async (c: StickerCollection) => {
    if (!window.confirm(`¿Borrar el pack «${c.name}»? Sus stickers no se borran.`)) return;
    try {
      await api.deleteStickerCollection(c.id);
      await load();
    } catch (err) {
      setError(message(err, 'No se pudo borrar el pack'));
    }
  };

  const toggleBar = async (c: StickerCollection, value: boolean) => {
    setCollections((list) => list?.map((x) => (x.id === c.id ? { ...x, inBar: value } : x)) ?? list);
    try {
      await api.setStickerCollectionInBar(c.id, value);
    } catch (err) {
      setCollections((list) => list?.map((x) => (x.id === c.id ? { ...x, inBar: !value } : x)) ?? list);
      setError(message(err, 'No se pudo cambiar tu barra'));
    }
  };

  const renameSticker = async (id: string, name: string) => {
    try {
      await api.renameSticker(id, name);
      await load();
    } catch (err) {
      setError(message(err, 'No se pudo renombrar'));
    }
  };

  const deleteSticker = async (s: StickerInfo) => {
    const name = s.name ?? 'Sticker';
    if (!window.confirm(`¿Borrar «${name}»? Se quitará de la galería y de los packs; quien lo tenga en favoritos lo conservará.`)) return;
    try {
      await api.deleteSticker(s.id);
      invalidateStickerSound(s.id);
      await Promise.all([load(), refreshStickerFavorites()]);
    } catch (err) {
      setError(message(err, 'No se pudo borrar el sticker'));
    }
  };

  const onCreated = (sticker: StickerInfo) => {
    if (creatingForPack && editor) {
      const ids = editor.stickerIds.length < PACK_SIZE_MAX ? [...editor.stickerIds, sticker.id] : editor.stickerIds;
      setEditor({ ...editor, stickerIds: ids });
      setCreatingForPack(false);
      setTab('packs');
    }
    void load();
  };

  const stickerCount = (gallery ?? []).reduce((n, a) => n + a.stickers.length, 0);
  const loading = gallery === null || collections === null;

  return (
    <section className="panel-stage sticker-studio" aria-label="Creación de stickers">
      <header className="stage-header">
        <div className="stage-title">
          <Sticker size={20} className="accent-icon" />
          <h2>Creación de stickers</h2>
          {!loading && (
            <span className="pill-quality">
              {stickerCount} stickers · {collections.length + basePacks.length} packs
            </span>
          )}
        </div>
        <div className="stage-actions">
          <div className="btn-group" role="tablist" aria-label="Secciones de stickers">
            {TABS.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                role="tab"
                id={`sticker-studio-tab-${id}`}
                aria-selected={tab === id}
                aria-controls="sticker-studio-panel"
                aria-label={label}
                className={`btn-ghost btn-sm ${tab === id ? 'active' : ''}`}
                onClick={() => {
                  setTab(id);
                  if (id !== 'create') setCreatingForPack(false);
                }}
              >
                <Icon size={14} aria-hidden="true" />
                <span>{label}</span>
              </button>
            ))}
          </div>
        </div>
      </header>

      {error && (
        <div className="alert-banner" role="alert">
          {error}{' '}
          <button type="button" className="btn-ghost btn-sm" onClick={() => void load()}>
            Reintentar
          </button>
        </div>
      )}

      <div className="sticker-studio-body" id="sticker-studio-panel" role="tabpanel" aria-labelledby={`sticker-studio-tab-${tab}`}>
        {tab === 'create' ? (
          <StickerStudioCreate
            key={creatingForPack ? 'for-pack' : 'free'}
            forPack={creatingForPack && editor ? editor.name.trim() || 'nuevo' : null}
            onCreated={onCreated}
            onAddToPack={(sticker) => openEditor({ id: null, name: '', stickerIds: [sticker.id], coverId: sticker.id })}
          />
        ) : loading ? (
          <EmptyState art="tape" busy title="Rebobinando" description="Cargando stickers y packs…" />
        ) : tab === 'gallery' ? (
          <StickerStudioGallery
            authors={gallery}
            user={user}
            favorites={favorites}
            onToggleFavorite={(id, value) => void toggleFavorite(id, value)}
            onRename={renameSticker}
            onDelete={deleteSticker}
            onCreate={() => setTab('create')}
          />
        ) : editor ? (
          <PackEditor
            draft={editor}
            onChange={setEditor}
            sources={sources}
            lookup={lookup}
            maxSize={PACK_SIZE_MAX}
            busy={editorBusy}
            error={editorError}
            onSave={() => void saveEditor()}
            onCancel={() => setEditor(null)}
            onCreateSticker={() => {
              setCreatingForPack(true);
              setTab('create');
            }}
          />
        ) : (
          <StickerStudioPacks
            collections={collections}
            basePacks={basePacks}
            user={user}
            favorites={favorites}
            onToggleFavorite={(id, value) => void toggleFavorite(id, value)}
            onToggleBar={(c, value) => void toggleBar(c, value)}
            onNew={() => openEditor({ id: null, name: '', stickerIds: [], coverId: null })}
            onEdit={(c) => openEditor({ id: c.id, name: c.name, stickerIds: c.stickers.map((s) => s.id), coverId: c.coverId })}
            onDelete={(c) => void deleteCollection(c)}
          />
        )}
      </div>
    </section>
  );
}
