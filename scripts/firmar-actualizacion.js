#!/usr/bin/env node
'use strict';

/**
 * Firma las actualizaciones de la app de escritorio (Windows y AppImage de Linux) con la clave
 * Ed25519 del proyecto.
 *
 * La app (desktop/src/updateSignature.js) solo instala un archivo cuyo sha512 y versión vengan
 * firmados con una de las claves públicas de desktop/src/updateKeys.js. La firma va como un campo
 * más del feed (`discord2Signature` en latest.yml para Windows y en latest-linux.yml para la
 * AppImage), así que Caddy no necesita servir ningún archivo nuevo.
 *
 * Uso:
 *   node scripts/firmar-actualizacion.js <carpeta>             firma latest.yml y/o latest-linux.yml
 *   node scripts/firmar-actualizacion.js <carpeta>/latest-linux.yml   firma solo ese feed
 *   node scripts/firmar-actualizacion.js --verificar <carpeta | feed.yml>
 *   node scripts/firmar-actualizacion.js --comprobar-clave     la clave existe y es de updateKeys.js
 *   node scripts/firmar-actualizacion.js --generar             crea la clave (no sobrescribe)
 *
 * Clave privada: $DISCORD2_UPDATE_KEY o ~/.config/discord2/firma-actualizaciones.pem (permisos
 * 600, nunca en el repo). Ver docs/actualizaciones-firmadas.md.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  signedMessage,
  sha512File,
  verifyUpdateSignature,
  SIGNATURE_FIELD,
} = require('../desktop/src/updateSignature');
const { UPDATE_PUBLIC_KEYS } = require('../desktop/src/updateKeys');

/** Feeds que se firman: Windows (NSIS) y Linux (AppImage) de electron-updater, y el APK (scripts/publicar-android.sh). */
const FEED_FILES = Object.freeze(['latest.yml', 'latest-linux.yml', 'latest-android.yml']);

const DEFAULT_KEY = path.join(os.homedir(), '.config', 'discord2', 'firma-actualizaciones.pem');
const keyPath = () => process.env.DISCORD2_UPDATE_KEY || DEFAULT_KEY;

class FirmaError extends Error {}

function die(msg) {
  console.error(`firmar-actualizacion: ${msg}`);
  process.exit(1);
}

/** Lee los campos de primer nivel `version`, `path`, `sha512` de latest*.yml (formato de electron-builder). */
function readTopLevel(yml) {
  const out = {};
  for (const line of yml.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if (/^'.*'$/.test(v)) v = v.slice(1, -1).replace(/''/g, "'");
    else if (/^".*"$/.test(v)) v = JSON.parse(v);
    out[m[1]] = v;
  }
  return out;
}

function withSignature(yml, signature) {
  const lines = yml.replace(/\s+$/, '').split(/\r?\n/).filter((l) => !l.startsWith(`${SIGNATURE_FIELD}:`));
  lines.push(`${SIGNATURE_FIELD}: ${signature}`);
  return `${lines.join('\n')}\n`;
}

/** `<carpeta>` → sus feeds presentes; `<algo>.yml` → solo ese. Lanza si no hay ninguno. */
function resolveFeeds(target) {
  if (/\.ya?ml$/i.test(target)) {
    if (!fs.existsSync(target)) throw new FirmaError(`no existe ${target}`);
    return [target];
  }
  const found = FEED_FILES.map((f) => path.join(target, f)).filter((f) => fs.existsSync(f));
  if (found.length === 0) throw new FirmaError(`no hay ${FEED_FILES.join(' ni ')} en ${target}`);
  return found;
}

async function inspect(ymlPath) {
  const yml = fs.readFileSync(ymlPath, 'utf8');
  const top = readTopLevel(yml);
  const name = path.basename(ymlPath);
  if (!top.version || !top.path) throw new FirmaError(`${name} sin version/path`);
  const file = path.join(path.dirname(ymlPath), path.basename(top.path));
  if (!fs.existsSync(file)) throw new FirmaError(`${name}: no existe ${file}`);
  const sha512 = await sha512File(file);
  if (top.sha512 && top.sha512 !== sha512) throw new FirmaError(`el sha512 de ${name} no coincide con ${path.basename(file)}`);
  return { ymlPath, yml, top, file, sha512 };
}

