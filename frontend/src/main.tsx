import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { installLocalRtcShortcutFromDesktop } from './utils/localRtcShortcut.js';
import { primeVoiceCues } from './utils/soundEffects.js';
import './styles.css';

// Desktop app on the server's own PC: reach LiveKit over loopback instead of the VPN.
installLocalRtcShortcutFromDesktop();

// Keep the sound-cue AudioContext unlocked from the first click/key, so join/leave cues that
// arrive later from the network are not dropped by the autoplay policy.
primeVoiceCues();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
