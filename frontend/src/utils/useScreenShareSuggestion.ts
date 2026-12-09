import { useEffect, useState } from 'react';
import { getDesktopDeviceInfo } from './nativeBridge.js';
import {
  exceedsSuggestion,
  readNativeScreenSize,
  suggestScreenShare,
  type ScreenShareSuggestion,
} from './screenShareSuggestion.js';
import type { ScreenShareQuality } from './voiceConfig.js';

/**
 * Hardware-based screen-share proposal (Steam Deck, screens under 1080p). When the user has
 * never saved a choice (`hasSaved` false) and the current quality is above the proposal, it is
 * preselected through `preselect` (not saved: it only becomes the user's choice if they share
 * or change something). A saved choice is never overridden; the menu shows the notice instead.
 */
export function useScreenShareSuggestion(
  quality: ScreenShareQuality,
  hasSaved: () => boolean,
  preselect: (quality: ScreenShareQuality) => void,
): ScreenShareSuggestion | null {
  const [suggestion, setSuggestion] = useState<ScreenShareSuggestion | null>(() =>
    suggestScreenShare({ steamDeck: null, screen: readNativeScreenSize() }),
  );

  useEffect(() => {
    let cancelled = false;
    void getDesktopDeviceInfo().then((info) => {
      if (cancelled || !info?.steamDeck) return;
      setSuggestion(suggestScreenShare({ steamDeck: info.steamDeck, screen: readNativeScreenSize() }));
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (suggestion && exceedsSuggestion(quality, suggestion) && !hasSaved()) {
      preselect(suggestion.quality);
    }
    // Only when the proposal appears: later changes are the user's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [suggestion]);

  return suggestion;
}
