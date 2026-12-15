#!/usr/bin/env node
// Asistente de instalación de Discord 2 (modo autoalojado). Sin dependencias: solo Node 22.
//
// Modo web (lo lanza ./instalar.sh o instalar.ps1 dentro de un contenedor node:22-alpine):
//   node servidor.mjs [--puerto 8099]        sirve el formulario; ASISTENTE_TOKEN protege la API.
//   Sale con código 0 al guardar el .env y con 3 si la persona cancela.
// Modo sin ventana:
//   node servidor.mjs --respuestas respuestas.json [--salida ruta/.env] [--so linux|windows]
//   Sale con 1 si hay errores de validación (los muestra).
// En los dos modos lee la plantilla de .env.example y conserva los secretos del .env anterior.
import { createServer } from 'node:http';
import { readFile, writeFile, copyFile, chmod, stat } from 'node:fs/promises';
import { dirname, join, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import {
  construirEnv, parseEnv, validar, normalizar, respuestasDesdeEnv, respuestasPorDefecto, secretosGuardados,
  origenPublico, TLS_POR_RED, DRIVERS_GPU,
} from './generar.mjs';
import { comprobar } from './comprobar.mjs';

const AQUI = dirname(fileURLToPath(import.meta.url));
const RAIZ = resolve(AQUI, '../../..');

function argumentos(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const clave = argv[i].slice(2);
      const sig = argv[i + 1];
      if (sig === undefined || sig.startsWith('--')) a[clave] = true;
      else { a[clave] = sig; i++; }
    }
  }
  return a;
}

const args = argumentos(process.argv.slice(2));
const SO = ['linux', 'windows', 'mac'].includes(args.so ?? process.env.ASISTENTE_SO) ? (args.so ?? process.env.ASISTENTE_SO) : 'linux';
const RUTA_ENV = resolve(args.salida ?? join(RAIZ, '.env'));

async function leer(ruta) {
  try { return await readFile(ruta, 'utf8'); } catch { return null; }
}

async function existente() {
  return parseEnv((await leer(RUTA_ENV)) ?? '');
}

/** Escribe el .env (copia el anterior a .env.antes-<fecha>) con permisos 600. */
async function guardar(respuestas) {
  const plantilla = await leer(join(RAIZ, '.env.example'));
  if (!plantilla) throw new Error('No se encuentra .env.example en la raíz del repositorio.');
  const previo = await leer(RUTA_ENV);
  const env = parseEnv(previo ?? '');
  const texto = construirEnv(respuestas, { plantilla, existente: env, so: SO });
  if (previo !== null) {
    const sello = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    await copyFile(RUTA_ENV, `${RUTA_ENV}.antes-${sello}`);
    await chmod(`${RUTA_ENV}.antes-${sello}`, 0o600).catch(() => {});
  }
  await writeFile(RUTA_ENV, texto, { mode: 0o600 });
  await chmod(RUTA_ENV, 0o600).catch(() => {});
  const final = parseEnv(texto);
  return { url: origenPublico(normalizar(respuestas)), invitacion: final.SERVER_INVITE_CODE, admin: final.ADMIN_USERNAME };
}

// ---------------------------------------------------------------- modo sin ventana
if (args.respuestas) {
  const respuestas = JSON.parse(await readFile(resolve(args.respuestas), 'utf8'));
  const errores = validar(respuestas, { existente: await existente(), so: SO });
  if (errores.length) {
    console.error('El .env no se ha escrito. Corrige estas respuestas:');
    for (const e of errores) console.error(`  - ${e.campo}: ${e.texto}`);
    process.exit(1);
  }
  if (args.comprobar) {
    for (const c of await comprobar(respuestas, { existente: await existente(), so: SO })) console.log(`  [${c.nivel}] ${c.texto}`);
  }
  const r = await guardar(respuestas);
  console.log(`Escrito ${RUTA_ENV}`);
  console.log(`Dirección: ${r.url}  ·  Código de invitación: ${r.invitacion}  ·  Admin: ${r.admin}`);
  process.exit(0);
}

