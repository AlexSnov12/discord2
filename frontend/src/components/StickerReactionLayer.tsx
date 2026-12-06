import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Volume2, VolumeX } from 'lucide-react';
import { stickerImageUrl } from '../api/client.js';
import type { StickerReaction } from '../types/discord.js';
import {
  getStickerSoundPrefs,
  playStickerSound,
  setStickerSoundPrefs,
  subscribeStickerSoundPrefs,
} from '../utils/stickerSound.js';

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
  soundsEnabled = true,
  accept,
}: {
  subscribe: (listener: (reaction: StickerReaction) => void) => () => void;
  displayMs?: number;
  /** False while the listener is deafened: reactions still show, but stay silent. */
  soundsEnabled?: boolean;
  /** Optional filter: rejected reactions are ignored before `seen`, sound, or rendering. */
  accept?: (reaction: StickerReaction) => boolean;
}) {
  const soundsEnabledRef = useRef(soundsEnabled);
  soundsEnabledRef.current = soundsEnabled;
  const acceptRef = useRef(accept);
  acceptRef.current = accept;
  const [shown, setShown] = useState<Shown[]>([]);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>[]>());
  const seen = useRef(new Set<string>());

  useEffect(() => {
    const clearTimers = (id: string) => {
      for (const t of timers.current.get(id) ?? []) clearTimeout(t);
      timers.current.delete(id);
    };
    const unsubscribe = subscribe((reaction) => {
      if (acceptRef.current && !acceptRef.current(reaction)) return;
      if (seen.current.has(reaction.reactionId)) return; // never show the same event twice
      seen.current.add(reaction.reactionId);
      if (reaction.hasSound && soundsEnabledRef.current) {
        void playStickerSound(reaction.stickerId, reaction.userId);
      }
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

/** Mute toggle + volume for sticker sounds (stored per browser; never touches voice audio). */
export function StickerSoundControl() {
  const prefs = useSyncExternalStore(subscribeStickerSoundPrefs, getStickerSoundPrefs);
  const silent = prefs.muted || prefs.volume <= 0;
  return (
    <div className="sticker-sound-control">
      <button
        type="button"
        className={`control-btn ${silent ? 'off' : ''}`}
        aria-label={prefs.muted ? 'Activar sonidos de stickers' : 'Silenciar sonidos de stickers'}
        aria-pressed={prefs.muted}
        title="Sonidos de stickers"
        onClick={() => setStickerSoundPrefs({ ...prefs, muted: !prefs.muted })}
      >
        {silent ? <VolumeX size={18} /> : <Volume2 size={18} />}
      </button>
      <input
        type="range"
        min={0}
        max={100}
        step={5}
        aria-label="Volumen de sonidos de stickers"
        value={Math.round(prefs.volume * 100)}
        onChange={(e) => setStickerSoundPrefs({ muted: false, volume: Number(e.target.value) / 100 })}
      />
    </div>
  );
}
