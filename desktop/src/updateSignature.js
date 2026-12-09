'use strict';

/**
 * Own provenance check for desktop updates, independent of any paid code-signing certificate.
 *
 * At release time `scripts/firmar-actualizacion.js` signs, with the project's Ed25519 private key
 * (kept off the repo, see docs/actualizaciones-firmadas.md), the message
 *   "discord2-update-v1\n<version>\n<sha512 of the installer, base64>\n"
 * and stores the signature in latest.yml as `discord2Signature`. Before installing, the app hashes
 * the file it actually downloaded and checks that signature against the public keys of
 * `updateKeys.js`. A server that is not ours (or a tampered latest.yml / installer, or an old
 * installer relabelled as a newer version) cannot produce a valid one.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');

const SIGNATURE_FIELD = 'discord2Signature';

function signedMessage(version, sha512) {
  return `discord2-update-v1\n${version}\n${sha512}\n`;
}

function publicKeyObject(key) {
  if (key && typeof key === 'object' && key.type === 'public') return key;
  return crypto.createPublicKey({ key: Buffer.from(String(key), 'base64'), format: 'der', type: 'spki' });
}

/** True when `signature` (base64) signs `version` + `sha512` with one of `publicKeys`. */
function verifyUpdateSignature({ version, sha512, signature, publicKeys }) {
  if (typeof version !== 'string' || !version || typeof sha512 !== 'string' || !sha512) return false;
  if (typeof signature !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) return false;
  const sig = Buffer.from(signature, 'base64');
  if (sig.length !== 64) return false;
  const msg = Buffer.from(signedMessage(version, sha512));
  for (const key of publicKeys || []) {
    try {
      if (crypto.verify(null, msg, publicKeyObject(key), sig)) return true;
    } catch {
      // malformed key: try the next one
    }
  }
  return false;
}

/** sha512 of a file, base64 (same format as latest.yml). */
function sha512File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha512');
    fs.createReadStream(filePath)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('base64')));
  });
}

/**
 * Checks a downloaded installer. Resolves `null` when it is genuine, or a Spanish reason
 * otherwise (never throws).
 */
async function verifyInstallerFile({ filePath, version, signature, publicKeys, hashFile = sha512File }) {
  if (!publicKeys || publicKeys.length === 0) return 'la app no tiene claves públicas de actualización';
  if (!signature) return 'la actualización no está firmada';
  if (!filePath) return 'no se encontró el archivo descargado';
  let sha512;
  try {
    sha512 = await hashFile(filePath);
  } catch (err) {
    return `no se pudo leer el instalador descargado (${err && err.message ? err.message : err})`;
  }
  return verifyUpdateSignature({ version, sha512, signature, publicKeys })
    ? null
    : 'la firma no corresponde a este instalador o no es del proyecto';
}

module.exports = {
  SIGNATURE_FIELD,
  signedMessage,
  verifyUpdateSignature,
  sha512File,
  verifyInstallerFile,
};
