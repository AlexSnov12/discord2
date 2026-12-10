'use strict';

// Identifies the machine the shell runs on, for hardware-specific defaults in the UI
// (Steam Deck: 1280×800 screen and one APU shared by the game and the encoder).
//
// Linux exposes the SMBIOS/DMI strings without root in /sys/class/dmi/id. Valve's handhelds:
//   sys_vendor   = "Valve"
//   product_name = "Jupiter" (Steam Deck LCD) or "Galileo" (Steam Deck OLED)
// LiveKit also reports `deviceModel: "Jupiter"` for the native engine, read the same way.

const fs = require('fs');
const path = require('path');

const DMI_DIR = '/sys/class/dmi/id';

const STEAM_DECK_MODELS = Object.freeze({
  jupiter: 'lcd',
  galileo: 'oled',
});

/** `'lcd'`, `'oled'` or null from the DMI vendor and product strings. */
function steamDeckModel(vendor, product) {
  if (typeof vendor !== 'string' || typeof product !== 'string') return null;
  if (vendor.trim().toLowerCase() !== 'valve') return null;
  return STEAM_DECK_MODELS[product.trim().toLowerCase()] ?? null;
}

function readDmi(readFile, name) {
  try {
    const value = readFile(path.posix.join(DMI_DIR, name));
    return typeof value === 'string' ? value.trim().slice(0, 128) : '';
  } catch {
    return '';
  }
}

/**
 * `{ platform, vendor, product, steamDeck }`. `steamDeck` is `'lcd'`, `'oled'` or null.
 * Outside Linux (or when /sys is not readable, e.g. in a sandbox) vendor/product are ''.
 */
function readDeviceInfo({
  platform = process.platform,
  readFile = (file) => fs.readFileSync(file, 'utf8'),
} = {}) {
  const vendor = platform === 'linux' ? readDmi(readFile, 'sys_vendor') : '';
  const product = platform === 'linux' ? readDmi(readFile, 'product_name') : '';
  return Object.freeze({ platform, vendor, product, steamDeck: steamDeckModel(vendor, product) });
}

let cached = null;

/** {@link readDeviceInfo} once per process: the hardware does not change while running. */
function getDeviceInfo() {
  if (!cached) cached = readDeviceInfo();
  return cached;
}

module.exports = { steamDeckModel, readDeviceInfo, getDeviceInfo };
