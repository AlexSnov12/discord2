import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react";
import {
  Grid2x2,
  Grid3x3,
  Layers,
  LayoutGrid,
  Pencil,
  Plus,
  Square,
  Star,
  Trash2,
  Upload,
  UserRound,
  Volume2,
  X,
} from "lucide-react";
import { api } from "../api/client.js";
import {
  refreshStickerFavorites,
  setStickerFavorite as setFavoriteSticker,
  useStickerFavorites,
} from "../utils/stickerFavorites.js";
import {
  STICKER_GRID_SIZES,
  setStickerGridSize,
  useStickerGridSize,
  type StickerGridSize,
} from "../utils/stickerGridSize.js";
import { StickerCreator } from "./StickerCreator.js";
import { StickerCell, StickerThumb } from "./StickerCell.js";

export { StickerThumb } from "./StickerCell.js";
import type { StickerCollection, StickerInfo, StickerPack, User } from "../types/discord.js";
import { useWindowsUiVisible } from "../utils/windowVisibility.js";
import { invalidateStickerSound } from "../utils/stickerSound.js";

interface StickerPickerProps {
  user: User | null;
  onPick: (sticker: StickerInfo) => void;
  onClose: () => void;
  disabled?: boolean;
  /** Notice shown above the grid (e.g. an active reaction cooldown). */
  notice?: string | null;
  /** 'bar' renders a compact full-width horizontal strip (3 rows) with mouse-wheel horizontal scroll. */
  layout?: "popover" | "bar";
}

/**
 * Packs from the last load, kept for the whole session: reopening the picker shows them at once
 * and refreshes in the background (stale-while-revalidate) instead of a blank "Cargando…".
 */
let packsCache: StickerPack[] | null = null;
let packsLoading: Promise<StickerPack[]> | null = null;

function fetchPacks(): Promise<StickerPack[]> {
  if (!packsLoading) {
    packsLoading = api
      .listStickers()
      .then((list) => {
        packsCache = list;
        return list;
      })
      .finally(() => {
        packsLoading = null;
      });
  }
  return packsLoading;
}

/** Packs made in the Stickers activity that the user put in their bar (same caching as above). */
let barCache: StickerCollection[] | null = null;

function fetchBar(): Promise<StickerCollection[]> {
  return api
    .listStickerCollections(true)
    .then((list) => (barCache = list))
    .catch(() => barCache ?? []);
}

/** Warm metadata after login; media is loaded by thumbnails when they enter view. */
export function preloadStickers(): void {
  void fetchPacks().catch(() => undefined);
  void refreshStickerFavorites();
}

/** Test helper: forget the cached packs. */
export function resetStickerPacksCache(): void {
  packsCache = null;
  packsLoading = null;
  barCache = null;
}

export const ALL_TAB_ID = "__all__";
export const FAV_TAB_ID = "__fav__";
export const MINE_TAB_ID = "__mine__";
export const BASE_TAB_ID = "__base__";
/** Tabs of the created packs in the bar are "col:<id>". */
const COLLECTION_TAB_PREFIX = "col:";
/** Stickers rendered per step in the "Todos" view; more are appended while scrolling. */
export const ALL_PAGE_SIZE = 120;

const GRID_ICONS: Record<StickerGridSize, typeof Grid3x3> = {
  normal: Grid3x3,
  medium: Grid2x2,
  large: Square,
};
/** In the call bar the size is the number of rows, so the titles say so. */
const GRID_BAR_TITLES: Record<StickerGridSize, string> = {
  normal: "Pequeños (3 filas)",
  medium: "Medianos (2 filas)",
  large: "Grandes (1 fila)",
};
/** Changes when the cells change size, so animated stills are redrawn sharp. */
const GRID_RESOLUTION: Record<StickerGridSize, number> = { normal: 1, medium: 2, large: 3 };

/** Normalizes text for accent/case-insensitive matching. */
const norm = (t: string) =>
  t
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

