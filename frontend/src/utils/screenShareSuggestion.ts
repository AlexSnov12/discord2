import { getScreenShareProfile, type ScreenShareQuality } from './voiceConfig.js';

/** What the screen-share menu knows about the hardware it runs on. */
export interface ShareHardware {
  /** Steam Deck model (desktop app only, from the DMI strings), or null. */
  steamDeck: 'lcd' | 'oled' | null;
  /** Native pixel size of the screen the app window is on, or null when unknown. */
  screen: { width: number; height: number } | null;
}

/**
 * A ceiling worth proposing for this hardware: sending more than the screen has only spends
 * upload and GPU (the capture never upscales), and on a Steam Deck the encoder shares one APU
 * with the game.
 */
export interface ScreenShareSuggestion {
  reason: 'steam-deck' | 'small-screen';
  /** Highest profile height worth sending. */
  maxHeight: number;
  /** Profile proposed when the user has not chosen one yet, and by the «Usar» button. */
  quality: ScreenShareQuality;
  /** Short explanation shown in the menu. */
  message: string;
}

/** The smallest profile height: below it nothing is proposed (720p is the floor). */
const MIN_PROFILE_HEIGHT = 720;
const FULL_HD_HEIGHT = 1080;

/** The Deck's own panel (both models): 1280×800 at 60 Hz (LCD) or 90 Hz (OLED). */
const STEAM_DECK_PANEL = '1280×800';

/**
 * Native size of the screen the window is on, in device pixels (CSS size × devicePixelRatio).
 * Uses the longer side as the width, so a rotated panel still reads as landscape.
 */
export function readNativeScreenSize(
  win: { screen?: { width?: number; height?: number }; devicePixelRatio?: number } | undefined =
    typeof window !== 'undefined' ? window : undefined,
): { width: number; height: number } | null {
  const w = win?.screen?.width;
  const h = win?.screen?.height;
  if (!w || !h || !Number.isFinite(w) || !Number.isFinite(h)) return null;
  const ratio = win?.devicePixelRatio && Number.isFinite(win.devicePixelRatio) ? win.devicePixelRatio : 1;
  const a = Math.round(w * ratio);
  const b = Math.round(h * ratio);
  return { width: Math.max(a, b), height: Math.min(a, b) };
}

export function suggestScreenShare(hw: ShareHardware): ScreenShareSuggestion | null {
  const screen = hw.screen;
  const smallScreen = screen !== null && screen.height < FULL_HD_HEIGHT;
  if (hw.steamDeck) {
    // Docked to a 1080p+ monitor the panel argument no longer applies, the shared GPU does.
    const panel = screen === null || smallScreen ? `pantalla de ${STEAM_DECK_PANEL} y ` : '';
    return {
      reason: 'steam-deck',
      maxHeight: MIN_PROFILE_HEIGHT,
      quality: '720p30',
      message:
        `Steam Deck: ${panel}GPU compartida con el juego. 720p se ve igual de nítido y le quita ` +
        'carga; 30 fps por defecto, 60 si el juego va sobrado.',
    };
  }
  if (smallScreen) {
    return {
      reason: 'small-screen',
      maxHeight: MIN_PROFILE_HEIGHT,
      quality: '720p30',
      message:
        `Tu pantalla es de ${screen.width}×${screen.height}: por encima de 720p no gana ` +
        'nitidez, solo gasta subida y GPU.',
    };
  }
  return null;
}

/** True when `quality` sends more lines than the suggestion proposes. */
export function exceedsSuggestion(
  quality: ScreenShareQuality,
  suggestion: ScreenShareSuggestion | null,
): boolean {
  return suggestion !== null && getScreenShareProfile(quality).height > suggestion.maxHeight;
}
