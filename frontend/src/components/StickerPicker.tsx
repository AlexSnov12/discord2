import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react";
import { LayoutGrid, Star, Trash2, Upload, Volume2 } from "lucide-react";
import { api, stickerImageUrl } from "../api/client.js";
import type { StickerInfo, StickerPack, User } from "../types/discord.js";

interface StickerPickerProps {
  user: User | null;
  onPick: (sticker: StickerInfo) => void;
  onClose: () => void;
  disabled?: boolean;
  /** Notice shown above the grid (e.g. an active reaction cooldown). */
  notice?: string | null;
}

/**
 * Animated stickers show a single still frame (drawn once on a canvas) so a grid of dozens
 * of animations does not burn CPU; the real animation plays only while hovered/focused.
 */
export function StickerThumb({ sticker }: { sticker: StickerInfo }) {
  const [live, setLive] = useState(false);
  const [stillFailed, setStillFailed] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const animated = sticker.animated;

  useEffect(() => {
    if (!animated || live || stillFailed) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext?.("2d") ?? null;
    if (!canvas || !ctx) {
      setStillFailed(true);
      return;
    }
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      canvas.width = 72;
      canvas.height = 72;
      const scale = Math.min(
        72 / (img.naturalWidth || 72),
        72 / (img.naturalHeight || 72),
      );
      const w = (img.naturalWidth || 72) * scale;
      const h = (img.naturalHeight || 72) * scale;
      ctx.drawImage(img, (72 - w) / 2, (72 - h) / 2, w, h);
    };
    img.onerror = () => !cancelled && setStillFailed(true);
    img.src = stickerImageUrl(sticker.id);
    return () => {
      cancelled = true;
    };
  }, [animated, live, stillFailed, sticker.id]);

  if (!animated || live || stillFailed) {
    return (
      <img
        src={stickerImageUrl(sticker.id)}
        alt=""
        loading="lazy"
        draggable={false}
      />
    );
  }
  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      onMouseEnter={() => setLive(true)}
    />
  );
}

