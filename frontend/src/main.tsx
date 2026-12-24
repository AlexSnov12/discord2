import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import { isOverlayPage } from './overlay/protocol.js';
import { deferPanel } from './components/ui/deferPanel.js';
import { installKeyboardWatcher } from './utils/keyboardOpen.js';
import { installStaleBuildReload } from './utils/staleBuild.js';
import { moveToPublicOrigin } from './utils/serverMove.js';
// Mixtape: fuentes empaquetadas (funciona sin conexión en la app de escritorio) y estilos.
import '@fontsource/anton/400.css';
import '@fontsource-variable/archivo/index.css';
import '@fontsource/dm-mono/400.css';
import '@fontsource/dm-mono/500.css';
import './styles/tokens.css';
import './styles.css';
import './styles/mixtape.css';
import './styles/movil.css';

// Versión nueva desplegada con la página abierta: recarga una vez (utils/staleBuild.ts).
installStaleBuildReload();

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
  // Opened on an old address of the server: go to the public one keeping the session (utils/serverMove.ts).
  void moveToPublicOrigin();
  installKeyboardWatcher();
  const App = deferPanel(() => import('./AppEntry.js'), 'la aplicación');
  root.render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
