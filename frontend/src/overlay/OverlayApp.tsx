import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { EmptyState } from '../components/ui/EmptyState.js';
import {
  MSG_EVENT,
  MSG_FEED,
  MSG_HELLO,
  getOverlayClient,
  type OverlayClientApi,
  type OverlayShellState,
} from './protocol.js';
import { listOverlayWidgets, type OverlayFeedState, type OverlayWidgetDef } from './registry.js';
import {
  SIZE_SCALE,
  getOverlayPrefs,
  setWidgetPrefs,
  subscribeOverlayPrefs,
  widgetPrefs,
  type OverlayWidgetPrefs,
} from './prefs.js';
import { registerBuiltinOverlayWidgets } from './widgets/index.js';

registerBuiltinOverlayWidgets();

/** Feed state built from the relayed messages; events go straight to their listeners. */
export function useOverlayFeed(client: OverlayClientApi | null): OverlayFeedState {
  const [topics, setTopics] = useState<Record<string, unknown>>({});
  const listeners = useRef(new Map<string, Set<(data: unknown) => void>>());

  useEffect(() => {
    if (!client) return;
    const off = client.onMessage((msg) => {
      if (!msg || typeof msg.topic !== 'string') return;
      if (msg.type === MSG_FEED) {
        setTopics((prev) => ({ ...prev, [msg.topic as string]: msg.data ?? null }));
      } else if (msg.type === MSG_EVENT) {
        for (const cb of listeners.current.get(msg.topic) ?? []) cb(msg.data);
      }
    });
    client.post({ type: MSG_HELLO });
    return off;
  }, [client]);

  const onEvent = useCallback((topic: string, cb: (data: unknown) => void) => {
    const map = listeners.current;
    if (!map.has(topic)) map.set(topic, new Set());
    map.get(topic)!.add(cb);
    return () => {
      map.get(topic)?.delete(cb);
    };
  }, []);

  return useMemo(() => ({ topics, onEvent }), [topics, onEvent]);
}

/** True when some widget draws something (its frame has children besides the edit label). */
export function stageHasContent(stage: HTMLElement): boolean {
  for (const frame of stage.querySelectorAll('.ov-widget')) {
    for (const child of frame.children) {
      if (!child.classList.contains('ov-edit-label')) return true;
    }
  }
  return false;
}

/**
 * Tells the shell (API v2) whether anything is on screen, so an idle overlay hides its window
 * instead of staying as a transparent full-screen layer over the game. Event-driven
 * (MutationObserver): no timers or polling. Works for any widget without changes.
 */
function useReportContent(client: OverlayClientApi | null, stage: HTMLElement | null) {
  useEffect(() => {
    const report = client?.setContentVisible;
    if (!client || !stage || typeof report !== 'function') return;
    let last: boolean | null = null;
    const check = () => {
      const has = stageHasContent(stage);
      if (has === last) return;
      last = has;
      report.call(client, has);
    };
    check();
    const observer = new MutationObserver(check);
    observer.observe(stage, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [client, stage]);
}

function useShellState(client: OverlayClientApi | null): OverlayShellState | null {
  const [state, setState] = useState<OverlayShellState | null>(null);
  useEffect(() => {
    if (!client) return;
    const off = client.onState(setState);
    void client.getState().then(setState, () => undefined);
    return off;
  }, [client]);
  return state;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

function WidgetFrame({
  def,
  prefs,
  feed,
  editing,
}: {
  def: OverlayWidgetDef;
  prefs: OverlayWidgetPrefs;
  feed: OverlayFeedState;
  editing: boolean;
}) {
  const drag = useRef<{ startX: number; startY: number; x: number; y: number } | null>(null);
  const [live, setLiveState] = useState<{ x: number; y: number } | null>(null);
  const liveRef = useRef<{ x: number; y: number } | null>(null);
  const setLive = (v: { x: number; y: number } | null) => {
    liveRef.current = v;
    setLiveState(v);
  };
  const x = live?.x ?? prefs.x;
  const y = live?.y ?? prefs.y;
  const style = {
    left: `${x * 100}%`,
    top: `${y * 100}%`,
    // Anchor proportionally: a widget at x=1 hugs the right edge and never leaves the screen.
    transform: `translate(${-x * 100}%, ${-y * 100}%)`,
    opacity: prefs.opacity,
    '--ov-scale': SIZE_SCALE[prefs.size],
  } as CSSProperties;

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!editing || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { startX: e.clientX, startY: e.clientY, x: prefs.x, y: prefs.y };
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    setLive({
      x: clamp01(d.x + (e.clientX - d.startX) / window.innerWidth),
      y: clamp01(d.y + (e.clientY - d.startY) / window.innerHeight),
    });
  };
  const onPointerUp = () => {
    if (drag.current && liveRef.current) setWidgetPrefs(def.id, def.defaults, liveRef.current);
    drag.current = null;
    setLive(null);
  };

  return (
    <div
      className={`ov-widget ov-widget-${def.id}${editing ? ' is-editing' : ''}`}
      style={style}
      data-widget={def.id}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      {editing && <span className="ov-edit-label">{def.title}</span>}
      <def.Component feed={feed} prefs={prefs} editing={editing} />
    </div>
  );
}

export function OverlayApp({ client = getOverlayClient() }: { client?: OverlayClientApi | null }) {
  const feed = useOverlayFeed(client);
  const shell = useShellState(client);
  const prefs = useSyncExternalStore(subscribeOverlayPrefs, getOverlayPrefs, getOverlayPrefs);
  const editing = Boolean(shell?.interactive);
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  useReportContent(client, stage);

  useEffect(() => {
    document.documentElement.classList.add('overlay-root');
    return () => document.documentElement.classList.remove('overlay-root');
  }, []);

  // Esc leaves edit mode (only reachable while the overlay takes the mouse).
  useEffect(() => {
    if (!editing || !client) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') void client.setInteractive(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing, client]);

  if (!client) {
    return (
      <div className="overlay-browser-fallback">
        <EmptyState
          art="signal"
          title="Solo en la app de escritorio"
          description="Esta página es el overlay en pantalla. Actívalo desde Ajustes › Overlay en la app de escritorio."
        />
      </div>
    );
  }

  return (
    <div ref={setStage} className={`overlay-stage${editing ? ' is-editing' : ''}`}>
      {editing && (
        <div className="ov-edit-banner" role="status">
          <strong>Editando el overlay</strong>
          <span>
            Arrastra los widgets. Termina con «Listo» o con {shell?.hotkeys.interact || 'el atajo'}.
          </span>
          <button type="button" className="btn-primary btn-sm" onClick={() => void client.setInteractive(false)}>
            Listo
          </button>
        </div>
      )}
      {listOverlayWidgets().map((def) => {
        const p = widgetPrefs(prefs, def.id, def.defaults);
        if (!p.enabled) return null;
        return <WidgetFrame key={def.id} def={def} prefs={p} feed={feed} editing={editing} />;
      })}
    </div>
  );
}

export default OverlayApp;
