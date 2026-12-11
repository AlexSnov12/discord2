import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { flushSync } from 'react-dom';
import { GripVertical, Music, Trash2 } from 'lucide-react';
import type { PlaylistItem } from '../types/discord.js';
import { matchesSearch, normalizeSearch, queueThumbnail } from '../utils/queueSearch.js';
import { AddToSavedButton } from './QueueSaveControls.js';
import { EmptyState } from './ui/EmptyState.js';

type ItemId = PlaylistItem['id'];

export interface QueueListProps {
  queue: PlaylistItem[];
  currentIndex: number;
  /** Texto del buscador de la cola (sin normalizar). Con texto, la cola se filtra y no se reordena. */
  query?: string;
  /** Mueve una pista; `toIndex` es el índice final tras moverla (igual que `playlist:move`). */
  onMove: (itemId: ItemId, toIndex: number) => void;
  onSelect: (index: number) => void;
  onRemove: (itemId: ItemId) => void;
  /** Se añadió una pista a una playlist guardada (para recargar la lista de guardadas). */
  onSavedChange?: () => void;
}

/** Píxeles que hay que mover el ratón antes de que empiece el arrastre (un clic no arrastra). */
const DRAG_THRESHOLD_PX = 4;
/** Franja junto al borde del contenedor que hace scroll solo mientras se arrastra. */
const AUTOSCROLL_EDGE_PX = 56;
/** Velocidad máxima del auto-scroll, en píxeles por fotograma. */
const AUTOSCROLL_MAX_PX = 14;
/** Debe coincidir con --mx-base: animación de la pista al caer en su hueco. */
const DROP_ANIMATION_MS = 160;
/** Si el servidor no confirma el orden en este tiempo, se vuelve a mostrar el suyo. */
const OPTIMISTIC_TIMEOUT_MS = 2500;

export function moveInArray<T>(list: readonly T[], from: number, to: number): T[] {
  const next = list.slice();
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved as T);
  return next;
}

interface DragView {
  id: ItemId;
  from: number;
  over: number;
  /** Alto de la pista arrastrada más el hueco entre filas: lo que se desplazan las demás. */
  size: number;
}

interface DragSession {
  id: ItemId;
  from: number;
  over: number;
  pointerId: number;
  startY: number;
  pointerY: number;
  el: HTMLLIElement;
  list: HTMLUListElement;
  active: boolean;
  dropping: boolean;
  listTop0: number;
  rects: Array<{ top: number; height: number }>;
  size: number;
  scrollEl: HTMLElement;
  raf: number;
  timer: number;
}

function scrollParent(el: HTMLElement): HTMLElement {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) return node;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Arrastre con eventos de puntero (ratón, táctil y lápiz). Las demás pistas se apartan en vivo
 * con `transform`, el contenedor hace scroll solo cerca de sus bordes, y al soltar la pista
 * cae animada en su hueco antes de confirmar el orden.
 */
