import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { installLocalRtcShortcutFromDesktop } from './utils/localRtcShortcut.js';
import { primeVoiceCues } from './utils/soundEffects.js';
import { loadBrand } from './utils/brand.js';
import { isOverlayPage } from './overlay/protocol.js';
import { installOverlayFeed } from './overlay/feed.js';
// Mixtape: fuentes empaquetadas (funciona sin conexión en la app de escritorio) y estilos.
import '@fontsource/anton/400.css';
import '@fontsource-variable/archivo/index.css';
import '@fontsource/dm-mono/400.css';
import '@fontsource/dm-mono/500.css';
import './styles/tokens.css';
import './styles.css';
import './styles/mixtape.css';

const root = createRoot(document.getElementById('root')!);

if (isOverlayPage()) {
  // In-game overlay window of the desktop app (docs/overlay.md): transparent page with the
  // widgets only — no WebSocket, LiveKit or sounds; data arrives from the main window.
  document.documentElement.classList.add('overlay-root');
  const OverlayApp = lazy(() => import('./overlay/OverlayPage.js'));
  root.render(
    <StrictMode>
      <Suspense fallback={null}>
        <OverlayApp />
      </Suspense>
    </StrictMode>,
  );
} else {
  // Desktop app on the server's own PC: reach LiveKit over loopback instead of the VPN.
  installLocalRtcShortcutFromDesktop();

  // Keep the sound-cue AudioContext unlocked from the first click/key, so join/leave cues that
  // arrive later from the network are not dropped by the autoplay policy.
  primeVoiceCues();

  // Visible name «Yo y los X» (public endpoint: also before signing in).
  void loadBrand();

  // Desktop overlay: forward call/playlist/reaction snapshots to the overlay window.
  installOverlayFeed();

  root.render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
