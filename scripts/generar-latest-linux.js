#!/usr/bin/env node
'use strict';

/**
 * Escribe `latest-linux.yml` (feed de electron-updater para la AppImage) junto a una AppImage ya
 * empaquetada por scripts/package-appimage.sh. Mismo formato que el que genera electron-builder:
 *
 *   version: 2.6.1
 *   files:
 *     - url: Discord2-2.6.1.AppImage
 *       sha512: <base64>
 *       size: 143997432
 *   path: Discord2-2.6.1.AppImage
 *   sha512: <base64>
 *   releaseDate: '2026-12-09T10:00:00.000Z'
 *
 * Sin firmar: la firma (`discord2Signature`) la añade scripts/firmar-actualizacion.js al publicar.
 *
 * Uso: node scripts/generar-latest-linux.js <Discord2-X.Y.Z.AppImage> <X.Y.Z>
 */

const fs = require('node:fs');
const path = require('node:path');

const { sha512File } = require('../desktop/src/updateSignature');

/** Nombre versionado de la AppImage (el que usa electron-builder: `${productName}-${version}`). */
function appImageName(version) {
  if (!/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(String(version))) throw new Error(`versión no válida: ${version}`);
  return `Discord2-${version}.AppImage`;
}

function linuxFeedYml({ version, file, sha512, size, releaseDate }) {
  if (/[\s'"#:]/.test(file)) throw new Error(`nombre de archivo no apto para el feed: ${file}`);
  return [
    `version: ${version}`,
    'files:',
    `  - url: ${file}`,
    `    sha512: ${sha512}`,
    `    size: ${size}`,
    `path: ${file}`,
    `sha512: ${sha512}`,
    `releaseDate: '${releaseDate}'`,
    '',
  ].join('\n');
}

async function writeLinuxFeed(appImagePath, version, { now = () => new Date() } = {}) {
  const file = path.basename(appImagePath);
  if (file !== appImageName(version)) throw new Error(`la AppImage debería llamarse ${appImageName(version)}, no ${file}`);
  const sha512 = await sha512File(appImagePath);
  const { size } = fs.statSync(appImagePath);
  const ymlPath = path.join(path.dirname(appImagePath), 'latest-linux.yml');
  fs.writeFileSync(ymlPath, linuxFeedYml({ version, file, sha512, size, releaseDate: now().toISOString() }));
  return ymlPath;
}

module.exports = { appImageName, linuxFeedYml, writeLinuxFeed };

if (require.main === module) {
  const [appImage, version] = process.argv.slice(2);
  if (!appImage || !version) {
    console.error('uso: generar-latest-linux.js <Discord2-X.Y.Z.AppImage> <X.Y.Z>');
    process.exit(2);
  }
  writeLinuxFeed(appImage, version)
    .then((p) => console.log(`Feed: ${p}`))
    .catch((err) => {
      console.error(`generar-latest-linux: ${err.message}`);
      process.exit(1);
    });
}