function useQueueDrag(
  listRef: React.RefObject<HTMLUListElement | null>,
  enabled: boolean,
  idAt: (index: number) => ItemId | undefined,
  commit: (id: ItemId, from: number, to: number) => void,
) {
  const [view, setView] = useState<DragView | null>(null);
  const [settling, setSettling] = useState(false);
  const sessionRef = useRef<DragSession | null>(null);
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const idAtRef = useRef(idAt);
  idAtRef.current = idAt;

  const ctl = useMemo(() => {
    const contentDelta = (s: DragSession) => s.pointerY - s.startY + (s.listTop0 - s.list.getBoundingClientRect().top);

    const overFor = (s: DragSession, delta: number) => {
      const self = s.rects[s.from]!;
      const center = self.top + self.height / 2 + delta;
      let over = s.from;
      for (let i = s.from + 1; i < s.rects.length; i++) {
        const r = s.rects[i]!;
        if (center > r.top + r.height / 2) over = i;
        else break;
      }
      if (over === s.from) {
        for (let i = s.from - 1; i >= 0; i--) {
          const r = s.rects[i]!;
          if (center < r.top + r.height / 2) over = i;
          else break;
        }
      }
      return over;
    };

    const paint = () => {
      const s = sessionRef.current;
      if (!s?.active || s.dropping) return;
      const delta = contentDelta(s);
      s.el.style.transform = `translate3d(0, ${delta}px, 0)`;
      const over = overFor(s, delta);
      if (over !== s.over) {
        s.over = over;
        setView({ id: s.id, from: s.from, over, size: s.size });
      }
    };

    const edgeSpeed = (s: DragSession) => {
      const root = s.scrollEl === document.scrollingElement || s.scrollEl === document.documentElement;
      const rect = root ? { top: 0, bottom: window.innerHeight } : s.scrollEl.getBoundingClientRect();
      const top = Math.max(0, rect.top);
      const bottom = Math.min(window.innerHeight, rect.bottom);
      const edge = Math.min(AUTOSCROLL_EDGE_PX, (bottom - top) / 3);
      if (edge <= 0) return 0;
      if (s.pointerY < top + edge) return -AUTOSCROLL_MAX_PX * Math.min(1, (top + edge - s.pointerY) / edge);
      if (s.pointerY > bottom - edge) return AUTOSCROLL_MAX_PX * Math.min(1, (s.pointerY - (bottom - edge)) / edge);
      return 0;
    };

    const autoScroll = () => {
      const s = sessionRef.current;
      if (!s?.active || s.dropping) return;
      const speed = edgeSpeed(s);
      if (speed !== 0) {
        const before = s.scrollEl.scrollTop;
        s.scrollEl.scrollTop = before + speed;
        if (s.scrollEl.scrollTop !== before) paint();
      }
      s.raf = requestAnimationFrame(autoScroll);
    };

    const detach = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      document.body.classList.remove('is-queue-dragging');
    };

    /** El clic que sigue a soltar no debe seleccionar la canción. */
    const swallowNextClick = () => {
      const stop = (e: MouseEvent) => {
        e.stopPropagation();
        e.preventDefault();
      };
      const release = () => {
        window.removeEventListener('click', stop, { capture: true });
        window.removeEventListener('pointerdown', release, { capture: true });
      };
      window.addEventListener('click', stop, { capture: true, once: true });
      // El clic llega justo tras soltar; si no llega, el siguiente gesto no debe perderse.
      window.addEventListener('pointerdown', release, { capture: true, once: true });
      window.setTimeout(release, 0);
    };

    const finish = (s: DragSession, to: number) => {
      if (sessionRef.current !== s) return;
      window.clearTimeout(s.timer);
      cancelAnimationFrame(s.raf);
      sessionRef.current = null;
      detach();
      // Todo en el mismo fotograma: nuevo orden, sin desplazamientos y sin transiciones.
      flushSync(() => {
        setSettling(true);
        setView(null);
        if (to !== s.from) commitRef.current(s.id, s.from, to);
      });
      s.el.style.transition = '';
      s.el.style.transform = '';
      requestAnimationFrame(() => requestAnimationFrame(() => setSettling(false)));
    };

    const drop = (s: DragSession, cancel: boolean) => {
      if (s.dropping) return;
      s.dropping = true;
      cancelAnimationFrame(s.raf);
      const to = cancel ? s.from : s.over;
      if (cancel && s.over !== s.from) setView({ id: s.id, from: s.from, over: s.from, size: s.size });
      if (prefersReducedMotion()) {
        finish(s, to);
        return;
      }
      const self = s.rects[s.from]!;
      const target = s.rects[to]!;
      const offset = to === s.from ? 0 : to > s.from ? target.top + target.height - self.height - self.top : target.top - self.top;
      s.el.style.transition = `transform ${DROP_ANIMATION_MS}ms ease-out`;
      s.el.style.transform = `translate3d(0, ${offset}px, 0)`;
      s.timer = window.setTimeout(() => finish(s, to), DROP_ANIMATION_MS);
    };

    const activate = (s: DragSession) => {
      const listRect = s.list.getBoundingClientRect();
      const rows = Array.from(s.list.children).filter((n): n is HTMLLIElement => n instanceof HTMLLIElement);
      s.listTop0 = listRect.top;
      s.rects = rows.map((li) => {
        const r = li.getBoundingClientRect();
        return { top: r.top - listRect.top, height: r.height };
      });
      if (!s.rects[s.from]) return false;
      const gap = parseFloat(getComputedStyle(s.list).rowGap) || 0;
      s.size = s.rects[s.from]!.height + gap;
      s.scrollEl = scrollParent(s.list);
      s.active = true;
      document.body.classList.add('is-queue-dragging');
      window.getSelection?.()?.removeAllRanges();
      try {
        s.el.setPointerCapture(s.pointerId);
      } catch {
        // jsdom y algunos navegadores sin captura: los eventos de window bastan
      }
      setView({ id: s.id, from: s.from, over: s.from, size: s.size });
      s.raf = requestAnimationFrame(autoScroll);
      return true;
    };

    function onPointerMove(e: PointerEvent) {
      const s = sessionRef.current;
      if (!s || e.pointerId !== s.pointerId || s.dropping) return;
      s.pointerY = e.clientY;
      if (!s.active) {
        if (Math.abs(e.clientY - s.startY) < DRAG_THRESHOLD_PX) return;
        if (!activate(s)) {
          sessionRef.current = null;
          detach();
          return;
        }
      }
      e.preventDefault();
      paint();
    }

    function onPointerUp(e: PointerEvent) {
      const s = sessionRef.current;
      if (!s || e.pointerId !== s.pointerId) return;
      if (!s.active) {
        sessionRef.current = null;
        detach();
        return;
      }
      s.pointerY = e.clientY;
      paint();
      swallowNextClick();
      drop(s, false);
    }

    function onPointerCancel(e: PointerEvent) {
      const s = sessionRef.current;
      if (!s || e.pointerId !== s.pointerId) return;
      if (s.active) drop(s, true);
      else {
        sessionRef.current = null;
        detach();
      }
    }

    function onKeyDown(e: globalThis.KeyboardEvent) {
      const s = sessionRef.current;
      if (e.key !== 'Escape' || !s?.active) return;
      e.preventDefault();
      e.stopPropagation();
      drop(s, true);
    }

    const start = (e: ReactPointerEvent<HTMLUListElement>) => {
      if (!enabledRef.current || sessionRef.current || e.button !== 0) return;
      const target = e.target as HTMLElement;
      const li = target.closest<HTMLLIElement>('li[data-queue-index]');
      const list = listRef.current;
      if (!li || !list || li.parentElement !== list) return;
      const onHandle = Boolean(target.closest('.queue-handle'));
      // En táctil solo se arrastra desde el asa: el resto de la fila sigue haciendo scroll.
      const grabbable = e.pointerType === 'touch' ? onHandle : Boolean(target.closest('.queue-handle, .queue-select'));
      if (!grabbable) return;
      const from = Number(li.dataset.queueIndex);
      const id = Number.isInteger(from) ? idAtRef.current(from) : undefined;
      if (id === undefined || String(id) !== li.dataset.queueKey) return;
      sessionRef.current = {
        id,
        from,
        over: from,
        pointerId: e.pointerId,
        startY: e.clientY,
        pointerY: e.clientY,
        el: li,
        list,
        active: false,
        dropping: false,
        listTop0: 0,
        rects: [],
        size: 0,
        scrollEl: list,
        raf: 0,
        timer: 0,
      };
      window.addEventListener('pointermove', onPointerMove, { passive: false });
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerCancel);
      window.addEventListener('keydown', onKeyDown, true);
      // Desde el asa no se selecciona texto ni se inicia el arrastre nativo del navegador.
      if (onHandle) e.preventDefault();
    };

    /** La cola cambió por otro lado (otra persona movió o quitó pistas): se aborta el arrastre. */
    const abortIfStale = (ids: ItemId[]) => {
      const s = sessionRef.current;
      if (!s || ids[s.from] === s.id) return;
      if (s.active) finish(s, s.from);
      else {
        sessionRef.current = null;
        detach();
      }
    };

    const dispose = () => {
      const s = sessionRef.current;
      if (!s) return;
      window.clearTimeout(s.timer);
      cancelAnimationFrame(s.raf);
      sessionRef.current = null;
      detach();
    };

    return { start, abortIfStale, dispose };
  }, [listRef]);

  useEffect(() => ctl.dispose, [ctl]);

  return { view, settling, onPointerDown: ctl.start, abortIfStale: ctl.abortIfStale };
}