export function StickerPicker({
  user,
  onPick,
  onClose,
  disabled,
  notice,
  layout = "popover",
}: StickerPickerProps) {
  const isBar = layout === "bar";
  const thumbnailsActive = useWindowsUiVisible();
  const gridSize = useStickerGridSize(layout);
  const [packs, setPacks] = useState<StickerPack[] | null>(() => packsCache);
  const [bar, setBar] = useState<StickerCollection[]>(() => barCache ?? []);
  // Always open on Favoritos: it is the quickest way to react with the usual stickers.
  const [activeId, setActiveId] = useState<string | null>(FAV_TAB_ID);
  const [basePackId, setBasePackId] = useState<string>(ALL_TAB_ID);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const soundFileRef = useRef<HTMLInputElement | null>(null);
  const [editSounds, setEditSounds] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const { ids: favorites, infos: favInfos } = useStickerFavorites();
  const [mine, setMine] = useState<StickerInfo[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [renameTo, setRenameTo] = useState("");
  const [query, setQuery] = useState("");
  const [visible, setVisible] = useState(ALL_PAGE_SIZE);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const list = await fetchPacks();
      setPacks(list);
      setActiveId((current) =>
        current === ALL_TAB_ID ||
        current === FAV_TAB_ID ||
        current === MINE_TAB_ID ||
        current === BASE_TAB_ID ||
        current?.startsWith(COLLECTION_TAB_PREFIX)
          ? current
          : BASE_TAB_ID,
      );
    } catch (err) {
      setPacks((prev) => prev ?? []);
      setError(
        err instanceof Error
          ? err.message
          : "No se pudieron cargar los stickers",
      );
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let alive = true;
    void fetchBar().then((list) => alive && setBar(list));
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    void refreshStickerFavorites();
  }, []);

  const loadMine = useCallback(async () => {
    try {
      setMine(await api.listMyStickers());
    } catch (err) {
      setMine((cur) => cur ?? []);
      setError(err instanceof Error ? err.message : "No se pudieron cargar tus stickers");
    }
  }, []);

  const toggleFavorite = useCallback(async (id: string, value: boolean) => {
    try {
      await setFavoriteSticker(id, value);
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo actualizar el favorito");
    }
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node))
        onClose();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [onClose]);

  const handleImport = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const pack = await api.importStickerPack(file);
      setPacks((prev) => {
        const next = [...(prev ?? []), pack];
        packsCache = next;
        return next;
      });
      setActiveId(BASE_TAB_ID);
      setBasePackId(pack.id);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "No se pudo importar el paquete",
      );
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (pack: StickerPack) => {
    if (!window.confirm(`¿Borrar el paquete "${pack.name}" para todos?`))
      return;
    try {
      await api.deleteStickerPack(pack.id);
      for (const sticker of pack.stickers) invalidateStickerSound(sticker.id);
      await load();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "No se pudo borrar el paquete",
      );
    }
  };

  const handleSoundFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !selectedId) return;
    setBusy(true);
    setError(null);
    try {
      await api.putStickerSound(selectedId, file);
      invalidateStickerSound(selectedId);
      await Promise.all([load(), loadMine()]);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "No se pudo asignar el sonido",
      );
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveSound = async () => {
    if (!selectedId) return;
    try {
      await api.deleteStickerSound(selectedId);
      invalidateStickerSound(selectedId);
      await Promise.all([load(), loadMine()]);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "No se pudo quitar el sonido",
      );
    }
  };

  const showAll = activeId === ALL_TAB_ID;
  const showFav = activeId === FAV_TAB_ID;
  const favSet = useMemo(() => new Set(favorites), [favorites]);
  const showMine = activeId === MINE_TAB_ID;
  const showBase = activeId === BASE_TAB_ID;
  const shownCollection = activeId?.startsWith(COLLECTION_TAB_PREFIX)
    ? (bar.find((c) => COLLECTION_TAB_PREFIX + c.id === activeId) ?? null)
    : null;
  const basePacks = packs ?? [];
  const selectedBasePack = useMemo(() => {
    if (basePacks.length === 1) return basePacks[0]!;
    if (basePackId === ALL_TAB_ID) return null;
    return basePacks.find((p) => p.id === basePackId) ?? null;
  }, [basePacks, basePackId]);
  const baseStickers = useMemo(() => {
    if (selectedBasePack) {
      return selectedBasePack.stickers.map((sticker) => ({
        sticker,
        packName: selectedBasePack.name,
      }));
    }
    const out: Array<{ sticker: StickerInfo; packName: string }> = [];
    for (const p of basePacks) {
      for (const sticker of p.stickers) out.push({ sticker, packName: p.name });
    }
    return out;
  }, [basePacks, selectedBasePack]);

  const [stripEl, setStripEl] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isBar || !stripEl) return;
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0 || Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;
      if (stripEl.scrollWidth <= stripEl.clientWidth) return;
      const scale = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? stripEl.clientWidth : 1;
      stripEl.scrollLeft += e.deltaY * scale;
      e.preventDefault();
    };
    stripEl.addEventListener("wheel", onWheel, { passive: false });
    return () => stripEl.removeEventListener("wheel", onWheel);
  }, [isBar, stripEl]);
  const favStickers = useMemo(() => {
    const byId = new Map<string, { sticker: StickerInfo; packName: string }>();
    for (const f of favInfos.values()) byId.set(f.id, { sticker: f, packName: f.packName });
    for (const p of [...(packs ?? []), ...bar])
      for (const sticker of p.stickers)
        byId.set(sticker.id, { sticker, packName: p.name });
    return favorites.flatMap((id) => byId.get(id) ?? []);
  }, [packs, bar, favorites, favInfos]);
  useEffect(() => {
    if (showMine) void loadMine();
  }, [showMine, loadMine]);
  const selectedMine = showMine ? (mine?.find((m) => m.id === selectedId) ?? null) : null;
  useEffect(() => {
    setRenameTo(selectedMine?.name ?? "");
  }, [selectedMine?.id, selectedMine?.name]);

  const handleRename = async () => {
    if (!selectedMine || !renameTo.trim()) return;
    try {
      await api.renameSticker(selectedMine.id, renameTo.trim());
      await loadMine();
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo renombrar");
    }
  };

  const handleDeleteMine = async () => {
    if (
      !selectedMine ||
      !window.confirm(
        `¿Borrar «${selectedMine.name ?? "Sticker"}»? Se quitará de la galería y de los packs; quien lo tenga en favoritos lo conservará.`,
      )
    )
      return;
    try {
      await api.deleteSticker(selectedMine.id);
      invalidateStickerSound(selectedMine.id);
      setSelectedId(null);
      await Promise.all([loadMine(), refreshStickerFavorites()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo borrar el sticker");
    }
  };

  const canDelete = (p: StickerPack) =>
    !!user && (user.role === "admin" || p.userId === user.id);
  const allStickers = useMemo(() => {
    const q = norm(query.trim());
    const out: Array<{ sticker: StickerInfo; packName: string }> = [];
    for (const p of packs ?? []) {
      if (q && !norm(p.name).includes(q) && !norm(p.author ?? "").includes(q))
        continue;
      for (const sticker of p.stickers) out.push({ sticker, packName: p.name });
    }
    return out;
  }, [packs, query]);
  const shown = showAll ? allStickers.slice(0, visible) : [];
  const hasMore = showAll && visible < allStickers.length;

  useEffect(() => {
    setVisible(ALL_PAGE_SIZE);
  }, [query, showAll]);

  useEffect(() => {
    const node = sentinelRef.current;
    if (!hasMore || !node || typeof IntersectionObserver === "undefined")
      return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting))
        setVisible((v) => v + ALL_PAGE_SIZE);
    });
    io.observe(node);
    return () => io.disconnect();
  }, [hasMore, visible]);

  const renderCell = (
    s: StickerInfo,
    title: string | undefined,
    editable: boolean,
  ) => (
    <StickerCell
      key={s.id}
      sticker={s}
      title={title}
      favorite={favSet.has(s.id)}
      onToggleFavorite={(value) => void toggleFavorite(s.id, value)}
      pressed={editable && editSounds ? selectedId === s.id : undefined}
      disabled={disabled && !(editable && editSounds)}
      onActivate={() => (editable && editSounds ? setSelectedId(s.id) : onPick(s))}
      resolution={GRID_RESOLUTION[gridSize]}
      active={thumbnailsActive}
    />
  );

  return (
    <div
      className={`sticker-picker${isBar ? " is-bar" : ""}${creating ? " is-creating" : ""}`}
      data-grid={gridSize}
      ref={rootRef}
      role="dialog"
      aria-label="Stickers"
    >
      <div className="sticker-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={showAll}
          aria-label="Todos"
          title={`Todos los stickers${packs ? ` (${packs.reduce((n, p) => n + p.stickers.length, 0)})` : ""}`}
          className={`sticker-tab ${showAll ? "active" : ""}`}
          onClick={() => {
            setActiveId(ALL_TAB_ID);
            setEditSounds(false);
            setSelectedId(null);
          }}
        >
          <LayoutGrid size={16} />
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={showFav}
          aria-label="Favoritos"
          title={`Favoritos (${favStickers.length})`}
          className={`sticker-tab ${showFav ? "active" : ""}`}
          onClick={() => {
            setActiveId(FAV_TAB_ID);
            setEditSounds(false);
            setSelectedId(null);
            void refreshStickerFavorites();
          }}
        >
          <Star size={16} />
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={showMine}
          aria-label="Mis stickers"
          title="Mis stickers"
          className={`sticker-tab ${showMine ? "active" : ""}`}
          onClick={() => {
            setActiveId(MINE_TAB_ID);
            setEditSounds(false);
            setSelectedId(null);
            setCreating(false);
          }}
        >
          <UserRound size={16} />
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={showBase}
          aria-label="Stikers base"
          title={`Stikers base (${basePacks.reduce((n, p) => n + p.stickers.length, 0)})`}
          className={`sticker-tab sticker-tab-label ${showBase ? "active" : ""}`}
          onClick={() => {
            setActiveId(BASE_TAB_ID);
            setEditSounds(false);
            setSelectedId(null);
          }}
        >
          <Layers size={15} />
          <span>Stikers base</span>
        </button>
        {bar.map((c) => {
          const cover = c.stickers.find((st) => st.id === c.coverId) ?? c.stickers[0];
          const id = COLLECTION_TAB_PREFIX + c.id;
          return (
            <button
              key={c.id}
              type="button"
              role="tab"
              aria-selected={activeId === id}
              aria-label={`Pack ${c.name}`}
              title={`${c.name} (${c.stickers.length})`}
              className={`sticker-tab sticker-tab-cover ${activeId === id ? "active" : ""}`}
              onClick={() => {
                setActiveId(id);
                setEditSounds(false);
                setSelectedId(null);
              }}
            >
              {cover ? <StickerThumb sticker={cover} active={thumbnailsActive} /> : <Layers size={15} />}
            </button>
          );
        })}
        <button
          type="button"
          className="sticker-tab sticker-import"
          title="Importar paquete .wastickers o .zip"
          aria-label="Importar paquete"
          disabled={busy}
          onClick={() => fileRef.current?.click()}
        >
          <Upload size={16} />
        </button>
        {isBar && notice && (
          <span className="sticker-notice-inline" role="status">
            {notice}
          </span>
        )}
        <div
          className="btn-group sticker-size-group"
          role="group"
          aria-label="Tamaño de los stickers"
        >
          {STICKER_GRID_SIZES.map(({ value, label }) => {
            const Icon = GRID_ICONS[value];
            return (
              <button
                key={value}
                type="button"
                className={`icon-btn-sm sticker-size-btn ${gridSize === value ? "active" : ""}`}
                aria-label={label}
                aria-pressed={gridSize === value}
                title={isBar ? GRID_BAR_TITLES[value] : label}
                onClick={() => setStickerGridSize(layout, value)}
              >
                <Icon size={14} />
              </button>
            );
          })}
        </div>
        {isBar && (
          <button
            type="button"
            className="icon-btn-sm sticker-close-btn"
            aria-label="Cerrar stickers"
            title="Cerrar (Esc)"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        )}
        <input
          ref={fileRef}
          type="file"
          accept=".wastickers,.zip"
          hidden
          onChange={(e) => void handleImport(e)}
        />
      </div>

      {!isBar && notice && (
        <div className="sticker-notice" role="status">
          {notice}
        </div>
      )}
      {error && (
        <div className="alert-banner" role="alert">
          {error}{" "}
          <button
            type="button"
            className="btn-ghost btn-sm"
            onClick={() => void load()}
          >
            Reintentar
          </button>
        </div>
      )}
      {busy && (
        <div className="sticker-notice" role="status">
          Importando…
        </div>
      )}

      {packs === null ? (
        <p className="sticker-empty">Cargando…</p>
      ) : showMine ? (
        creating ? (
          <StickerCreator
            onCancel={() => setCreating(false)}
            onCreated={(sticker) => {
              setCreating(false);
              setMine((cur) => [...(cur ?? []), sticker]);
            }}
          />
        ) : (
          <>
            <div className="sticker-pack-header">
              <span className="sticker-pack-name">Mis stickers</span>
              <button type="button" className="btn-ghost btn-sm" onClick={() => setCreating(true)}>
                <Plus size={14} /> Crear sticker
              </button>
              {(mine?.length ?? 0) > 0 && (
                <button
                  type="button"
                  className={`icon-btn-sm ${editSounds ? "active" : ""}`}
                  aria-label="Editar mis stickers"
                  aria-pressed={editSounds}
                  title="Editar nombre, sonido o borrar"
                  onClick={() => {
                    setEditSounds((v) => !v);
                    setSelectedId(null);
                  }}
                >
                  <Pencil size={14} />
                </button>
              )}
            </div>
            {mine === null ? (
              <p className="sticker-empty">Cargando…</p>
            ) : mine.length === 0 ? (
              <p className="sticker-empty">
                Aún no has creado stickers. Pulsa «Crear sticker» para hacer uno con tu imagen y, si quieres, un sonido.
                Todos lo verán en la galería de «Creación de stickers» y podrán guardarlo en sus favoritos.
              </p>
            ) : (
              <div className="sticker-grid" ref={setStripEl} data-testid="sticker-grid-mine">
                {mine.map((st) => renderCell(st, st.name ?? undefined, true))}
              </div>
            )}
            {editSounds && selectedMine && (
              <div className="sticker-sound-editor">
                <input
                  className="sticker-search"
                  aria-label="Nombre"
                  maxLength={40}
                  value={renameTo}
                  onChange={(e) => setRenameTo(e.target.value)}
                />
                <button type="button" className="btn-ghost btn-sm" disabled={!renameTo.trim()} onClick={() => void handleRename()}>
                  Renombrar
                </button>
                <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={() => soundFileRef.current?.click()}>
                  {selectedMine.hasSound ? "Cambiar sonido" : "Añadir sonido"}
                </button>
                {selectedMine.hasSound && (
                  <button type="button" className="btn-ghost btn-sm" onClick={() => void handleRemoveSound()}>
                    Quitar sonido
                  </button>
                )}
                <button type="button" className="btn-ghost btn-sm" onClick={() => void handleDeleteMine()}>
                  <Trash2 size={14} /> Borrar
                </button>
                <input
                  ref={soundFileRef}
                  type="file"
                  accept=".mp3,.ogg,.opus,.m4a,audio/*"
                  hidden
                  onChange={(e) => void handleSoundFile(e)}
                />
              </div>
            )}
            {editSounds && !selectedMine && (mine?.length ?? 0) > 0 && <small className="sticker-notice">Elige un sticker para editarlo</small>}
          </>
        )
      ) : shownCollection ? (
        <>
          <div className="sticker-pack-header">
            <span className="sticker-pack-name">{shownCollection.name}</span>
            {shownCollection.username && <small>{shownCollection.username}</small>}
          </div>
          {shownCollection.stickers.length === 0 ? (
            <p className="sticker-empty">Este pack se ha quedado vacío.</p>
          ) : (
            <div className="sticker-grid" ref={setStripEl} data-testid="sticker-grid-collection">
              {shownCollection.stickers.map((st) => renderCell(st, st.name ?? shownCollection.name, false))}
            </div>
          )}
        </>
      ) : showFav ? (
        favStickers.length === 0 ? (
          <p className="sticker-empty">
            Aún no tienes favoritos. Marca con la estrella ★ los stickers que
            quieras tener a mano (también con clic derecho o pulsación larga).
          </p>
        ) : (
          <div className="sticker-grid" ref={setStripEl} data-testid="sticker-grid-fav">
            {favStickers.map(({ sticker, packName }) =>
              renderCell(sticker, packName, false),
            )}
          </div>
        )
      ) : showAll ? (
        <>
          <div className="sticker-pack-header">
            <input
              type="search"
              className="sticker-search"
              placeholder="Buscar paquete…"
              aria-label="Buscar paquete"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <small>{allStickers.length}</small>
          </div>
          {allStickers.length === 0 ? (
            <p className="sticker-empty">Sin resultados</p>
          ) : (
            <div className="sticker-grid" ref={setStripEl} data-testid="sticker-grid-all">
              {shown.map(({ sticker, packName }) =>
                renderCell(sticker, packName, false),
              )}
              {hasMore && (
                <div ref={sentinelRef} className="sticker-more">
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    onClick={() => setVisible((v) => v + ALL_PAGE_SIZE)}
                  >
                    Mostrar más
                  </button>
                </div>
              )}
            </div>
          )}
        </>
      ) : !showBase || basePacks.length === 0 ? (
        <p className="sticker-empty">
          Aún no hay stickers. Importa un paquete .wastickers
        </p>
      ) : (
        <>
          <div className="sticker-pack-header">
            <span className="sticker-pack-name">Stikers base</span>
            {basePacks.length > 1 && (
              <select
                className="sticker-pack-select"
                aria-label="Paquete de stikers base"
                value={selectedBasePack ? selectedBasePack.id : ALL_TAB_ID}
                onChange={(e) => {
                  setBasePackId(e.target.value);
                  setEditSounds(false);
                  setSelectedId(null);
                }}
              >
                <option value={ALL_TAB_ID}>
                  Todos ({basePacks.reduce((n, p) => n + p.stickers.length, 0)})
                </option>
                {basePacks.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.stickers.length})
                  </option>
                ))}
              </select>
            )}
            {selectedBasePack?.author && <small>{selectedBasePack.author}</small>}
            {selectedBasePack && canDelete(selectedBasePack) && (
              <button
                type="button"
                className={`icon-btn-sm ${editSounds ? "active" : ""}`}
                aria-label="Editar sonidos"
                aria-pressed={editSounds}
                title="Asignar sonidos a los stickers"
                onClick={() => {
                  setEditSounds((v) => !v);
                  setSelectedId(null);
                }}
              >
                <Volume2 size={14} />
              </button>
            )}
            {selectedBasePack && canDelete(selectedBasePack) && (
              <button
                type="button"
                className="icon-btn-sm"
                aria-label="Borrar paquete"
                title="Borrar paquete"
                onClick={() => void handleDelete(selectedBasePack)}
              >
                <Trash2 size={14} />
              </button>
            )}
          </div>
          <div className="sticker-grid" ref={setStripEl} data-testid="sticker-grid-base">
            {baseStickers.map(({ sticker, packName }) =>
              renderCell(sticker, packName, Boolean(selectedBasePack)),
            )}
          </div>
          {editSounds && selectedBasePack && canDelete(selectedBasePack) && (
            <div className="sticker-sound-editor">
              {selectedId ? (
                <>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    disabled={busy}
                    onClick={() => soundFileRef.current?.click()}
                  >
                    Subir sonido (mp3, ogg, opus, m4a · máx. 10 s)
                  </button>
                  {selectedBasePack.stickers.find((s) => s.id === selectedId)
                    ?.hasSound && (
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      onClick={() => void handleRemoveSound()}
                    >
                      Quitar sonido
                    </button>
                  )}
                </>
              ) : (
                <small>Elige un sticker para cambiar su sonido</small>
              )}
              <input
                ref={soundFileRef}
                type="file"
                accept=".mp3,.ogg,.opus,.m4a,audio/*"
                hidden
                onChange={(e) => void handleSoundFile(e)}
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}
