// Generador del .env del modo autoalojado: respuestas del asistente -> texto del .env.
// Lógica pura (sin red ni disco) para poder probarla: la usan servidor.mjs y los tests.
// Las reglas de validación siguen backend/src/config.ts y docker-compose.yml.
import { randomBytes, randomInt } from 'node:crypto';

export const REDES = ['directa', 'vpn', 'lan'];
export const MODOS_TLS = ['cloudflare', 'duckdns', 'http', 'interno'];
/** Certificados posibles según cómo llega internet al servidor. */
export const TLS_POR_RED = {
  directa: ['cloudflare', 'duckdns', 'http', 'interno'],
  // AirVPN no reenvía el puerto 80 ni el 443: solo retos DNS-01.
  vpn: ['cloudflare', 'duckdns'],
  lan: ['interno'],
};
export const DRIVERS_GPU = ['radeonsi', 'iHD', 'i965'];

/** Puertos que ya usan los servicios dentro de la red compartida (no se pueden publicar). */
export const PUERTOS_INTERNOS = {
  80: 'frontend',
  2019: 'administración de Caddy',
  3000: 'backend',
  6789: 'métricas de LiveKit',
  7880: 'API de LiveKit',
  8000: 'control de gluetun',
  8080: 'Neko',
  8081: 'reto HTTP de Caddy',
  9998: 'ddns',
  9999: 'salud de gluetun',
};

const SIN_USAR = 'sin-usar';
/** Secretos que el asistente genera y conserva entre ejecuciones. */
export const SECRETOS_GENERADOS = ['JWT_SECRET', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'SERVER_INVITE_CODE', 'NEKO_ADMIN_PASSWORD'];
/** Secretos que escribe la persona: si deja el campo vacío se conserva el del .env anterior. */
export const SECRETOS_PEDIDOS = {
  cloudflareToken: 'CLOUDFLARE_API_TOKEN',
  duckdnsToken: 'DUCKDNS_TOKEN',
  wgClavePrivada: 'WIREGUARD_PRIVATE_KEY',
  wgClavePrecompartida: 'WIREGUARD_PRESHARED_KEY',
  jellyfinClave: 'JELLYFIN_API_KEY',
};

const PALABRAS = [
  'casete', 'vinilo', 'neon', 'asfalto', 'cinta', 'graffiti', 'bajo', 'eco', 'radio', 'tocadiscos',
  'persiana', 'cartel', 'ritmo', 'disco', 'rebobina', 'altavoz', 'mixtape', 'pegatina', 'acido', 'directo',
];

/** Valor de .env.example o vacío: no es un valor real. */
export function esMarcador(valor) {
  const v = (valor ?? '').trim();
  return v === '' || v === SIN_USAR || v.startsWith('replace-with') || v === 'your-subdomain.duckdns.org';
}

