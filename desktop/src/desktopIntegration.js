'use strict';

/**
 * Desktop integration of the app (no Electron imports: main.js passes `app`, unit-tested).
 *
 *  - **Linux, AppImage only** (`$APPIMAGE`): on every start it writes the menu entry
 *    `~/.local/share/applications/<name>.desktop` and the icon `~/.local/share/icons/hicolor/256x256/apps/<name>.png`,
 *    so the app shows up in the launcher with its icon and KDE/GNOME find the icon of the window
 *    on Wayland (they match the window's app_id with the `.desktop` name). `<name>` is what Electron
 *    uses for both the Wayland app_id and the X11 WM_CLASS: `CHROME_DESKTOP` (= `<app.name>.desktop`,
 *    `discord2-desktop`). After an update the AppImage may have another name: the next start
 *    rewrites `Exec`. A `.desktop` the user wrote by hand (without our `X-Discord2-Managed` mark) is
 *    never touched. DISCORD2_NO_DESKTOP_INTEGRATION=1 turns it off.
 *  - **Start with the system** (off by default): Linux writes / removes `~/.config/autostart/<name>.desktop`
 *    (AppImage only); Windows uses `app.setLoginItemSettings`. Both start the app with `--hidden`
 *    (straight to the tray).
 */

const path = require('node:path');
const { APP_NAME } = require('./brand');

const MANAGED_KEY = 'X-Discord2-Managed';
const HIDDEN_FLAG = '--hidden';

function isOff(value) {
  return ['1', 'true', 'yes'].includes(String(value || '').toLowerCase());
}

/** Base name (no `.desktop`) Electron gives the window: app_id on Wayland, WM_CLASS on X11. */
function desktopBaseName({ env, appName }) {
  const fromEnv = String((env && env.CHROME_DESKTOP) || '').replace(/\.desktop$/, '');
  const name = /^[A-Za-z0-9._-]+$/.test(fromEnv) ? fromEnv : String(appName || 'discord2-desktop');
  return name.replace(/[^A-Za-z0-9._-]/g, '-');
}

/** Quotes one Exec argument (Desktop Entry spec: `"` `` ` `` `$` `\` escaped, `%` doubled). */
function execArg(arg) {
  const s = String(arg).replace(/%/g, '%%');
  if (/^[A-Za-z0-9_\/.,:=+@-]+$/.test(s)) return s;
  return `"${s.replace(/(["`$\\])/g, '\\$1')}"`;
}

function desktopEntry({ appImage, name, autostart = false }) {
  const exec = [execArg(appImage), ...(autostart ? [HIDDEN_FLAG] : ['%U'])].join(' ');
  const lines = [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${APP_NAME}`,
    'Comment=Voz, video, chat, pantalla compartida y actividades compartidas con amigos',
    `Exec=${exec}`,
    `TryExec=${appImage.replace(/\n/g, '')}`,
    `Icon=${name}`,
    'Terminal=false',
    'Categories=Network;Chat;AudioVideo;',
    `StartupWMClass=${name}`,
  ];
  if (autostart) lines.push('X-GNOME-Autostart-enabled=true');
  lines.push(`${MANAGED_KEY}=true`, '');
  return lines.join('\n');
}

function linuxPaths({ env, home, name }) {
  const data = env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  const config = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return {
    menu: path.join(data, 'applications', `${name}.desktop`),
    icon: path.join(data, 'icons', 'hicolor', '256x256', 'apps', `${name}.png`),
    autostart: path.join(config, 'autostart', `${name}.desktop`),
  };
}

function readOrNull(fs, file) {
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

/** Writes `content` unless the file already has it. Returns true if it wrote. */
function writeIfChanged(fs, file, content) {
  const current = readOrNull(fs, file);
  const next = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  if (current && Buffer.compare(current, next) === 0) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, next);
  fs.renameSync(tmp, file);
  return true;
}

/** True for a `.desktop` we wrote (so we may rewrite or delete it). */
function isManaged(fs, file) {
  const current = readOrNull(fs, file);
  return Boolean(current && current.toString('utf8').includes(`${MANAGED_KEY}=true`));
}

function createDesktopIntegration({ app, fs, env = process.env, platform = process.platform, home, iconPath, log = () => undefined }) {
  const appImage = env.APPIMAGE || '';
  const name = desktopBaseName({ env, appName: app.getName() });
  const paths = platform === 'linux' && home ? linuxPaths({ env, home, name }) : null;
  const linuxOk = Boolean(paths && appImage && path.isAbsolute(appImage));

  /** Linux menu entry + icon, and refresh `Exec` in the autostart entry if it exists. */
  function syncLinux() {
    if (!linuxOk || isOff(env.DISCORD2_NO_DESKTOP_INTEGRATION)) return { done: false };
    const written = [];
    const ours = readOrNull(fs, paths.menu) === null || isManaged(fs, paths.menu);
    // The icon too is left alone if the user set up their own entry (and maybe their own icon).
    const icon = readOrNull(fs, iconPath);
    if (icon && (ours || readOrNull(fs, paths.icon) === null) && writeIfChanged(fs, paths.icon, icon)) written.push(paths.icon);
    if (ours) {
      if (writeIfChanged(fs, paths.menu, desktopEntry({ appImage, name }))) written.push(paths.menu);
    } else {
      log(`[desktop] ${paths.menu} lo escribió otra persona o programa: no se toca`);
    }
    if (isManaged(fs, paths.autostart) && writeIfChanged(fs, paths.autostart, desktopEntry({ appImage, name, autostart: true }))) {
      written.push(paths.autostart);
    }
    for (const file of written) log(`[desktop] integración: ${file}`);
    return { done: true, written };
  }

  /** Whether «Iniciar con el sistema» can be offered here. */
  function autostartSupported() {
    return platform === 'win32' || linuxOk;
  }

  function getAutostart() {
    if (platform === 'win32') {
      try {
        return app.getLoginItemSettings({ args: [HIDDEN_FLAG] }).openAtLogin === true;
      } catch {
        return false;
      }
    }
    return linuxOk && isManaged(fs, paths.autostart);
  }

  /** Turns it on or off; returns the resulting state. */
  function setAutostart(on) {
    if (platform === 'win32') {
      app.setLoginItemSettings({ openAtLogin: on === true, args: [HIDDEN_FLAG] });
      return getAutostart();
    }
    if (!linuxOk) return false;
    if (on === true) {
      writeIfChanged(fs, paths.autostart, desktopEntry({ appImage, name, autostart: true }));
    } else if (isManaged(fs, paths.autostart)) {
      fs.rmSync(paths.autostart, { force: true });
    }
    return getAutostart();
  }

  return { name, paths, syncLinux, autostartSupported, getAutostart, setAutostart };
}

/** Started by «Iniciar con el sistema»: go to the tray without showing the window. */
function startedHidden(argv) {
  return Array.isArray(argv) && argv.includes(HIDDEN_FLAG);
}

module.exports = { createDesktopIntegration, desktopEntry, desktopBaseName, execArg, startedHidden, HIDDEN_FLAG, MANAGED_KEY };
