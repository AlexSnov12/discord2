import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { installLocalRtcShortcutFromDesktop } from './utils/localRtcShortcut.js';
import { primeVoiceCues } from './utils/soundEffects.js';
import { loadBrand } from './utils/brand.js';
// Mixtape: fuentes empaquetadas (funciona sin conexión en la app de escritorio) y estilos.
import '@fontsource/anton/400.css';
import '@fontsource-variable/archivo/index.css';
import '@fontsource/dm-mono/400.css';
import '@fontsource/dm-mono/500.css';
import './styles/tokens.css';
import './styles.css';
import './styles/mixtape.css';

// Desktop app on the server's own PC: reach LiveKit over loopback instead of the VPN.
installLocalRtcShortcutFromDesktop();

// Keep the sound-cue AudioContext unlocked from the first click/key, so join/leave cues that
// arrive later from the network are not dropped by the autoplay policy.
primeVoiceCues();

// Visible name «Yo y los X» (public endpoint: also before signing in).
void loadBrand();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