/** Lee un .env (KEY=VALOR por línea; comillas simples o dobles opcionales). */
export function parseEnv(texto) {
  const env = {};
  for (const linea of (texto ?? '').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(linea);
    if (!m) continue;
    let valor = m[2].trim();
    if ((valor.startsWith('"') && valor.endsWith('"')) || (valor.startsWith("'") && valor.endsWith("'"))) {
      valor = valor.slice(1, -1);
    } else {
      valor = valor.replace(/\s+#.*$/, '');
    }
    env[m[1]] = valor;
  }
  return env;
}

export function generarSecretos(existente = {}) {
  const conservar = (clave, crear) => (esMarcador(existente[clave]) || clave === 'LIVEKIT_API_KEY' && existente[clave] === 'discord2_lk_key' ? crear() : existente[clave]);
  return {
    JWT_SECRET: conservar('JWT_SECRET', () => randomBytes(32).toString('hex')),
    LIVEKIT_API_KEY: conservar('LIVEKIT_API_KEY', () => `lk_${randomBytes(8).toString('hex')}`),
    LIVEKIT_API_SECRET: conservar('LIVEKIT_API_SECRET', () => randomBytes(32).toString('hex')),
    SERVER_INVITE_CODE: conservar('SERVER_INVITE_CODE', () => {
      const a = PALABRAS[randomInt(PALABRAS.length)];
      let b = PALABRAS[randomInt(PALABRAS.length)];
      while (b === a) b = PALABRAS[randomInt(PALABRAS.length)];
      return `${a}-${b}-${randomInt(1000, 10000)}`;
    }),
    // Va dentro de un JSON en docker-compose.yml: solo hex (sin comillas ni barras).
    NEKO_ADMIN_PASSWORD: conservar('NEKO_ADMIN_PASSWORD', () => randomBytes(18).toString('hex')),
  };
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const esIpv4 = (v) => IPV4.test(v);
const esPrivada = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|169\.254\.)/.test(ip);

const texto = (v) => (typeof v === 'string' ? v.trim() : v === undefined || v === null ? '' : String(v).trim());
const bool = (v, defecto) => (v === undefined || v === null || v === '' ? defecto : v === true || ['1', 'true', 'si', 'sí', 'on', 'yes'].includes(String(v).toLowerCase()));

/** Valores por defecto de las respuestas según la red. */
export function respuestasPorDefecto(red = 'directa') {
  return {
    red,
    tls: red === 'lan' ? 'interno' : 'cloudflare',
    dominio: '',
    cloudflareToken: '',
    cloudflareZona: '',
    ddns: true,
    duckdnsToken: '',
    puertoHttps: red === 'vpn' ? '' : '443',
    puertoLivekit: red === 'vpn' ? '' : '7881',
    puertoNeko: red === 'vpn' ? '' : '7882',
    wgClavePrivada: '',
    wgClavePrecompartida: '',
    wgDirecciones: '',
    vpnPaises: 'Switzerland',
    vpnServidor: '',
    neko: true,
    gpu: false,
    gpuDriver: 'radeonsi',
    jellyfinUrl: '',
    jellyfinClave: '',
    jellyfinUsuario: '',
    adminUsuario: 'admin',
    zonaHoraria: 'UTC',
    audioProxy: true,
    carpetaArchivos: './datos/archivos',
    carpetaCopias: './datos/copias',
  };
}

/** Limpia las respuestas (tipos, espacios, dominio en minúsculas, DuckDNS completo). */
export function normalizar(r = {}) {
  const red = REDES.includes(texto(r.red)) ? texto(r.red) : 'directa';
  const base = respuestasPorDefecto(red);
  const n = { ...base };
  for (const clave of Object.keys(base)) {
    if (typeof base[clave] === 'boolean') n[clave] = bool(r[clave], base[clave]);
    else if (r[clave] !== undefined) n[clave] = texto(r[clave]);
  }
  n.red = red;
  n.dominio = n.dominio.toLowerCase().replace(/^https?:\/\//, '').replace(/[/.]+$/, '');
  if (n.tls === 'duckdns' && n.dominio && !n.dominio.includes('.')) n.dominio = `${n.dominio}.duckdns.org`;
  n.jellyfinUrl = n.jellyfinUrl.replace(/\/+$/, '');
  return n;
}

/**
 * Comprueba las respuestas. `existente` es el .env anterior (para los secretos que se dejan en blanco).
 * Devuelve una lista de { campo, texto }; vacía = todo bien.
 */
export function validar(respuestas, { existente = {}, so = 'linux' } = {}) {
  const r = normalizar(respuestas);
  const errores = [];
  const error = (campo, mensaje) => errores.push({ campo, texto: mensaje });
  const secreto = (campo) => r[campo] || (!esMarcador(existente[SECRETOS_PEDIDOS[campo]]) ? existente[SECRETOS_PEDIDOS[campo]] : '');

  if (!MODOS_TLS.includes(r.tls)) error('tls', 'Elige cómo se consigue el certificado.');
  else if (!TLS_POR_RED[r.red].includes(r.tls)) {
    error('tls', r.red === 'vpn'
      ? 'Con AirVPN solo sirve un certificado por DNS (Cloudflare o DuckDNS): la VPN no reenvía el puerto 80.'
      : 'En modo solo red local el certificado es el interno de Caddy.');
  }

  if (!r.dominio) error('dominio', r.red === 'lan' ? 'Escribe la IP del servidor en tu red local.' : 'Escribe el dominio.');
  else if (r.red === 'lan') {
    if (!esIpv4(r.dominio)) error('dominio', 'En modo red local escribe la IP del servidor (por ejemplo 192.168.1.20).');
  } else if (r.tls === 'interno') {
    if (!esIpv4(r.dominio) && !HOST.test(r.dominio)) error('dominio', 'Escribe una IP o un nombre válido.');
  } else if (!HOST.test(r.dominio)) {
    error('dominio', 'Escribe un dominio válido, como chat.midominio.com.');
  } else if (r.tls === 'duckdns' && !r.dominio.endsWith('.duckdns.org')) {
    error('dominio', 'Con DuckDNS el dominio termina en .duckdns.org.');
  }

  if (r.tls === 'cloudflare') {
    if (!secreto('cloudflareToken')) error('cloudflareToken', 'Falta el token de API de Cloudflare.');
    if (r.ddns && !/^[0-9a-f]{32}$/i.test(r.cloudflareZona)) error('cloudflareZona', 'El Zone ID son 32 caracteres hexadecimales (panel de Cloudflare › tu dominio › Overview).');
  }
  if (r.tls === 'duckdns' && !secreto('duckdnsToken')) error('duckdnsToken', 'Falta el token de DuckDNS.');

  const puertos = {};
  for (const [campo, nombre] of [['puertoHttps', 'HTTPS'], ['puertoLivekit', 'voz y vídeo'], ['puertoNeko', 'navegador compartido']]) {
    const v = Number(r[campo]);
    if (!/^\d+$/.test(r[campo]) || v < 1 || v > 65535) { error(campo, `Puerto de ${nombre}: un número entre 1 y 65535.`); continue; }
    if (PUERTOS_INTERNOS[v]) { error(campo, `El puerto ${v} lo usa ${PUERTOS_INTERNOS[v]} dentro del servidor: elige otro.`); continue; }
    if (r.red === 'vpn' && v <= 1024) { error(campo, 'AirVPN solo reenvía puertos por encima de 1024: copia los que te asignó.'); continue; }
    if (puertos[v]) { error(campo, `El puerto ${v} ya está elegido para ${puertos[v]}.`); continue; }
    puertos[v] = nombre;
  }

  if (r.red === 'vpn') {
    if (!secreto('wgClavePrivada')) error('wgClavePrivada', 'Falta la clave privada de WireGuard (generador de configuración de AirVPN).');
    if (!r.wgDirecciones) error('wgDirecciones', 'Falta la dirección de WireGuard (Address, p. ej. 10.128.0.2/32).');
    else if (!/^[0-9a-f.:/, ]+$/i.test(r.wgDirecciones)) error('wgDirecciones', 'La dirección de WireGuard no parece válida.');
  }

  if (r.gpu) {
    if (so !== 'linux') error('gpu', 'Con Docker Desktop (Windows o macOS) no hay GPU para los contenedores: desactiva la aceleración.');
    if (!DRIVERS_GPU.includes(r.gpuDriver)) error('gpuDriver', 'Elige el controlador de vídeo.');
  }

  if (r.jellyfinUrl) {
    if (!/^https?:\/\/[^/]+$/i.test(r.jellyfinUrl)) error('jellyfinUrl', 'La dirección de Jellyfin es como http://192.168.1.50:8096 (sin ruta).');
    if (!secreto('jellyfinClave')) error('jellyfinClave', 'Falta la clave de API de Jellyfin (Panel de control › Claves API).');
  }

  if (!/^[A-Za-z0-9_.-]{2,32}$/.test(r.adminUsuario)) error('adminUsuario', 'Nombre de admin: de 2 a 32 letras, números, punto, guion o guion bajo.');
  if (!/^[A-Za-z0-9_+\-/]+$/.test(r.zonaHoraria)) error('zonaHoraria', 'Zona horaria no válida (p. ej. Europe/Madrid).');
  for (const campo of ['carpetaArchivos', 'carpetaCopias']) {
    if (!r[campo]) error(campo, 'Escribe una carpeta.');
  }
  if (r.carpetaArchivos && r.carpetaArchivos === r.carpetaCopias) error('carpetaCopias', 'Las copias deben ir en otra carpeta que los archivos.');

  // Compose interpola $ y el .env no admite saltos de línea: rechazamos lo que rompería el archivo.
  for (const [campo, valor] of Object.entries(r)) {
    if (typeof valor === 'string' && /[\r\n"'\\$`]/.test(valor)) error(campo, 'No puede llevar comillas, barras invertidas, $ ni saltos de línea.');
  }
  return errores;
}

/** Origen público del sitio, igual que lo deriva backend/src/config.ts. */
export function origenPublico(r) {
  return r.puertoHttps === '443' ? `https://${r.dominio}` : `https://${r.dominio}:${r.puertoHttps}`;
}

/** Capas de Compose (COMPOSE_FILE) y perfiles (COMPOSE_PROFILES) según las respuestas. */
export function capasCompose(r, so = 'linux') {
  const d = 'infra/autoalojado/compose';
  const capas = ['docker-compose.yml', `${d}/base.yml`];
  if (r.red === 'vpn') {
    if (so !== 'linux') capas.push('docker-compose.windows.yml');
  } else {
    capas.push(`${d}/red-directa.yml`);
    if (r.red === 'lan') capas.push(`${d}/red-lan.yml`);
  }
  if (r.tls === 'http') capas.push(`${d}/puerto-80.yml`);
  const ddns = (r.tls === 'cloudflare' && r.ddns) || r.tls === 'duckdns';
  if (ddns) capas.push(`${d}/tls-${r.tls}.yml`);
  if (r.neko && r.gpu) capas.push(`${d}/gpu.yml`);
  const perfiles = [];
  if (r.neko) perfiles.push('neko');
  if (ddns) perfiles.push('ddns');
  return { capas, perfiles };
}

/** Valores del .env que decide el asistente (claves del .env -> valor). */
export function valoresEnv(respuestas, { existente = {}, so = 'linux' } = {}) {
  const r = normalizar(respuestas);
  const pedido = (campo) => r[campo] || (!esMarcador(existente[SECRETOS_PEDIDOS[campo]]) ? existente[SECRETOS_PEDIDOS[campo]] : '');
  const secretos = generarSecretos(existente);
  const { capas, perfiles } = capasCompose(r, so);
  const vpn = r.red === 'vpn';
  let jellyfinSubred = '';
  if (vpn && r.jellyfinUrl) {
    const host = new URL(r.jellyfinUrl).hostname;
    if (esIpv4(host) && esPrivada(host)) jellyfinSubred = `${host}/32`;
  }
  return {
    SITE_DOMAIN: r.dominio,
    // docker-compose.yml exige estas dos aunque no se use Cloudflare (${VAR:?}): marcador explícito.
    CLOUDFLARE_API_TOKEN: r.tls === 'cloudflare' ? pedido('cloudflareToken') : SIN_USAR,
    CLOUDFLARE_ZONE_ID: r.tls === 'cloudflare' && r.ddns ? r.cloudflareZona : SIN_USAR,
    // El backend añade DUCKDNS_DOMAIN a los orígenes permitidos: vacío si no se usa.
    DUCKDNS_DOMAIN: r.tls === 'duckdns' ? r.dominio : '',
    DUCKDNS_TOKEN: r.tls === 'duckdns' ? pedido('duckdnsToken') : '',
    // Los nombres vienen de la instalación con AirVPN; sin VPN son los puertos abiertos en el router.
    AIRVPN_PORT_HTTPS: r.puertoHttps,
    AIRVPN_PORT_LIVEKIT: r.puertoLivekit,
    AIRVPN_PORT_NEKO: r.puertoNeko,
    WIREGUARD_PRIVATE_KEY: vpn ? pedido('wgClavePrivada') : '',
    WIREGUARD_PRESHARED_KEY: vpn ? pedido('wgClavePrecompartida') : '',
    WIREGUARD_ADDRESSES: vpn ? r.wgDirecciones : '',
    SERVER_COUNTRIES: r.vpnPaises || 'Switzerland',
    SERVER_NAMES: vpn ? r.vpnServidor : '',
    TZ: r.zonaHoraria,
    SERVER_INVITE_CODE: secretos.SERVER_INVITE_CODE,
    INVITE_BASE_URL: origenPublico(r),
    ADMIN_USERNAME: r.adminUsuario,
    JWT_SECRET: secretos.JWT_SECRET,
    LIVEKIT_API_KEY: secretos.LIVEKIT_API_KEY,
    LIVEKIT_API_SECRET: secretos.LIVEKIT_API_SECRET,
    // Sin Neko: /neko/ responde 404 sin proxy (Caddy) y no se abre su puerto en el cortafuegos de gluetun.
    NEKO_ENABLED: r.neko ? 'true' : 'false',
    NEKO_FIREWALL: vpn && r.neko ? `,${r.puertoNeko}` : '',
    // Sin Neko el backend no intenta crear usuarios en él.
    NEKO_ADMIN_PASSWORD: r.neko ? secretos.NEKO_ADMIN_PASSWORD : '',
    AUDIO_PROXY_ENABLED: r.audioProxy ? 'true' : 'false',
    FILES_HOST_DIR: r.carpetaArchivos,
    BACKUP_HOST_DIR: r.carpetaCopias,
    JELLYFIN_URL: r.jellyfinUrl,
    JELLYFIN_OUTBOUND_SUBNET: jellyfinSubred,
    JELLYFIN_API_KEY: r.jellyfinUrl ? pedido('jellyfinClave') : '',
    JELLYFIN_USER: r.jellyfinUrl ? r.jellyfinUsuario : '',
    // Ya no se usa (docker-compose.yml aún la pasa): vacía para que Compose no avise.
    NEKO_PASSWORD: '',
    // Propias del modo autoalojado (no están en .env.example).
    DISCORD2_AUTOALOJADO: '1',
    COMPOSE_PROJECT_NAME: 'discord2',
    COMPOSE_PATH_SEPARATOR: ':',
    COMPOSE_FILE: capas.join(':'),
    COMPOSE_PROFILES: perfiles.join(','),
    TLS_MODE: r.tls,
    NEKO_LIBVA_DRIVER: r.neko && r.gpu ? r.gpuDriver : '',
    RELEASES_DIR: './datos/descargas',
    // El atajo local de gluetun solo tiene sentido con VPN.
    DISCORD2_LOCAL_RTC: vpn ? '1' : '0',
  };
}

const LINEA_CLAVE = /^(#\s*)?([A-Z][A-Z0-9_]*)=(.*)$/;

/**
 * Escribe el .env a partir de la plantilla (.env.example): sustituye las claves que conoce (y
 * descomenta las opcionales), conserva las demás del .env anterior y añade al final las que faltan.
 */
export function construirEnv(respuestas, { plantilla, existente = {}, so = 'linux', fecha = new Date() } = {}) {
  const gestionados = valoresEnv(respuestas, { existente, so });
  // Lo que la persona tenía en su .env y el asistente no decide (BACKUP_HOUR, MAX_FILE_BYTES...).
  const valores = { ...existente, ...gestionados };
  const escritas = new Set();
  const salida = [
    `# Generado por el asistente de instalación (./instalar.sh) el ${fecha.toISOString().slice(0, 10)}.`,
    '# Para cambiar algo, vuelve a ejecutar el asistente: conserva los secretos y las claves que no gestiona.',
    '# No compartas este archivo: tiene contraseñas y tokens.',
    '',
  ];
  for (const linea of (plantilla ?? '').split(/\r?\n/)) {
    const m = LINEA_CLAVE.exec(linea);
    if (m && Object.hasOwn(valores, m[2]) && !escritas.has(m[2])) {
      salida.push(`${m[2]}=${valores[m[2]]}`);
      escritas.add(m[2]);
    } else {
      salida.push(linea);
    }
  }
  const resto = Object.keys(valores).filter((k) => !escritas.has(k));
  if (resto.length) {
    salida.push('', '# --- Modo autoalojado (asistente) ---');
    for (const k of resto) salida.push(`${k}=${valores[k]}`);
  }
  return `${salida.join('\n').replace(/\n+$/, '')}\n`;
}

/** Respuestas a partir de un .env existente, para rellenar el formulario (sin secretos). */
export function respuestasDesdeEnv(env = {}) {
  if (env.DISCORD2_AUTOALOJADO !== '1') return null;
  const capas = env.COMPOSE_FILE ?? '';
  const red = capas.includes('red-lan.yml') ? 'lan' : capas.includes('red-directa.yml') ? 'directa' : 'vpn';
  const perfiles = (env.COMPOSE_PROFILES ?? '').split(',');
  const r = {
    ...respuestasPorDefecto(red),
    tls: env.TLS_MODE || 'cloudflare',
    dominio: env.SITE_DOMAIN ?? '',
    cloudflareZona: esMarcador(env.CLOUDFLARE_ZONE_ID) ? '' : env.CLOUDFLARE_ZONE_ID,
    ddns: perfiles.includes('ddns'),
    puertoHttps: env.AIRVPN_PORT_HTTPS ?? '',
    puertoLivekit: env.AIRVPN_PORT_LIVEKIT ?? '',
    puertoNeko: env.AIRVPN_PORT_NEKO ?? '',
    wgDirecciones: env.WIREGUARD_ADDRESSES ?? '',
    vpnPaises: env.SERVER_COUNTRIES || 'Switzerland',
    vpnServidor: env.SERVER_NAMES ?? '',
    neko: perfiles.includes('neko'),
    gpu: Boolean(env.NEKO_LIBVA_DRIVER),
    gpuDriver: env.NEKO_LIBVA_DRIVER || 'radeonsi',
    jellyfinUrl: env.JELLYFIN_URL ?? '',
    jellyfinUsuario: env.JELLYFIN_USER ?? '',
    adminUsuario: env.ADMIN_USERNAME || 'admin',
    zonaHoraria: env.TZ || 'UTC',
    audioProxy: env.AUDIO_PROXY_ENABLED !== 'false',
    carpetaArchivos: env.FILES_HOST_DIR || './datos/archivos',
    carpetaCopias: env.BACKUP_HOST_DIR || './datos/copias',
  };
  return r;
}

/** Qué secretos pedidos ya están guardados (para mostrar «guardado» sin enviarlos al navegador). */
export function secretosGuardados(env = {}) {
  return Object.entries(SECRETOS_PEDIDOS).filter(([, clave]) => !esMarcador(env[clave])).map(([campo]) => campo);
}
