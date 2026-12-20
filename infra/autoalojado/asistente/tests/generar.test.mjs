// Tests del generador del .env: node --test infra/autoalojado/asistente/tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { construirEnv, parseEnv, validar, capasCompose, normalizar, respuestasDesdeEnv, secretosGuardados } from '../generar.mjs';

const RAIZ = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const plantilla = readFileSync(join(RAIZ, '.env.example'), 'utf8');
const ZONA = '0123456789abcdef0123456789abcdef';

const directaCf = { red: 'directa', tls: 'cloudflare', dominio: 'Chat.Ejemplo.com.', cloudflareToken: 'tok-cf', cloudflareZona: ZONA, ddns: true };
const generar = (r, opciones = {}) => parseEnv(construirEnv(r, { plantilla, ...opciones }));

test('directa + Cloudflare: secretos generados, sin marcadores y orígenes propios', () => {
  const env = generar(directaCf);
  assert.equal(env.SITE_DOMAIN, 'chat.ejemplo.com');
  assert.equal(env.INVITE_BASE_URL, 'https://chat.ejemplo.com');
  assert.equal(env.DUCKDNS_DOMAIN, '');
  assert.match(env.JWT_SECRET, /^[0-9a-f]{64}$/);
  assert.match(env.LIVEKIT_API_SECRET, /^[0-9a-f]{64}$/);
  assert.match(env.NEKO_ADMIN_PASSWORD, /^[0-9a-f]{36}$/);
  assert.match(env.SERVER_INVITE_CODE, /^[a-z]+-[a-z]+-\d{4}$/);
  assert.equal(env.COMPOSE_PROFILES, 'neko,ddns');
  assert.equal(env.COMPOSE_FILE, 'docker-compose.yml:infra/autoalojado/compose/base.yml:infra/autoalojado/compose/red-directa.yml:infra/autoalojado/compose/tls-cloudflare.yml');
  for (const [k, v] of Object.entries(env)) assert.ok(!v.startsWith('replace-with'), `${k} sigue con el marcador`);
  assert.equal(env.FILES_HOST_DIR, './datos/archivos');
});

test('los secretos se conservan al volver a ejecutar y los pedidos en blanco también', () => {
  const primero = generar(directaCf);
  const segundo = generar({ ...directaCf, cloudflareToken: '' }, { existente: primero });
  for (const k of ['JWT_SECRET', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'SERVER_INVITE_CODE', 'NEKO_ADMIN_PASSWORD', 'CLOUDFLARE_API_TOKEN']) {
    assert.equal(segundo[k], primero[k], k);
  }
  assert.deepEqual(validar({ ...directaCf, cloudflareToken: '' }, { existente: primero }), []);
  assert.deepEqual(secretosGuardados(primero), ['cloudflareToken']);
});

test('conserva ajustes del .env anterior que el asistente no gestiona y descomenta los opcionales', () => {
  const env = generar(directaCf, { existente: { BACKUP_HOUR: '6', OTRA_COSA: 'x' } });
  assert.equal(env.BACKUP_HOUR, '6');
  assert.equal(env.OTRA_COSA, 'x');
});

test('VPN: exige claves y puertos > 1024, sin HTTP-01, y añade la capa de Windows', () => {
  const vpn = { red: 'vpn', tls: 'duckdns', dominio: 'miserver', duckdnsToken: 't', puertoHttps: '20001', puertoLivekit: '20002', puertoNeko: '20003', wgClavePrivada: 'k', wgDirecciones: '10.128.0.2/32' };
  assert.deepEqual(validar(vpn), []);
  assert.equal(normalizar(vpn).dominio, 'miserver.duckdns.org');
  assert.ok(validar({ ...vpn, tls: 'http' }).some((e) => e.campo === 'tls'));
  assert.ok(validar({ ...vpn, puertoHttps: '443' }).some((e) => e.campo === 'puertoHttps'));
  assert.ok(validar({ ...vpn, wgClavePrivada: '' }).some((e) => e.campo === 'wgClavePrivada'));
  const env = generar(vpn, { so: 'windows' });
  assert.equal(env.COMPOSE_FILE.split(':')[2], 'docker-compose.windows.yml');
  assert.equal(env.DUCKDNS_DOMAIN, 'miserver.duckdns.org');
  assert.equal(env.CLOUDFLARE_API_TOKEN, 'sin-usar');
  assert.equal(env.INVITE_BASE_URL, 'https://miserver.duckdns.org:20001');
  assert.equal(env.DISCORD2_LOCAL_RTC, '1');
});

test('VPN + Jellyfin en la LAN abre su IP en el cortafuegos de gluetun', () => {
  const vpn = { red: 'vpn', tls: 'cloudflare', dominio: 'a.b.com', cloudflareToken: 't', ddns: false, puertoHttps: '20001', puertoLivekit: '20002', puertoNeko: '20003', wgClavePrivada: 'k', wgDirecciones: '10.0.0.2/32', jellyfinUrl: 'http://192.168.1.50:8096/', jellyfinClave: 'j' };
  const env = generar(vpn);
  assert.equal(env.JELLYFIN_URL, 'http://192.168.1.50:8096');
  assert.equal(env.JELLYFIN_OUTBOUND_SUBNET, '192.168.1.50/32');
  assert.equal(env.CLOUDFLARE_ZONE_ID, 'sin-usar');
  assert.ok(!env.COMPOSE_FILE.includes('tls-cloudflare'));
  assert.equal(env.COMPOSE_PROFILES, 'neko');
  assert.equal(env.NEKO_ENABLED, 'true');
  assert.equal(env.NEKO_FIREWALL, ',20003');
});

test('LAN: solo IP y certificado interno; HTTP-01 publica el 80', () => {
  assert.ok(validar({ red: 'lan', dominio: 'casa.local' }).some((e) => e.campo === 'dominio'));
  const env = generar({ red: 'lan', dominio: '192.168.1.20', neko: false });
  assert.equal(env.TLS_MODE, 'interno');
  assert.ok(env.COMPOSE_FILE.endsWith('red-lan.yml'));
  assert.equal(env.NEKO_ADMIN_PASSWORD, '');
  assert.equal(env.COMPOSE_PROFILES, '');
  assert.equal(env.NEKO_ENABLED, 'false');
  assert.equal(env.NEKO_FIREWALL, '');
  assert.ok(capasCompose(normalizar({ red: 'directa', tls: 'http', dominio: 'x.com' })).capas.includes('infra/autoalojado/compose/puerto-80.yml'));
});

test('rechaza puertos internos, repetidos y valores que romperían el .env', () => {
  const e = validar({ ...directaCf, puertoHttps: '3000', puertoLivekit: '7882', puertoNeko: '7882', adminUsuario: 'a$b' });
  const campos = e.map((x) => x.campo);
  assert.ok(campos.includes('puertoHttps'));
  assert.ok(campos.includes('puertoNeko'));
  assert.ok(campos.includes('adminUsuario'));
  assert.ok(validar({ ...directaCf, gpu: true }, { so: 'windows' }).some((x) => x.campo === 'gpu'));
});

test('respuestasDesdeEnv recupera el formulario sin secretos', () => {
  const env = generar({ ...directaCf, gpu: true, gpuDriver: 'iHD' });
  const r = respuestasDesdeEnv(env);
  assert.equal(r.red, 'directa');
  assert.equal(r.tls, 'cloudflare');
  assert.equal(r.dominio, 'chat.ejemplo.com');
  assert.equal(r.gpuDriver, 'iHD');
  assert.equal(r.cloudflareToken, '');
  assert.equal(respuestasDesdeEnv({ JWT_SECRET: 'x' }), null);
});