/** Firma un feed. Solo escribe si la firma verifica con `publicKeys` (las de la app). */
async function signFeed(ymlPath, { privateKey, publicKeys = UPDATE_PUBLIC_KEYS }) {
  const { yml, top, sha512 } = await inspect(ymlPath);
  const signature = crypto.sign(null, Buffer.from(signedMessage(top.version, sha512)), privateKey).toString('base64');
  if (!verifyUpdateSignature({ version: top.version, sha512, signature, publicKeys })) {
    throw new FirmaError('la firma no verifica con ninguna clave de desktop/src/updateKeys.js: ¿clave equivocada?');
  }
  fs.writeFileSync(ymlPath, withSignature(yml, signature));
  return { version: top.version, file: path.basename(top.path), ymlPath };
}

/** `{ ok, version, ymlPath }`: la firma del feed corresponde a su archivo y a una clave de la app. */
async function checkFeed(ymlPath, { publicKeys = UPDATE_PUBLIC_KEYS } = {}) {
  const { top, sha512 } = await inspect(ymlPath);
  const ok = verifyUpdateSignature({ version: top.version, sha512, signature: top[SIGNATURE_FIELD], publicKeys });
  return { ok, version: top.version, ymlPath };
}

function loadPrivateKey() {
  const file = keyPath();
  if (!fs.existsSync(file)) throw new FirmaError(`no encuentro la clave privada en ${file} (usa --generar o DISCORD2_UPDATE_KEY)`);
  const mode = fs.statSync(file).mode & 0o077;
  if (mode) console.warn(`aviso: ${file} es legible por otros usuarios; ejecuta chmod 600 "${file}"`);
  return crypto.createPrivateKey(fs.readFileSync(file));
}

async function sign(target) {
  const privateKey = loadPrivateKey();
  for (const ymlPath of resolveFeeds(target)) {
    const r = await signFeed(ymlPath, { privateKey });
    console.log(`Firmado ${r.version} (${r.file}) en ${r.ymlPath}`);
  }
}

async function check(target) {
  let allOk = true;
  for (const ymlPath of resolveFeeds(target)) {
    const r = await checkFeed(ymlPath);
    console.log(r.ok ? `OK: ${path.basename(ymlPath)} ${r.version} firmado correctamente` : `MAL: ${path.basename(ymlPath)} ${r.version} sin firma válida`);
    allOk = allOk && r.ok;
  }
  process.exit(allOk ? 0 : 1);
}

/** Falla antes de compilar nada si la clave no está o no es la que la app acepta. */
function checkKey() {
  const privateKey = loadPrivateKey();
  const msg = Buffer.from('discord2-comprobar-clave');
  const sig = crypto.sign(null, msg, privateKey);
  const pub = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64');
  if (!UPDATE_PUBLIC_KEYS.includes(pub) || !crypto.verify(null, msg, crypto.createPublicKey(privateKey), sig)) {
    throw new FirmaError(`la clave de ${keyPath()} no es ninguna de desktop/src/updateKeys.js`);
  }
  console.log(`Clave de firma lista (${keyPath()}).`);
}

function generate() {
  const file = keyPath();
  if (fs.existsSync(file)) die(`${file} ya existe; no se sobrescribe`);
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  console.log(`Clave privada: ${file} (600). Haz una copia de seguridad fuera de este equipo.`);
  console.log(`Clave pública (añádela a desktop/src/updateKeys.js):\n${pub}`);
}

module.exports = { FEED_FILES, readTopLevel, withSignature, resolveFeeds, signFeed, checkFeed };

if (require.main === module) {
  const args = process.argv.slice(2);
  const run = args[0] === '--generar'
    ? Promise.resolve().then(generate)
    : args[0] === '--comprobar-clave'
      ? Promise.resolve().then(checkKey)
      : args[0] === '--verificar'
        ? check(args[1] || die('falta la carpeta'))
        : sign(args[0] || die('uso: firmar-actualizacion.js <carpeta con latest.yml / latest-linux.yml>'));
  run.catch((err) => die(err && err.message ? err.message : String(err)));
}
