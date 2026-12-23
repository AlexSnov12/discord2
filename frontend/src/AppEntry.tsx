import App from './App.js';
import { installLocalRtcShortcutFromDesktop } from './utils/localRtcShortcut.js';
import { primeVoiceCues } from './utils/soundEffects.js';
import { loadBrand } from './utils/brand.js';
import { installOverlayFeed } from './overlay/feed.js';
import { installAndroidBackButton, installAndroidPush } from './utils/androidShell.js';

// Only the main window initializes RTC, sound, branding and the overlay data feed.
installLocalRtcShortcutFromDesktop();
primeVoiceCues();
void loadBrand();
installOverlayFeed();
installAndroidBackButton();
installAndroidPush();

export default App;
