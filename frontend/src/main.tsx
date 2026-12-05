import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { installLocalRtcShortcutFromDesktop } from './utils/localRtcShortcut.js';
import './styles.css';

// Desktop app on the server's own PC: reach LiveKit over loopback instead of the VPN.
installLocalRtcShortcutFromDesktop();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
