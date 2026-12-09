import { useEffect, useRef, useState } from 'react';
import { stickerImageUrl } from '../../api/client.js';
import type { OverlayWidgetProps } from '../registry.js';
import { EVENT_REACTION, type OverlayReactionEvent } from '../topics.js';

export const OVERLAY_REACTION_MS = 4000;
export const OVERLAY_MAX_REACTIONS = 4;

function isReaction(d: unknown): d is OverlayReactionEvent {
  const o = d as Partial<OverlayReactionEvent> | null;
  return Boolean(o && typeof o.reactionId === 'string' && typeof o.stickerId === 'string');
}

/** Stickers people send to your screen share, shown over your game for a few seconds. */
export function ReactionsWidget({ feed, editing }: OverlayWidgetProps) {
  const [shown, setShown] = useState<OverlayReactionEvent[]>([]);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const { onEvent } = feed;

  useEffect(() => {
    const pending = timers.current;
    const off = onEvent(EVENT_REACTION, (data) => {
      if (!isReaction(data)) return;
      setShown((prev) =>
        prev.some((r) => r.reactionId === data.reactionId)
          ? prev
          : [...prev, data].slice(-OVERLAY_MAX_REACTIONS),
      );
      const t = setTimeout(() => {
        pending.delete(t);
        setShown((prev) => prev.filter((r) => r.reactionId !== data.reactionId));
      }, OVERLAY_REACTION_MS);
      pending.add(t);
    });
    return () => {
      off();
      for (const t of pending) clearTimeout(t);
      pending.clear();
    };
  }, [onEvent]);

  if (shown.length === 0) {
    return editing ? <div className="ov-card ov-placeholder">Reacciones a tu transmisión</div> : null;
  }
  return (
    <ul className="ov-reactions" aria-live="polite" aria-label="Reacciones a tu transmisión">
      {shown.map((r) => (
        <li key={r.reactionId} className="ov-reaction">
          <img src={stickerImageUrl(r.stickerId)} alt="" draggable={false} />
          <span className="ov-reaction-name">{r.username}</span>
        </li>
      ))}
    </ul>
  );
}