export const ALL_TAB_ID = "__all__";
export const FAV_TAB_ID = "__fav__";
/** Stickers rendered per step in the "Todos" view; more are appended while scrolling. */
export const ALL_PAGE_SIZE = 120;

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
}: StickerPickerProps) {
  const [packs, setPacks] = useState<StickerPack[] | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const soundFileRef = useRef<HTMLInputElement | null>(null);
  const [editSounds, setEditSounds] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [favorites, setFavorites] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [visible, setVisible] = useState(ALL_PAGE_SIZE);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const pressTimer = useRef<number | undefined>(undefined);

  const load = useCallback(async () => {
    setError(null);
    try {
      const list = await api.listStickers();
      setPacks(list);
      setActiveId((current) =>
        current === ALL_TAB_ID ||
        current === FAV_TAB_ID ||
        (current && list.some((p) => p.id === current))
          ? current
          : (list[0]?.id ?? null),
      );
    } catch (err) {
      setPacks([]);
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
    let cancelled = false;
    api
      .listStickerFavorites()
      .then((ids) => !cancelled && setFavorites(ids))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const toggleFavorite = useCallback(async (id: string, value: boolean) => {
    setFavorites((prev) =>
      value
        ? prev.includes(id)
          ? prev
          : [...prev, id]
        : prev.filter((x) => x !== id),
    );
    try {
      await api.setStickerFavorite(id, value);
    } catch (err) {
      setFavorites((prev) =>
        value
          ? prev.filter((x) => x !== id)
          : prev.includes(id)
            ? prev
            : [...prev, id],
      );
      setError(
        err instanceof Error
          ? err.message
          : "No se pudo actualizar el favorito",
      );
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
      setPacks((prev) => [...(prev ?? []), pack]);
      setActiveId(pack.id);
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
      await load();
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
      await load();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "No se pudo quitar el sonido",
      );
    }
  };

  const showAll = activeId === ALL_TAB_ID;
  const showFav = activeId === FAV_TAB_ID;
  const favSet = useMemo(() => new Set(favorites), [favorites]);
  const favStickers = useMemo(() => {
    const byId = new Map<string, { sticker: StickerInfo; packName: string }>();
    for (const p of packs ?? [])
      for (const sticker of p.stickers)
        byId.set(sticker.id, { sticker, packName: p.name });
    return favorites.flatMap((id) => byId.get(id) ?? []);
  }, [packs, favorites]);
  const active = packs?.find((p) => p.id === activeId) ?? null;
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
  const canDelete = (p: StickerPack) =>
    !!user && (user.role === "admin" || p.userId === user.id);

  const renderCell = (
    s: StickerInfo,
    title: string | undefined,
    editable: boolean,
  ) => (
    <div
      key={s.id}
      className="sticker-item"
      onContextMenu={(e) => {
        e.preventDefault();
        void toggleFavorite(s.id, !favSet.has(s.id));
      }}
      onPointerDown={(e) => {
        if (e.pointerType !== "touch") return;
        window.clearTimeout(pressTimer.current);
        pressTimer.current = window.setTimeout(
          () => void toggleFavorite(s.id, !favSet.has(s.id)),
          600,
        );
      }}
      onPointerUp={() => window.clearTimeout(pressTimer.current)}
      onPointerLeave={() => window.clearTimeout(pressTimer.current)}
      onPointerCancel={() => window.clearTimeout(pressTimer.current)}
    >
      <button
        type="button"
        className="sticker-cell"
        aria-label="Sticker"
        title={title}
        aria-pressed={editable && editSounds ? selectedId === s.id : undefined}
        disabled={disabled && !(editable && editSounds)}
        onClick={() =>
          editable && editSounds ? setSelectedId(s.id) : onPick(s)
        }
      >
        <StickerThumb sticker={s} />
        {s.hasSound && (
          <Volume2
            size={12}
            className="sticker-sound-badge"
            aria-label="Con sonido"
          />
        )}
      </button>
      <button
        type="button"
        className={`sticker-fav ${favSet.has(s.id) ? "on" : ""}`}
        aria-label={
          favSet.has(s.id) ? "Quitar de favoritos" : "Añadir a favoritos"
        }
        aria-pressed={favSet.has(s.id)}
        title={favSet.has(s.id) ? "Quitar de favoritos" : "Añadir a favoritos"}
        onClick={() => void toggleFavorite(s.id, !favSet.has(s.id))}
      >
        <Star size={12} fill={favSet.has(s.id) ? "currentColor" : "none"} />
      </button>
    </div>
  );

  return (
    <div
      className="sticker-picker"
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
          }}
        >
          <Star size={16} />
        </button>
        {(packs ?? []).map((p) => (
          <button
            key={p.id}
            type="button"
            role="tab"
            aria-selected={p.id === activeId}
            aria-label={p.name}
            title={p.name}
            className={`sticker-tab ${p.id === activeId ? "active" : ""}`}
            onClick={() => setActiveId(p.id)}
            ref={(el) => {
              if (el && p.id === activeId)
                el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
            }}
          >
            {p.stickers[0] ? (
              <img
                src={stickerImageUrl(p.stickers[0].id)}
                alt=""
                loading="lazy"
              />
            ) : (
              p.name.slice(0, 2)
            )}
          </button>
        ))}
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
        <input
          ref={fileRef}
          type="file"
          accept=".wastickers,.zip"
          hidden
          onChange={(e) => void handleImport(e)}
        />
      </div>

      {notice && (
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
      ) : showFav ? (
        favStickers.length === 0 ? (
          <p className="sticker-empty">
            Aún no tienes favoritos. Marca con la estrella ★ los stickers que
            quieras tener a mano (también con clic derecho o pulsación larga).
          </p>
        ) : (
          <div className="sticker-grid" data-testid="sticker-grid-fav">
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
            <div className="sticker-grid" data-testid="sticker-grid-all">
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
      ) : !active ? (
        <p className="sticker-empty">
          Aún no hay stickers. Importa un paquete .wastickers
        </p>
      ) : (
        <>
          <div className="sticker-pack-header">
            <span className="sticker-pack-name">{active.name}</span>
            {active.author && <small>{active.author}</small>}
            {canDelete(active) && (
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
            {canDelete(active) && (
              <button
                type="button"
                className="icon-btn-sm"
                aria-label="Borrar paquete"
                title="Borrar paquete"
                onClick={() => void handleDelete(active)}
              >
                <Trash2 size={14} />
              </button>
            )}
          </div>
          <div className="sticker-grid">
            {active.stickers.map((s) => renderCell(s, undefined, true))}
          </div>
          {editSounds && canDelete(active) && (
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
                  {active.stickers.find((s) => s.id === selectedId)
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
