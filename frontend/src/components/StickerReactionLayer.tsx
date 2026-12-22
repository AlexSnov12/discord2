import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Volume2, VolumeX } from 'lucide-react';
import { VolumeSlider } from './ui/VolumeSlider.js';
import { stickerAnimationMs, useRestartableStickerSrc } from '../utils/stickerAnimation.js';
import type { StickerReaction } from '../types/discord.js';
import {
  getStickerSoundPrefs,
  playStickerSound,
  setStickerSoundPrefs,
  subscribeStickerSoundPrefs,
} from '../utils/stickerSound.js';
import { useWindowsUiVisible } from '../utils/windowVisibility.js';

/** Shortest time a reaction stays on screen. */
export const REACTION_DISPLAY_MS = 4000;
/** Longest: a long sound or animation never keeps a sticker over the call for more than this. */
export const MAX_REACTION_DISPLAY_MS = 15_000;
export const REACTION_LEAVE_MS = 350;
export const MAX_VISIBLE_REACTIONS = 4;

interface Shown extends StickerReaction {
  leaving: boolean;
  /** Centre of the sticker in % of the layer, only when scattering. */
  x: number;
  y: number;
}

/**
 * How long a reaction stays: as long as the sticker lasts (its sound, or one loop of its
 * animation), never less than `minMs` nor more than MAX_REACTION_DISPLAY_MS.
 */
export function reactionDurationMs(
  soundMs: number | null | undefined,
  animationMs: number | null | undefined,
  minMs = REACTION_DISPLAY_MS,
): number {
  const lasts = Math.max(minMs, soundMs ?? 0, animationMs ?? 0);
  return Math.min(Math.max(minMs, MAX_REACTION_DISPLAY_MS), lasts);
}

/** A reaction's picture; an animated one starts from its first frame, together with its sound. */
function ReactionImage({ stickerId, animated, alt }: { stickerId: string; animated: boolean; alt: string }) {
  const src = useRestartableStickerSrc(stickerId, animated ? 1 : 0);
  return <img src={src} alt={alt} draggable={false} />;
}

/**
 * Random spot for a scattered sticker, in % of the video. Keeps a margin so the sticker
 * and its name never get clipped, and stays above the bottom controls.
 */
export function randomReactionSpot(random: () => number = Math.random): { x: number; y: number } {
  return { x: 12 + random() * 76, y: 15 + random() * 58 };
}

/** Whole seconds left until `until` (epoch ms), re-rendering while a cooldown is active. */
export function useCooldownSeconds(until: number): number {
  const [now, setNow] = useState(() => Date.now());
  const visible = useWindowsUiVisible();
  useEffect(() => {
    if (!visible) return;
    setNow(Date.now());
    if (until <= Date.now()) return;
    const timer = setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (t >= until) clearInterval(timer);
    }, 250);
    return () => clearInterval(timer);
  }, [until, visible]);
  return Math.max(0, Math.ceil((until - now) / 1000));
}

/**
 * Small stickers over the call/stream, for everyone in the voice channel. With `scatter`
 * each one pops up at a random spot over the video (like stream reactions on Twitch);
 * otherwise they stack in a corner.
 * One sticker per person at a time (a new one replaces theirs) and at most
 * MAX_VISIBLE_REACTIONS stacked; each enters and leaves with a CSS animation.
 */
export function StickerReactionLayer({
  subscribe,
  displayMs = REACTION_DISPLAY_MS,
  soundsEnabled = true,
  accept,
  scatter = false,
}: {
  subscribe: (listener: (reaction: StickerReaction) => void) => () => void;
  displayMs?: number;
  /** False while the listener is deafened: reactions still show, but stay silent. */
  soundsEnabled?: boolean;
  /** Optional filter: rejected reactions are ignored before `seen`, sound, or rendering. */
  accept?: (reaction: StickerReaction) => boolean;
  /** Show each sticker at a random spot over the whole layer instead of stacked in a corner. */
  scatter?: boolean;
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
        const next = [...withoutSameUser, { ...reaction, leaving: false, ...randomReactionSpot() }];
        while (next.length > MAX_VISIBLE_REACTIONS) {
          const dropped = next.shift()!;
          clearTimers(dropped.reactionId);
        }
        return next;
      });

      const id = reaction.reactionId;
      const arrivedAt = Date.now();
      let scheduledMs = 0;
      const schedule = (totalMs: number) => {
        clearTimers(id);
        scheduledMs = totalMs;
        const left = Math.max(0, totalMs - (Date.now() - arrivedAt));
        timers.current.set(id, [
          setTimeout(
            () => setShown((prev) => prev.map((r) => (r.reactionId === id ? { ...r, leaving: true } : r))),
            left,
          ),
          setTimeout(() => {
            setShown((prev) => prev.filter((r) => r.reactionId !== id));
            timers.current.delete(id);
          }, left + REACTION_LEAVE_MS),
        ]);
      };
      schedule(reactionDurationMs(reaction.soundMs, null, displayMs));
      if (reaction.animated) {
        // One loop of the animation, measured from the image once it is loaded.
        void stickerAnimationMs(reaction.stickerId).then((animationMs) => {
          const total = reactionDurationMs(reaction.soundMs, animationMs, displayMs);
          // Still on screen (not replaced, not leaving yet) and the animation is longer.
          if (timers.current.has(id) && total > scheduledMs && Date.now() - arrivedAt < scheduledMs) schedule(total);
        });
      }
    });
    const pending = timers.current;
    return () => {
      unsubscribe();
      for (const list of pending.values()) for (const t of list) clearTimeout(t);
      pending.clear();
    };
  }, [subscribe, displayMs]);

  if (shown.length === 0) return null;
  const figure = (r: Shown) => (
    <figure key={r.reactionId} className={`sticker-reaction${r.leaving ? ' leaving' : ''}`}>
      <ReactionImage stickerId={r.stickerId} animated={r.animated} alt={`Sticker de ${r.username}`} />
    </figure>
  );
  if (scatter) {
    return (
      <div className="sticker-reactions scattered" aria-live="polite">
        {shown.map((r) => (
          <span key={r.reactionId} className="sticker-reaction-spot" style={{ left: `${r.x}%`, top: `${r.y}%` }}>
            {figure(r)}
          </span>
        ))}
      </div>
    );
  }
  return (
    <div className="sticker-reactions" aria-live="polite">
      {shown.map(figure)}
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
      <VolumeSlider
        label="Volumen de sonidos de stickers"
        value={prefs.volume}
        onChange={(volume) => setStickerSoundPrefs({ muted: false, volume })}
      />
    </div>
  );
}
