import { useEffect, useRef, useState } from 'react';
import { stickerImageUrl } from '../api/client.js';
import type { StickerReaction } from '../types/discord.js';

export const REACTION_DISPLAY_MS = 4000;
export const REACTION_LEAVE_MS = 350;
export const MAX_VISIBLE_REACTIONS = 4;

interface Shown extends StickerReaction {
  leaving: boolean;
}

/** Whole seconds left until `until` (epoch ms), re-rendering while a cooldown is active. */
export function useCooldownSeconds(until: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (until <= Date.now()) return;
    setNow(Date.now());
    const timer = setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (t >= until) clearInterval(timer);
    }, 250);
    return () => clearInterval(timer);
  }, [until]);
  return Math.max(0, Math.ceil((until - now) / 1000));
}

/**
 * Small stickers over the corner of the call/stream, for everyone in the voice channel.
 * One sticker per person at a time (a new one replaces theirs) and at most
 * MAX_VISIBLE_REACTIONS stacked; each enters and leaves with a CSS animation.
 */
export function StickerReactionLayer({
  subscribe,
  displayMs = REACTION_DISPLAY_MS,
}: {
  subscribe: (listener: (reaction: StickerReaction) => void) => () => void;
  displayMs?: number;
}) {
  const [shown, setShown] = useState<Shown[]>([]);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>[]>());
  const seen = useRef(new Set<string>());

  useEffect(() => {
    const clearTimers = (id: string) => {
      for (const t of timers.current.get(id) ?? []) clearTimeout(t);
      timers.current.delete(id);
    };
    const unsubscribe = subscribe((reaction) => {
      if (seen.current.has(reaction.reactionId)) return; // never show the same event twice
      seen.current.add(reaction.reactionId);
      if (seen.current.size > 200) seen.current = new Set([...seen.current].slice(-50));

      setShown((prev) => {
        const withoutSameUser = prev.filter((r) => r.userId !== reaction.userId);
        for (const r of prev) if (r.userId === reaction.userId) clearTimers(r.reactionId);
        const next = [...withoutSameUser, { ...reaction, leaving: false }];
        while (next.length > MAX_VISIBLE_REACTIONS) {
          const dropped = next.shift()!;
          clearTimers(dropped.reactionId);
        }
        return next;
      });

      const id = reaction.reactionId;
      timers.current.set(id, [
        setTimeout(
          () => setShown((prev) => prev.map((r) => (r.reactionId === id ? { ...r, leaving: true } : r))),
          displayMs,
        ),
        setTimeout(() => {
          setShown((prev) => prev.filter((r) => r.reactionId !== id));
          timers.current.delete(id);
        }, displayMs + REACTION_LEAVE_MS),
      ]);
    });
    const pending = timers.current;
    return () => {
      unsubscribe();
      for (const list of pending.values()) for (const t of list) clearTimeout(t);
      pending.clear();
    };
  }, [subscribe, displayMs]);

  if (shown.length === 0) return null;
  return (
    <div className="sticker-reactions" aria-live="polite">
      {shown.map((r) => (
        <figure key={r.reactionId} className={`sticker-reaction${r.leaving ? ' leaving' : ''}`}>
          <img src={stickerImageUrl(r.stickerId)} alt={`Sticker de ${r.username}`} draggable={false} />
          <figcaption>{r.username}</figcaption>
        </figure>
      ))}
    </div>
  );
}
