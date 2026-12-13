// Ayudante de scripts/sincronizar-estado.sh. Se ejecuta DENTRO de un contenedor con la imagen del
// backend (que trae better-sqlite3), leyendo este archivo por stdin:
//   docker exec -i -w /app discord2-backend node - backup /data/discord2.db /tmp/copia.db < sincro-sqlite.js
//
// Órdenes:
//   backup <origen> <destino>  Copia consistente en caliente con la API de backup de SQLite (válida
//                              aunque el backend esté escribiendo, con WAL). Comprueba la integridad
//                              de la copia y la deja en modo DELETE (un solo archivo, sin -wal/-shm).
//   hash <db>                  Hash del CONTENIDO (esquema + filas), no de los bytes del archivo: dos
//                              copias con los mismos datos dan el mismo hash aunque cambie su
//                              distribución de páginas. Si la base no existe imprime hash=ninguna.
//   verificar <db>             Abre la base en solo lectura, exige integrity_check = ok e imprime su
//                              hash de contenido (para validar una copia antes de restaurarla).
// Salida: líneas clave=valor por stdout. Junto a hash= va siempre hash_util=: el mismo cálculo sin
// las filas de las tablas de RUIDO (VOLATILES: sesiones de entrada, marcas de leído y subidas a
// medias), que el backend toca sin que nadie escriba nada. Dos bases con el mismo hash_util solo se
// diferencian en ruido; sincronizar-estado.sh lo usa para no tomar eso por un conflicto.
'use strict';
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const VOLATILES = new Set(['auth_sessions', 'channel_reads', 'chat_uploads']);

/** Devuelve { hash, util }: hash de todo el contenido y hash sin las filas de VOLATILES. */
function contentHashes(db) {
  const full = crypto.createHash('sha256');
  const util = crypto.createHash('sha256');
  const both = (s) => {
    full.update(s);
    util.update(s);
  };
  const objects = db
    .prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_autoindex%' ORDER BY type, name")
    .all();
  for (const o of objects) both(`${o.type}\0${o.name}\0${o.sql || ''}\n`);
  const replacer = (_k, v) => (typeof v === 'bigint' ? v.toString() + 'n' : v);
  for (const o of objects) {
    if (o.type !== 'table') continue;
    const volatile = VOLATILES.has(o.name);
    const h = { update: (s) => (volatile ? full.update(s) : both(s)) };
    const q = `"${o.name.replace(/"/g, '""')}"`;
    let stmt;
    try {
      stmt = db.prepare(`SELECT * FROM ${q} ORDER BY rowid`);
    } catch {
      // Tablas WITHOUT ROWID: ordenar por todas las columnas.
      const n = db.prepare(`SELECT * FROM ${q} LIMIT 0`).columns().length;
      stmt = db.prepare(`SELECT * FROM ${q} ORDER BY ${Array.from({ length: n }, (_, i) => i + 1).join(',')}`);
    }
    h.update(`T\0${o.name}\n`);
    for (const row of stmt.raw().iterate()) {
      const norm = row.map((v) => (Buffer.isBuffer(v) ? { b: v.toString('hex') } : v));
      const line = `${JSON.stringify(norm, replacer)}\n`;
      // El contador AUTOINCREMENT de una tabla de ruido también es ruido.
      if (o.name === 'sqlite_sequence' && VOLATILES.has(row[0])) full.update(line);
      else h.update(line);
    }
  }
  return { hash: full.digest('hex'), util: util.digest('hex') };
}

function printHashes(db) {
  const { hash, util } = contentHashes(db);
  console.log(`hash=${hash}`);
  console.log(`hash_util=${util}`);
}

async function main() {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === 'hash') {
    if (!a || !fs.existsSync(a)) {
      console.log('hash=ninguna');
      return;
    }
    const db = new Database(a, { fileMustExist: true });
    try {
      printHashes(db);
    } finally {
      db.close();
    }
    return;
  }
  if (cmd === 'verificar') {
    if (!a || !fs.existsSync(a)) throw new Error(`no existe la base ${a}`);
    const db = new Database(a, { readonly: true, fileMustExist: true });
    try {
      const integrity = db.pragma('integrity_check', { simple: true });
      if (integrity !== 'ok') throw new Error(`integrity_check: ${integrity}`);
      printHashes(db);
      console.log('integridad=ok');
    } finally {
      db.close();
    }
    return;
  }
  if (cmd === 'backup') {
    if (!a || !b) throw new Error('uso: backup <origen> <destino>');
    if (!fs.existsSync(a)) {
      console.log('hash=ninguna');
      return;
    }
    fs.rmSync(b, { force: true });
    const src = new Database(a, { fileMustExist: true });
    try {
      await src.backup(b);
    } finally {
      src.close();
    }
    const dst = new Database(b, { fileMustExist: true });
    try {
      dst.pragma('journal_mode = DELETE');
      const integrity = dst.pragma('integrity_check', { simple: true });
      if (integrity !== 'ok') throw new Error(`integrity_check de la copia: ${integrity}`);
      printHashes(dst);
      console.log('integridad=ok');
    } finally {
      dst.close();
    }
    return;
  }
  throw new Error(`orden desconocida: ${cmd}`);
}

main().catch((err) => {
  console.error(`sincro-sqlite: ${err && err.message ? err.message : err}`);
  process.exit(1);
});
