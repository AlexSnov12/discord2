'use strict';

/**
 * Ed25519 public keys (SPKI DER, base64) whose signatures the app accepts for desktop updates
 * (`updateSignature.js`). The private key is NOT in the repo: see docs/actualizaciones-firmadas.md.
 * To rotate, add the new key here first, ship that version signed with the old key, then sign
 * with the new one and drop the old entry later.
 */
const UPDATE_PUBLIC_KEYS = Object.freeze([
  // 2026-12-09, clave del proyecto (privada: ~/.config/discord2/firma-actualizaciones.pem en Fedora).
  'MCowBQYDK2VwAyEAGHu1DCBt0h/Egx9SJdpYLjL9oimK0QKZwefzxRdibAU=',
]);

module.exports = { UPDATE_PUBLIC_KEYS };
