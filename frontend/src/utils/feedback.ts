/**
 * Central sound feedback ("paleta sonora Mixtape").
 *
 * Every cue is synthesised with Web Audio (no files): tape-deck clunks, cassette keys,
 * fast-forward chirps and lo-fi walkman beeps. Call `feedback('mute')` from any action;
 * the module decides whether it plays, according to the user's preferences (volume,
 * category switches, do-not-disturb), whether the tab is in the background, and an
 * anti-spam layer (per-cue cooldown plus a global budget) so cues never pile up.
 *
 * Sound is never the only signal: every action wired here also changes visible state
 * (icon, toast, badge). See docs/DISENO.md.
 */

import { gainToSlider, sliderToGain } from './volumeCurve.js';

export type FeedbackCategory = 'voice' | 'messages' | 'playlist' | 'whiteboard' | 'system';

export type FeedbackCue =
  // Cara A · voz
  | 'join'
  | 'leave'
  | 'peerJoin'
  | 'peerLeave'
  | 'mute'
  | 'unmute'
  | 'deafen'
  | 'undeafen'
  | 'shareStart'
  | 'shareStop'
  | 'peerShare'
  // Cara B · mensajes y reacciones
  | 'message'
  | 'mention'
  | 'react'
  | 'ring'
  // Cara C · playlist
  | 'queueAdd'
  | 'next'
  | 'prev'
  | 'playlistSave'
  | 'queueRemove'
  // Cara D · pizarrón
  | 'boardCleared'
  | 'boardExport'
  | 'boardPeer'
  // Cara E · sistema
  | 'copy'
  | 'uploadDone'
  | 'error'
  | 'disconnect'
  | 'reconnect'
  | 'click';

interface CueMeta {
  category: FeedbackCategory;
  /** 1 = alta (bypasses the global budget), 2 = media, 3 = baja. */
  priority: 1 | 2 | 3;
  /** Minimum gap between two plays of the same cue. Bursts inside it collapse into one. */
  cooldownMs: number;
  /** Plays while the tab is hidden (network events worth hearing from another window). */
  background: boolean;
  /** Still plays with "No molestar" on. */
  bypassDnd?: boolean;
  /** Short vibration on devices that support it (phones). */
  vibrate?: number[];
}

const CUES: Record<FeedbackCue, CueMeta> = {
  join: { category: 'voice', priority: 1, cooldownMs: 400, background: true },
  leave: { category: 'voice', priority: 1, cooldownMs: 400, background: true },
  peerJoin: { category: 'voice', priority: 2, cooldownMs: 900, background: true },
  peerLeave: { category: 'voice', priority: 2, cooldownMs: 900, background: true },
  mute: { category: 'voice', priority: 1, cooldownMs: 80, background: true },
  unmute: { category: 'voice', priority: 1, cooldownMs: 80, background: true },
  deafen: { category: 'voice', priority: 1, cooldownMs: 80, background: true },
  undeafen: { category: 'voice', priority: 1, cooldownMs: 80, background: true },
  shareStart: { category: 'voice', priority: 2, cooldownMs: 600, background: true },
  shareStop: { category: 'voice', priority: 2, cooldownMs: 600, background: true },
  peerShare: { category: 'voice', priority: 3, cooldownMs: 1500, background: true },
  message: { category: 'messages', priority: 2, cooldownMs: 1500, background: true },
  mention: { category: 'messages', priority: 1, cooldownMs: 1500, background: true, vibrate: [60, 40, 60] },
  react: { category: 'messages', priority: 3, cooldownMs: 250, background: false },
  ring: {
    category: 'messages',
    priority: 1,
    cooldownMs: 3000,
    background: true,
    bypassDnd: true,
    vibrate: [120, 60, 120],
  },
  queueAdd: { category: 'playlist', priority: 2, cooldownMs: 150, background: false },
  next: { category: 'playlist', priority: 2, cooldownMs: 200, background: false },
  prev: { category: 'playlist', priority: 2, cooldownMs: 200, background: false },
  playlistSave: { category: 'playlist', priority: 2, cooldownMs: 500, background: false },
  queueRemove: { category: 'playlist', priority: 3, cooldownMs: 150, background: false },
  boardCleared: { category: 'whiteboard', priority: 2, cooldownMs: 1000, background: false },
  boardExport: { category: 'whiteboard', priority: 3, cooldownMs: 500, background: false },
  boardPeer: { category: 'whiteboard', priority: 3, cooldownMs: 2000, background: false },
  copy: { category: 'system', priority: 3, cooldownMs: 150, background: false },
  uploadDone: { category: 'system', priority: 3, cooldownMs: 500, background: false },
  error: { category: 'system', priority: 1, cooldownMs: 700, background: false, bypassDnd: true, vibrate: [40] },
  disconnect: { category: 'system', priority: 1, cooldownMs: 4000, background: true },
  reconnect: { category: 'system', priority: 1, cooldownMs: 4000, background: true },
  click: { category: 'system', priority: 3, cooldownMs: 60, background: false },
};