/** Lista de la cola: buscador, carátulas y reordenación por arrastre o teclado. */
export const QueueList = memo(function QueueList({
  queue,
  currentIndex,
  query = '',
  onMove,
  onSelect,
  onRemove,
  onSavedChange,
}: QueueListProps) {
  const listRef = useRef<HTMLUListElement | null>(null);
  const onMoveRef = useRef(onMove);
  onMoveRef.current = onMove;

  // Orden optimista: la pista se queda donde se soltó mientras llega la confirmación del servidor.
  const [optimistic, setOptimistic] = useState<ItemId[] | null>(null);
  const items = useMemo(() => {
    if (!optimistic || optimistic.length !== queue.length) return queue;
    const byId = new Map(queue.map((q) => [q.id, q]));
    const ordered: PlaylistItem[] = [];
    for (const id of optimistic) {
      const item = byId.get(id);
      if (!item) return queue;
      ordered.push(item);
    }
    return ordered;
  }, [queue, optimistic]);

  useEffect(() => {
    if (!optimistic) return;
    const ids = queue.map((q) => q.id);
    const sameOrder = ids.length === optimistic.length && ids.every((id, i) => id === optimistic[i]);
    const known = new Set(ids);
    const sameItems = ids.length === optimistic.length && optimistic.every((id) => known.has(id));
    if (sameOrder || !sameItems) {
      setOptimistic(null);
      return;
    }
    const timer = window.setTimeout(() => setOptimistic(null), OPTIMISTIC_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [queue, optimistic]);

  const itemsRef = useRef(items);
  itemsRef.current = items;

  const move = useCallback((id: ItemId, to: number) => {
    const ids = itemsRef.current.map((q) => q.id);
    const from = ids.indexOf(id);
    if (from === -1 || to < 0 || to >= ids.length || to === from) return;
    setOptimistic(moveInArray(ids, from, to));
    onMoveRef.current(id, to);
  }, []);

  const normalized = normalizeSearch(query);
  const filtering = normalized.length > 0;
  const { view, settling, onPointerDown, abortIfStale } = useQueueDrag(
    listRef,
    !filtering,
    (index) => itemsRef.current[index]?.id,
    (id, _from, to) => move(id, to),
  );

  useEffect(() => {
    abortIfStale(items.map((q) => q.id));
  }, [items, abortIfStale]);

  // Tras mover con el teclado la fila cambia de sitio en el DOM: el foco vuelve a su asa.
  const refocusRef = useRef<ItemId | null>(null);
  useLayoutEffect(() => {
    const id = refocusRef.current;
    if (id === null) return;
    refocusRef.current = null;
    const row = Array.from(listRef.current?.children ?? []).find(
      (li) => li instanceof HTMLLIElement && li.dataset.queueKey === String(id),
    );
    const handle = row?.querySelector<HTMLButtonElement>('.queue-handle');
    if (handle && document.activeElement !== handle) handle.focus();
  });

  const moveBy = useCallback(
    (id: ItemId, delta: number) => {
      const from = itemsRef.current.findIndex((q) => q.id === id);
      if (from === -1) return;
      const to = delta === -Infinity ? 0 : delta === Infinity ? itemsRef.current.length - 1 : from + delta;
      refocusRef.current = id;
      move(id, to);
    },
    [move],
  );

  const currentId = queue[currentIndex]?.id ?? null;
  const rows = useMemo(() => {
    const all = items.map((item, index) => ({ item, index }));
    return filtering ? all.filter(({ item }) => matchesSearch(normalized, item.title, item.addedBy)) : all;
  }, [items, filtering, normalized]);

  if (rows.length === 0) {
    return (
      <EmptyState
        art="vinyl"
        compact
        title="Sin coincidencias"
        description={`Ninguna canción de la cola coincide con «${query.trim()}».`}
      />
    );
  }

  const shiftFor = (index: number): number => {
    if (!view || index === view.from) return 0;
    if (view.from < view.over && index > view.from && index <= view.over) return -view.size;
    if (view.over < view.from && index >= view.over && index < view.from) return view.size;
    return 0;
  };

  return (
    <ul
      ref={listRef}
      className={`queue-list${view ? ' is-sorting' : ''}${settling ? ' is-settling' : ''}`}
      aria-label={filtering ? `Resultados en la cola: ${rows.length}` : undefined}
      onPointerDown={onPointerDown}
    >
      {rows.map(({ item, index }) => (
        <QueueRow
          key={String(item.id)}
          item={item}
          index={index}
          total={items.length}
          isCurrent={item.id === currentId}
          lifted={view?.id === item.id}
          shift={shiftFor(index)}
          reorderable={!filtering}
          onSelect={onSelect}
          onRemove={onRemove}
          onMoveBy={moveBy}
          onSavedChange={onSavedChange}
        />
      ))}
    </ul>
  );
});

interface QueueRowProps {
  item: PlaylistItem;
  index: number;
  total: number;
  isCurrent: boolean;
  lifted: boolean;
  shift: number;
  reorderable: boolean;
  onSelect: (index: number) => void;
  onRemove: (itemId: ItemId) => void;
  onMoveBy: (itemId: ItemId, delta: number) => void;
  onSavedChange?: () => void;
}

const QueueRow = memo(function QueueRow({
  item,
  index,
  total,
  isCurrent,
  lifted,
  shift,
  reorderable,
  onSelect,
  onRemove,
  onMoveBy,
  onSavedChange,
}: QueueRowProps) {
  const thumbnail = useMemo(() => queueThumbnail(item.url), [item.url]);
  const [thumbFailed, setThumbFailed] = useState(false);
  const style: CSSProperties | undefined = shift ? { transform: `translate3d(0, ${shift}px, 0)` } : undefined;

  const onHandleKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const delta = { ArrowUp: -1, ArrowDown: 1, Home: -Infinity, End: Infinity }[e.key];
    if (delta === undefined) return;
    e.preventDefault();
    onMoveBy(item.id, delta);
  };

  return (
    <li
      data-queue-index={index}
      data-queue-key={String(item.id)}
      className={`queue-item${isCurrent ? ' active' : ''}${lifted ? ' is-lifted' : ''}`}
      style={style}
      aria-current={isCurrent ? 'true' : undefined}
    >
      {reorderable ? (
        <button
          type="button"
          className="queue-handle"
          aria-label={`Mover ${item.title} (posición ${index + 1} de ${total}; flechas arriba y abajo)`}
          title="Arrastra para reordenar (o usa las flechas ↑ ↓)"
          onKeyDown={onHandleKey}
        >
          <span className="queue-index">{isCurrent ? '▶' : index + 1}</span>
          <GripVertical size={16} className="queue-grip" aria-hidden="true" />
        </button>
      ) : (
        <span className="queue-handle is-static">
          <span className="queue-index">{isCurrent ? '▶' : index + 1}</span>
        </span>
      )}
      <button type="button" className="queue-select" title={item.title} onClick={() => onSelect(index)}>
        <span className="queue-thumb" aria-hidden="true">
          {thumbnail && !thumbFailed ? (
            <img src={thumbnail} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setThumbFailed(true)} />
          ) : (
            <Music size={16} />
          )}
        </span>
        <span className="queue-meta">
          <strong>{item.title}</strong>
          <small>{item.addedBy ? `Añadido por ${item.addedBy}` : item.url}</small>
        </span>
      </button>
      <span className="queue-actions">
        <AddToSavedButton item={item} onAdded={onSavedChange} />
        <button type="button" className="icon-btn-sm danger" aria-label={`Quitar ${item.title}`} onClick={() => onRemove(item.id)}>
          <Trash2 size={14} />
        </button>
      </span>
    </li>
  );
});
