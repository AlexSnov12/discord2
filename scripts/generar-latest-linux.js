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
 *       blockMapSize: 98765
 *   path: Discord2-2.6.1.AppImage
 *   sha512: <base64>
 *   releaseDate: '2026-12-09T10:00:00.000Z'
 *
 * Antes de calcular el sha512 incrusta al final de la AppImage su «blockmap» (como hace el objetivo AppImage
 * de electron-builder: el mapa comprimido + 4 bytes con su tamaño) y anota `blockMapSize`. Con él, la app
 * descarga solo los bloques que cambian (electron-updater lee el mapa de la AppImage que corre y el de la
 * nueva); si algo falla, baja el archivo entero. El runtime de AppImage ignora lo que va tras el squashfs.
 * La firma sigue cubriendo el sha512 del archivo final: el diferencial lo reconstruye entero y se verifica
 * igual. DISCORD2_APPIMAGE_BLOCKMAP=0 lo omite (feed sin `blockMapSize`: descarga completa).
 *
 * Sin firmar: la firma (`discord2Signature`) la añade scripts/firmar-actualizacion.js al publicar.
 *
 * Uso: node scripts/generar-latest-linux.js <Discord2-X.Y.Z.AppImage> <X.Y.Z>
 */

const fs = require('node:fs');
const path = require('node:path');

const zlib = require('node:zlib');

const { sha512File } = require('../desktop/src/updateSignature');

const DESKTOP_DIR = path.join(__dirname, '..', 'desktop');

/** Nombre versionado de la AppImage (el que usa electron-builder: `${productName}-${version}`). */
function appImageName(version) {
  if (!/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(String(version))) throw new Error(`versión no válida: ${version}`);
  return `Discord2-${version}.AppImage`;
}

function linuxFeedYml({ version, file, sha512, size, blockMapSize, releaseDate }) {
  if (/[\s'"#:]/.test(file)) throw new Error(`nombre de archivo no apto para el feed: ${file}`);
  return [
    `version: ${version}`,
    'files:',
    `  - url: ${file}`,
    `    sha512: ${sha512}`,
    `    size: ${size}`,
    ...(Number.isInteger(blockMapSize) && blockMapSize > 0 ? [`    blockMapSize: ${blockMapSize}`] : []),
    `path: ${file}`,
    `sha512: ${sha512}`,
    `releaseDate: '${releaseDate}'`,
    '',
  ].join('\n');
}

/**
 * Tamaño del blockmap ya incrustado al final de `file` (el formato de electron-updater), o null si no lo
 * hay. Así, volver a ejecutar el script sobre la misma AppImage no añade un segundo mapa.
 */
function embeddedBlockMapSize(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    if (size < 8) return null;
    const tail = Buffer.alloc(4);
    fs.readSync(fd, tail, 0, 4, size - 4);
    const mapSize = tail.readUInt32BE(0);
    if (mapSize === 0 || mapSize > Math.min(size - 4, 64 * 1024 * 1024)) return null;
    const data = Buffer.alloc(mapSize);
    fs.readSync(fd, data, 0, mapSize, size - 4 - mapSize);
    const map = JSON.parse(zlib.inflateRawSync(data).toString('utf8'));
    return map && Array.isArray(map.files) ? mapSize : null;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** Incrusta el blockmap (el de electron-builder, `deflate`) si aún no lo tiene; devuelve su tamaño. */
async function ensureEmbeddedBlockMap(file) {
  const existing = embeddedBlockMapSize(file);
  if (existing) return existing;
  const blockmap = require(require.resolve('app-builder-lib/out/targets/blockmap/blockmap', { paths: [DESKTOP_DIR] }));
  const info = await blockmap.buildBlockMap(file, 'deflate');
  return info.blockMapSize;
}

function blockMapWanted(env = process.env) {
  return !['0', 'false', 'no'].includes(String(env.DISCORD2_APPIMAGE_BLOCKMAP || '').toLowerCase());
}

async function writeLinuxFeed(appImagePath, version, { now = () => new Date(), blockMap = blockMapWanted() } = {}) {
  const file = path.basename(appImagePath);
  if (file !== appImageName(version)) throw new Error(`la AppImage debería llamarse ${appImageName(version)}, no ${file}`);
  const blockMapSize = blockMap ? await ensureEmbeddedBlockMap(appImagePath) : undefined;
  const sha512 = await sha512File(appImagePath);
  const { size } = fs.statSync(appImagePath);
  const ymlPath = path.join(path.dirname(appImagePath), 'latest-linux.yml');
  fs.writeFileSync(ymlPath, linuxFeedYml({ version, file, sha512, size, blockMapSize, releaseDate: now().toISOString() }));
  return ymlPath;
}

module.exports = { appImageName, linuxFeedYml, writeLinuxFeed, embeddedBlockMapSize, ensureEmbeddedBlockMap };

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