// ---------------------------------------------------------------- modo web
const TOKEN = process.env.ASISTENTE_TOKEN ?? '';
if (TOKEN.length < 16) {
  console.error('Falta ASISTENTE_TOKEN (al menos 16 caracteres). Lanza el asistente con ./instalar.sh o instalar.ps1.');
  process.exit(2);
}
const PUERTO = Number(args.puerto ?? 8099);
const TIPOS = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
// Archivos que se sirven (lista cerrada: nada más del repositorio sale por aquí).
const ESTATICOS = {
  '/': join(AQUI, 'web/index.html'),
  '/app.js': join(AQUI, 'web/app.js'),
  '/asistente.css': join(AQUI, 'web/asistente.css'),
  '/tokens.css': join(RAIZ, 'frontend/src/styles/tokens.css'),
  '/icono.svg': join(RAIZ, 'desktop/icons/icon.svg'),
};

function tokenValido(valor) {
  const a = Buffer.from(String(valor ?? ''));
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function cuerpo(req) {
  let datos = '';
  for await (const trozo of req) {
    datos += trozo;
    if (datos.length > 64 * 1024) throw new Error('Petición demasiado grande');
  }
  return datos ? JSON.parse(datos) : {};
}

function json(res, estado, datos) {
  res.writeHead(estado, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(datos));
}

let terminando = false;
function salir(codigo) {
  if (terminando) return;
  terminando = true;
  setTimeout(() => process.exit(codigo), 400);
}

const servidor = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://asistente');
  const cabecerasSeguras = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
  };
  for (const [k, v] of Object.entries(cabecerasSeguras)) res.setHeader(k, v);
  try {
    if (req.method === 'GET' && ESTATICOS[url.pathname]) {
      const ruta = ESTATICOS[url.pathname];
      await stat(ruta);
      res.writeHead(200, { 'content-type': TIPOS[extname(ruta)] ?? 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(await readFile(ruta));
      return;
    }
    if (!url.pathname.startsWith('/api/')) { res.writeHead(404); res.end('No encontrado'); return; }
    if (!tokenValido(req.headers['x-asistente'])) { json(res, 403, { error: 'Abre el enlace completo que muestra la terminal.' }); return; }

    if (req.method === 'GET' && url.pathname === '/api/estado') {
      const env = await existente();
      const previas = respuestasDesdeEnv(env);
      json(res, 200, {
        so: SO,
        respuestas: previas ?? respuestasPorDefecto('directa'),
        porDefecto: { directa: respuestasPorDefecto('directa'), vpn: respuestasPorDefecto('vpn'), lan: respuestasPorDefecto('lan') },
        guardados: secretosGuardados(env),
        envExistente: Object.keys(env).length > 0,
        envDelAsistente: previas !== null,
        tlsPorRed: TLS_POR_RED,
        drivers: DRIVERS_GPU,
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/comprobar') {
      const respuestas = await cuerpo(req);
      json(res, 200, { resultados: await comprobar(respuestas, { existente: await existente(), so: SO }) });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/guardar') {
      const respuestas = await cuerpo(req);
      const errores = validar(respuestas, { existente: await existente(), so: SO });
      if (errores.length) { json(res, 422, { errores }); return; }
      const r = await guardar(respuestas);
      json(res, 200, r);
      console.log(`Guardado ${RUTA_ENV}. Dirección: ${r.url}`);
      salir(0);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/cancelar') {
      json(res, 200, { ok: true });
      console.log('Instalación cancelada desde el navegador.');
      salir(3);
      return;
    }
    json(res, 404, { error: 'No encontrado' });
  } catch (e) {
    json(res, 500, { error: e instanceof Error ? e.message : String(e) });
  }
});

servidor.listen(PUERTO, '0.0.0.0', () => {
  console.log(`Asistente escuchando en el puerto ${PUERTO} (dentro del contenedor).`);
});
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(3));
