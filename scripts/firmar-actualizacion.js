#!/usr/bin/env node
'use strict';

/**
 * Firma las actualizaciones de la app de escritorio de Windows con la clave Ed25519 del proyecto.
 *
 * La app (desktop/src/updateSignature.js) solo instala un instalador cuyo sha512 y versión vengan
 * firmados con una de las claves públicas de desktop/src/updateKeys.js. La firma va como un campo
 * más de latest.yml (`discord2Signature`), así que Caddy no necesita servir ningún archivo nuevo.
 *
 * Uso:
 *   node scripts/firmar-actualizacion.js <carpeta>          firma <carpeta>/latest.yml
 *   node scripts/firmar-actualizacion.js --verificar <carpeta>
 *   node scripts/firmar-actualizacion.js --generar          crea la clave (no sobrescribe)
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

const DEFAULT_KEY = path.join(os.homedir(), '.config', 'discord2', 'firma-actualizaciones.pem');
const keyPath = () => process.env.DISCORD2_UPDATE_KEY || DEFAULT_KEY;

function die(msg) {
  console.error(`firmar-actualizacion: ${msg}`);
  process.exit(1);
}

/** Lee los campos de primer nivel `version`, `path`, `sha512` de latest.yml (formato de electron-builder). */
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

async function inspect(dir) {
  const ymlPath = path.join(dir, 'latest.yml');
  if (!fs.existsSync(ymlPath)) die(`no existe ${ymlPath}`);
  const yml = fs.readFileSync(ymlPath, 'utf8');
  const top = readTopLevel(yml);
  if (!top.version || !top.path) die('latest.yml sin version/path');
  const installer = path.join(dir, path.basename(top.path));
  if (!fs.existsSync(installer)) die(`no existe el instalador ${installer}`);
  const sha512 = await sha512File(installer);
  if (top.sha512 && top.sha512 !== sha512) die(`el sha512 de latest.yml no coincide con ${path.basename(installer)}`);
  return { ymlPath, yml, top, installer, sha512 };
}

async function sign(dir) {
  const file = keyPath();
  if (!fs.existsSync(file)) die(`no encuentro la clave privada en ${file} (usa --generar o DISCORD2_UPDATE_KEY)`);
  const mode = fs.statSync(file).mode & 0o077;
  if (mode) console.warn(`aviso: ${file} es legible por otros usuarios; ejecuta chmod 600 "${file}"`);
  const key = crypto.createPrivateKey(fs.readFileSync(file));
  const { ymlPath, yml, top, sha512 } = await inspect(dir);
  const signature = crypto.sign(null, Buffer.from(signedMessage(top.version, sha512)), key).toString('base64');
  if (!verifyUpdateSignature({ version: top.version, sha512, signature, publicKeys: UPDATE_PUBLIC_KEYS })) {
    die('la firma no verifica con ninguna clave de desktop/src/updateKeys.js: ¿clave equivocada?');
  }
  fs.writeFileSync(ymlPath, withSignature(yml, signature));
  console.log(`Firmado ${top.version} (${path.basename(top.path)}) en ${ymlPath}`);
}

async function check(dir) {
  const { top, sha512 } = await inspect(dir);
  const ok = verifyUpdateSignature({ version: top.version, sha512, signature: top[SIGNATURE_FIELD], publicKeys: UPDATE_PUBLIC_KEYS });
  console.log(ok ? `OK: ${top.version} firmado correctamente` : `MAL: ${top.version} sin firma válida`);
  process.exit(ok ? 0 : 1);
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

module.exports = { readTopLevel, withSignature };

if (require.main === module) {
  const args = process.argv.slice(2);
  const run = args[0] === '--generar'
    ? Promise.resolve(generate())
    : args[0] === '--verificar'
      ? check(args[1] || die('falta la carpeta'))
      : sign(args[0] || die('uso: firmar-actualizacion.js <carpeta con latest.yml>'));
  run.catch((err) => die(err && err.message ? err.message : String(err)));
}
