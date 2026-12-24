'use strict';

/**
 * Visible name of the desktop shell: «Concord», fixed (window before connecting, tray tooltip, updater
 * dialogs). Internally the app is still «Discord 2» (`discord2` binary, appId, productName, userData path):
 * those identifiers never change, so installed apps keep updating themselves. Once the web UI loads, the
 * window title follows its `document.title` («Concord — …»).
 */
const APP_NAME = 'Concord';

module.exports = { APP_NAME };