export const FEEDBACK_CUES = Object.keys(CUES) as FeedbackCue[];

export function cueCategory(cue: FeedbackCue): FeedbackCategory {
  return CUES[cue].category;
}

// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------

export interface FeedbackPrefs {
  /** 0..1 slider position of the effects volume on the perceptual curve (`utils/volumeCurve.ts`). */
  volume: number;
  categories: Record<FeedbackCategory, boolean>;
  /** Silences everything except the incoming call and your own errors. */
  doNotDisturb: boolean;
  /** Generic button click (`click`); off by default. */
  buttonClicks: boolean;
}

export const FEEDBACK_CATEGORIES: FeedbackCategory[] = ['voice', 'messages', 'playlist', 'whiteboard', 'system'];

export const DEFAULT_FEEDBACK_PREFS: FeedbackPrefs = {
  volume: 0.9,
  categories: { voice: true, messages: true, playlist: true, whiteboard: true, system: true },
  doNotDisturb: false,
  buttonClicks: false,
};

const PREFS_KEY = 'discord2.feedbackSounds';
/** Marks prefs whose volume is already a curve position (older ones stored a linear gain). */
const VOLUME_SCALE = 'perceptual';

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

function normalizePrefs(raw: unknown): FeedbackPrefs {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const cats = obj.categories && typeof obj.categories === 'object' ? (obj.categories as Record<string, unknown>) : {};
  const categories = { ...DEFAULT_FEEDBACK_PREFS.categories };
  for (const c of FEEDBACK_CATEGORIES) if (typeof cats[c] === 'boolean') categories[c] = cats[c] as boolean;
  return {
    volume: typeof obj.volume === 'number' && Number.isFinite(obj.volume) ? clamp01(obj.volume) : DEFAULT_FEEDBACK_PREFS.volume,
    categories,
    doNotDisturb: obj.doNotDisturb === true,
    buttonClicks: obj.buttonClicks === true,
  };
}

export function loadFeedbackPrefs(): FeedbackPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) ?? 'null') as Record<string, unknown> | null;
    // Migration: before the perceptual curve the volume was the linear gain itself; keep the
    // same loudness by moving the slider to the position that gives that gain.
    if (raw && typeof raw === 'object' && raw.volumeScale !== VOLUME_SCALE && typeof raw.volume === 'number' &&
        Number.isFinite(raw.volume)) {
      raw.volume = gainToSlider(clamp01(raw.volume));
    }
    return normalizePrefs(raw);
  } catch {
    return normalizePrefs(null);
  }
}

let prefs: FeedbackPrefs | null = null;
const listeners = new Set<() => void>();

export function getFeedbackPrefs(): FeedbackPrefs {
  return (prefs ??= loadFeedbackPrefs());
}

export function setFeedbackPrefs(next: FeedbackPrefs): void {
  prefs = normalizePrefs(next);
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ ...prefs, volumeScale: VOLUME_SCALE }));
  } catch {
    /* storage unavailable */
  }
  if (master) master.gain.value = masterLevel(prefs.volume);
  for (const l of listeners) l();
}

export function subscribeFeedbackPrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// ---------------------------------------------------------------------------
// Gating: preferences, background tab and anti-spam
// ---------------------------------------------------------------------------

const GLOBAL_WINDOW_MS = 1000;
const GLOBAL_BUDGET = 4;
const lastPlayed = new Map<FeedbackCue, number>();
let recent: number[] = [];

export interface FeedbackOptions {
  /** Preview from the settings ("Probar"): plays unless the volume is 0. */
  force?: boolean;
}

/** Why a cue would not play right now, or null if it would. Does not change any state. */
export function feedbackBlockedReason(cue: FeedbackCue, now = Date.now()): string | null {
  const meta = CUES[cue];
  if (!meta) return 'unknown';
  const p = getFeedbackPrefs();
  if (p.volume <= 0) return 'volume';
  if (!p.categories[meta.category]) return 'category';
  if (cue === 'click' && !p.buttonClicks) return 'clicks';
  if (p.doNotDisturb && !meta.bypassDnd) return 'dnd';
  if (!meta.background && typeof document !== 'undefined' && document.visibilityState === 'hidden') return 'hidden';
  const last = lastPlayed.get(cue);
  if (last !== undefined && now - last < meta.cooldownMs) return 'cooldown';
  if (meta.priority > 1 && recent.filter((t) => now - t < GLOBAL_WINDOW_MS).length >= GLOBAL_BUDGET) return 'budget';
  return null;
}

type Player = (cue: FeedbackCue) => void;
let player: Player = synthesize;

/**
 * Plays a cue if the user's settings allow it. Returns whether it was played (or handed to
 * the synth). Never throws.
 */
export function feedback(cue: FeedbackCue, options: FeedbackOptions = {}): boolean {
  try {
    const now = Date.now();
    const reason = feedbackBlockedReason(cue, now);
    if (reason && !(options.force && reason !== 'volume' && reason !== 'unknown')) {
      return false;
    }
    lastPlayed.set(cue, now);
    recent = recent.filter((t) => now - t < GLOBAL_WINDOW_MS);
    recent.push(now);
    player(cue);
    const pattern = CUES[cue].vibrate;
    if (pattern && typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(pattern);
      } catch {
        /* not allowed */
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** Test helper: swap the synth, forget preferences and anti-spam state. */
export function resetFeedbackForTests(testPlayer?: Player): void {
  prefs = null;
  lastPlayed.clear();
  recent = [];
  player = testPlayer ?? synthesize;
  ctx = null;
  master = null;
  noiseBuffer = null;
}

// ---------------------------------------------------------------------------
// Web Audio engine
// ---------------------------------------------------------------------------

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let noiseBuffer: AudioBuffer | null = null;
let unlockInstalled = false;

/** Master level for the slider position (cue gains were tuned for ~1.0 at a 0.7 linear gain). */
const masterLevel = (volume: number) => sliderToGain(volume) * 1.4;

function getContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  // A closed context (device change, system sleep in some engines) can never play again.
  if (!ctx || ctx.state === 'closed') {
    try {
      ctx = new Ctor({ latencyHint: 'interactive' });
    } catch {
      return null;
    }
    master = ctx.createGain();
    master.gain.value = masterLevel(getFeedbackPrefs().volume);
    // Gentle lo-fi top end, shared by every cue.
    const tapeTone = ctx.createBiquadFilter();
    tapeTone.type = 'lowpass';
    tapeTone.frequency.value = 7500;
    master.connect(tapeTone);
    tapeTone.connect(ctx.destination);
    noiseBuffer = null;
  }
  return ctx;
}

/**
 * Browsers start the context "suspended" until a user gesture, and it can suspend again
 * (sleep, output device change). Resume on every pointer/key press so cues that arrive
 * later from network events (someone joins) are not silently dropped.
 */
function installUnlock(): void {
  if (unlockInstalled || typeof document === 'undefined') return;
  unlockInstalled = true;
  const unlock = () => {
    const c = getContext();
    if (c && c.state !== 'running') void c.resume().catch(() => undefined);
  };
  for (const ev of ['pointerdown', 'keydown', 'touchstart'] as const) {
    document.addEventListener(ev, unlock, { capture: true, passive: true });
  }
  // Optional cassette-key click on every enabled button (off unless the user turns it on).
  document.addEventListener(
    'click',
    (e) => {
      if (!getFeedbackPrefs().buttonClicks) return;
      const el = e.target instanceof Element ? e.target.closest('button, [role="button"], [role="tab"]') : null;
      if (el && !(el as HTMLButtonElement).disabled) feedback('click');
    },
    { capture: true, passive: true },
  );
}

/** Call early (and from user gestures) so later cues can play. */
export function primeFeedback(): void {
  installUnlock();
  if (ctx && ctx.state !== 'running') void ctx.resume().catch(() => undefined);
}

interface ToneSpec {
  f: number;
  d: number;
  at?: number;
  to?: number;
  slide?: number;
  g?: number;
  a?: number;
  type?: OscillatorType;
  lp?: number;
  lpTo?: number;
  /** Tape wow: vibrato depth in cents and its rate in Hz. */
  wow?: number;
  rate?: number;
}

interface NoiseSpec {
  d: number;
  at?: number;
  g?: number;
  a?: number;
  ft?: BiquadFilterType;
  f?: number;
  to?: number;
  q?: number;
}

function envelope(g: GainNode, t: number, peak: number, attack: number, dur: number): void {
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(peak, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
}

function scheduler(c: AudioContext, out: AudioNode) {
  // Small lead so the first attack is never in the past by the time the graph runs.
  const t0 = c.currentTime + 0.03;

  const tone = (o: ToneSpec) => {
    const t = t0 + (o.at ?? 0);
    const osc = c.createOscillator();
    const g = c.createGain();
    osc.type = o.type ?? 'sine';
    osc.frequency.setValueAtTime(o.f, t);
    if (o.to) osc.frequency.exponentialRampToValueAtTime(o.to, t + (o.slide ?? o.d));
    let node: AudioNode = osc;
    const extra: AudioNode[] = [];
    if (o.lp) {
      const f = c.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.setValueAtTime(o.lp, t);
      if (o.lpTo) f.frequency.exponentialRampToValueAtTime(o.lpTo, t + o.d);
      osc.connect(f);
      node = f;
      extra.push(f);
    }
    let lfo: OscillatorNode | null = null;
    if (o.wow) {
      lfo = c.createOscillator();
      const depth = c.createGain();
      lfo.frequency.value = o.rate ?? 5;
      depth.gain.value = o.wow;
      lfo.connect(depth);
      depth.connect(osc.detune);
      lfo.start(t);
      lfo.stop(t + o.d + 0.05);
      extra.push(depth);
    }
    envelope(g, t, o.g ?? 0.08, o.a ?? 0.01, o.d);
    node.connect(g);
    g.connect(out);
    osc.start(t);
    osc.stop(t + o.d + 0.05);
    osc.onended = () => {
      osc.disconnect();
      g.disconnect();
      lfo?.disconnect();
      for (const n of extra) n.disconnect();
    };
  };

  const noise = (o: NoiseSpec) => {
    const t = t0 + (o.at ?? 0);
    if (!noiseBuffer) {
      noiseBuffer = c.createBuffer(1, c.sampleRate, c.sampleRate);
      const data = noiseBuffer.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    }
    const src = c.createBufferSource();
    const f = c.createBiquadFilter();
    const g = c.createGain();
    src.buffer = noiseBuffer;
    src.loop = true;
    f.type = o.ft ?? 'bandpass';
    f.frequency.setValueAtTime(o.f ?? 1000, t);
    if (o.to) f.frequency.exponentialRampToValueAtTime(o.to, t + o.d);
    f.Q.value = o.q ?? 1;
    envelope(g, t, o.g ?? 0.1, o.a ?? 0.004, o.d);
    src.connect(f);
    f.connect(g);
    g.connect(out);
    src.start(t, Math.random() * 0.5);
    src.stop(t + o.d + 0.05);
    src.onended = () => {
      src.disconnect();
      f.disconnect();
      g.disconnect();
    };
  };

  /** Tape-deck mechanism: low thump. */
  const clunk = (at = 0, g = 0.35) => {
    noise({ at, d: 0.06, g, ft: 'lowpass', f: 700, q: 0.7 });
    tone({ at, f: 140, to: 55, d: 0.08, g: g * 0.5 });
  };
  /** Cassette piano key: short bright click. */
  const key = (at = 0, g = 0.22, f = 2600) => {
    noise({ at, d: 0.022, g, ft: 'bandpass', f, q: 3 });
    tone({ at, f: f * 0.7, d: 0.012, g: g * 0.15, type: 'square' });
  };
  /** Faint vinyl crackle. */
  const crackle = (at: number, d: number, g: number, n: number) => {
    for (let i = 0; i < n; i++) {
      noise({ at: at + Math.random() * d, d: 0.006, g: g * (0.4 + Math.random() * 0.6), ft: 'highpass', f: 3000, q: 0.7 });
    }
  };

  return { tone, noise, clunk, key, crackle };
}

type Synth = ReturnType<typeof scheduler>;

const SOUNDS: Record<FeedbackCue, (s: Synth) => void> = {
  // A1 Play
  join: ({ clunk, tone }) => {
    clunk(0);
    tone({ at: 0.07, f: 440, d: 0.1, g: 0.08, wow: 12 });
    tone({ at: 0.15, f: 587.33, d: 0.18, g: 0.09, wow: 12 });
  },
  // A2 Stop
  leave: ({ clunk, tone }) => {
    clunk(0, 0.3);
    tone({ at: 0.04, f: 523, to: 190, slide: 0.34, d: 0.36, g: 0.08, type: 'triangle', lp: 2200, lpTo: 500 });
  },
  // A3 Cinta entra
  peerJoin: ({ key, tone }) => {
    key(0, 0.12, 3200);
    tone({ at: 0.02, f: 587.33, d: 0.08, g: 0.05, type: 'triangle' });
    tone({ at: 0.09, f: 783.99, d: 0.12, g: 0.05, type: 'triangle' });
  },
  // A4 Cinta sale
  peerLeave: ({ key, tone }) => {
    key(0, 0.12, 2400);
    tone({ at: 0.02, f: 659.25, d: 0.08, g: 0.05, type: 'triangle' });
    tone({ at: 0.09, f: 493.88, d: 0.13, g: 0.05, type: 'triangle' });
  },
  // A5 Pausa
  mute: ({ key, tone }) => {
    key(0, 0.3, 1500);
    tone({ at: 0.015, f: 300, d: 0.07, g: 0.06, type: 'triangle' });
  },
  // A6 Rec
  unmute: ({ key, tone }) => {
    key(0, 0.3, 2600);
    tone({ at: 0.015, f: 560, d: 0.07, g: 0.06, type: 'triangle' });
  },
  // A7 Cascos fuera
  deafen: ({ key, noise, tone }) => {
    key(0, 0.28, 1800);
    noise({ at: 0.02, d: 0.18, g: 0.09, ft: 'lowpass', f: 3000, to: 250 });
    tone({ at: 0.03, f: 420, to: 280, d: 0.15, g: 0.06, type: 'triangle' });
  },
  // A8 Cascos puestos
  undeafen: ({ key, noise, tone }) => {
    key(0, 0.28, 2400);
    noise({ at: 0.02, d: 0.18, g: 0.09, ft: 'lowpass', f: 250, to: 3000 });
    tone({ at: 0.03, f: 320, to: 520, d: 0.15, g: 0.06, type: 'triangle' });
  },
  // A9 Tocadiscos (redesigned: soft needle landing + warm two-note chime)
  shareStart: ({ noise, crackle, tone }) => {
    noise({ d: 0.05, g: 0.12, ft: 'lowpass', f: 320 });
    crackle(0.02, 0.18, 0.06, 4);
    tone({ at: 0.05, f: 783.99, d: 0.16, g: 0.06, a: 0.02 });
    tone({ at: 0.14, f: 1046.5, d: 0.26, g: 0.06, a: 0.02 });
  },
  // A10 Brazo arriba
  shareStop: ({ key, tone }) => {
    key(0, 0.14, 1800);
    tone({ at: 0.02, f: 1046.5, d: 0.12, g: 0.055, a: 0.02 });
    tone({ at: 0.11, f: 783.99, d: 0.2, g: 0.05, a: 0.02 });
  },
  // A11 Otra emisión
  peerShare: ({ tone }) => {
    tone({ f: 1046.5, d: 0.1, g: 0.035, a: 0.02 });
    tone({ at: 0.08, f: 1318.5, d: 0.18, g: 0.035, a: 0.02 });
  },
  // B1 Bip walkman
  message: ({ tone }) => {
    tone({ f: 880, d: 0.06, g: 0.05, type: 'square', lp: 2400 });
    tone({ at: 0.08, f: 1174.66, d: 0.09, g: 0.05, type: 'square', lp: 2400 });
  },
  // B2 Doble bip
  mention: ({ tone }) => {
    tone({ f: 988, d: 0.07, g: 0.055, type: 'square', lp: 2600 });
    tone({ at: 0.09, f: 1318.5, d: 0.07, g: 0.055, type: 'square', lp: 2600 });
    tone({ at: 0.22, f: 1318.5, d: 0.07, g: 0.055, type: 'square', lp: 2600 });
  },
  // B3 Pegatina
  react: ({ tone, noise }) => {
    tone({ f: 900, to: 260, slide: 0.08, d: 0.1, g: 0.09 });
    noise({ d: 0.03, g: 0.06, ft: 'highpass', f: 4000 });
  },
  // B4 Timbre de pletina
  ring: ({ tone }) => {
    for (let r = 0; r < 2; r++) {
      tone({ at: r * 0.42, f: 740, d: 0.14, g: 0.07, type: 'triangle', wow: 20, rate: 14 });
      tone({ at: r * 0.42 + 0.16, f: 988, d: 0.18, g: 0.07, type: 'triangle', wow: 20, rate: 14 });
    }
  },
  // C1 Cinta al hueco
  queueAdd: ({ key, tone }) => {
    key(0, 0.2, 2200);
    tone({ at: 0.02, f: 400, to: 900, slide: 0.09, d: 0.1, g: 0.05, type: 'triangle' });
  },
  // C2 Avance rápido
  next: ({ key, tone }) => {
    key(0, 0.2, 2600);
    tone({ at: 0.02, f: 300, to: 1400, slide: 0.22, d: 0.24, g: 0.035, type: 'sawtooth', lp: 1800, wow: 40, rate: 28 });
  },
  // C3 Rebobinado
  prev: ({ key, tone }) => {
    key(0, 0.2, 2600);
    tone({ at: 0.02, f: 1400, to: 300, slide: 0.22, d: 0.24, g: 0.035, type: 'sawtooth', lp: 1800, wow: 40, rate: 28 });
  },
  // C4 REC
  playlistSave: ({ clunk, tone }) => {
    clunk(0, 0.35);
    tone({ at: 0.1, f: 1000, d: 0.07, g: 0.05, type: 'square', lp: 3000 });
    tone({ at: 0.2, f: 1000, d: 0.07, g: 0.05, type: 'square', lp: 3000 });
  },
  // C5 Expulsar
  queueRemove: ({ clunk, noise }) => {
    clunk(0, 0.3);
    noise({ at: 0.03, d: 0.12, g: 0.08, ft: 'bandpass', f: 1600, to: 500, q: 2 });
  },
  // D1 Borrador
  boardCleared: ({ noise }) => {
    noise({ d: 0.32, g: 0.12, ft: 'bandpass', f: 600, to: 3500, q: 1.2, a: 0.06 });
  },
  // D2 Polaroid
  boardExport: ({ key, noise }) => {
    key(0, 0.3, 3500);
    noise({ at: 0.05, d: 0.09, g: 0.1, ft: 'highpass', f: 2000 });
    key(0.13, 0.2, 1800);
  },
  // D3 Alguien llega
  boardPeer: ({ tone }) => {
    tone({ f: 1046.5, d: 0.06, g: 0.035, type: 'triangle' });
    tone({ at: 0.06, f: 1568, d: 0.08, g: 0.03, type: 'triangle' });
  },
  // E1 Clic-clac
  copy: ({ key }) => {
    key(0, 0.22, 3000);
    key(0.06, 0.18, 2000);
  },
  // E2 Cara B lista
  uploadDone: ({ tone }) => {
    [523.25, 659.25, 783.99].forEach((f, i) => tone({ at: i * 0.06, f, d: 0.1, g: 0.05, type: 'triangle' }));
  },
  // E3 Cinta enganchada
  error: ({ tone }) => {
    tone({ f: 146, d: 0.12, g: 0.07, type: 'square', lp: 900 });
    tone({ f: 155, d: 0.12, g: 0.05, type: 'square', lp: 900 });
    tone({ at: 0.15, f: 110, d: 0.2, g: 0.07, type: 'square', lp: 700 });
  },
  // E4 Se va la luz
  disconnect: ({ tone }) => {
    tone({ f: 440, to: 90, slide: 0.6, d: 0.62, g: 0.08, type: 'triangle', lp: 2500, lpTo: 300, wow: 30, rate: 4 });
  },
  // E5 Vuelve la señal
  reconnect: ({ tone }) => {
    tone({ f: 110, to: 440, slide: 0.32, d: 0.34, g: 0.07, type: 'triangle', lp: 400, lpTo: 3000 });
    tone({ at: 0.36, f: 659.25, d: 0.14, g: 0.06 });
  },
  // E6 Tecla
  click: ({ key }) => key(0, 0.18, 2800),
};

function schedule(c: AudioContext, cue: FeedbackCue): void {
  if (!master) return;
  SOUNDS[cue](scheduler(c, master));
}

function synthesize(cue: FeedbackCue): void {
  installUnlock();
  const c = getContext();
  if (!c) return;
  if (c.state === 'running') {
    schedule(c, cue);
    return;
  }
  // Wait (briefly) for resume instead of scheduling into a frozen clock.
  void Promise.race([c.resume().catch(() => undefined), new Promise((r) => setTimeout(r, 300))])
    .then(() => {
      if (c.state === 'running') schedule(c, cue);
    })
    .catch(() => undefined);
}
