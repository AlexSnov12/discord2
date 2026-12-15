// Comprobaciones con red del asistente: DNS del dominio, IP pública, token de Cloudflare y Jellyfin.
// Cada resultado es { nivel: 'ok' | 'aviso' | 'error', texto }. Un «aviso» no impide guardar.
import { promises as dns } from 'node:dns';
import { normalizar, validar, esMarcador, SECRETOS_PEDIDOS } from './generar.mjs';

const ESPERA_MS = 6000;

async function pedir(url, opciones = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ESPERA_MS);
  try {
    return await fetch(url, { ...opciones, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function ipPublica() {
  for (const url of ['https://api.ipify.org', 'https://icanhazip.com']) {
    try {
      const res = await pedir(url);
      const ip = (await res.text()).trim();
      if (/^\d+(\.\d+){3}$/.test(ip)) return ip;
    } catch {
      /* siguiente */
    }
  }
  return null;
}

export async function comprobar(respuestas, { existente = {}, so = 'linux' } = {}) {
  const r = normalizar(respuestas);
  const res = [];
  const ok = (texto) => res.push({ nivel: 'ok', texto });
  const aviso = (texto) => res.push({ nivel: 'aviso', texto });
  const mal = (texto, campo) => res.push({ nivel: 'error', texto, campo });

  const errores = validar(r, { existente, so });
  for (const e of errores) mal(e.texto, e.campo);
  if (errores.length) return res;
  ok('Los datos del formulario son válidos.');

  const secreto = (campo) => r[campo] || (!esMarcador(existente[SECRETOS_PEDIDOS[campo]]) ? existente[SECRETOS_PEDIDOS[campo]] : '');

  // DNS del dominio frente a la IP pública de este equipo.
  if (r.red !== 'lan' && !/^\d+(\.\d+){3}$/.test(r.dominio)) {
    const [direcciones, ip] = await Promise.all([dns.resolve4(r.dominio).catch(() => []), ipPublica()]);
    const seActualiza = (r.tls === 'cloudflare' && r.ddns) || r.tls === 'duckdns';
    if (r.red === 'vpn') {
      if (direcciones.length) ok(`${r.dominio} apunta a ${direcciones.join(', ')}. Con la VPN debe ser la IP de salida de AirVPN${seActualiza ? ' (el contenedor ddns la actualiza solo)' : ''}.`);
      else aviso(`${r.dominio} aún no tiene registro A.${seActualiza ? ' El contenedor ddns lo creará al arrancar.' : ''}`);
    } else if (!direcciones.length) {
      if (seActualiza) aviso(`${r.dominio} aún no tiene registro A: el contenedor ddns lo creará al arrancar.`);
      else mal(`${r.dominio} no tiene registro A. Créalo apuntando a ${ip ?? 'tu IP pública'} antes de arrancar.`);
    } else if (ip && !direcciones.includes(ip)) {
      if (seActualiza) aviso(`${r.dominio} apunta a ${direcciones.join(', ')} y tu IP pública es ${ip}: el contenedor ddns lo corregirá al arrancar.`);
      else aviso(`${r.dominio} apunta a ${direcciones.join(', ')}, pero tu IP pública es ${ip}. Si el servidor está detrás de este router, corrige el registro A.`);
    } else {
      ok(`${r.dominio} apunta a ${direcciones.join(', ')}${ip ? ' (tu IP pública)' : ''}.`);
    }
  }

  // Token de Cloudflare: válido, activo y con acceso a la zona.
  if (r.tls === 'cloudflare') {
    const token = secreto('cloudflareToken');
    const cabeceras = { Authorization: `Bearer ${token}` };
    try {
      const v = await (await pedir('https://api.cloudflare.com/client/v4/user/tokens/verify', { headers: cabeceras })).json();
      if (v.success && v.result?.status === 'active') ok('El token de Cloudflare es válido y está activo.');
      else mal('Cloudflare rechaza el token. Crea uno con permiso Zone › DNS › Edit para tu dominio.', 'cloudflareToken');
      if (v.success && r.ddns) {
        const z = await (await pedir(`https://api.cloudflare.com/client/v4/zones/${r.cloudflareZona}`, { headers: cabeceras })).json();
        const zona = z.result?.name;
        if (!z.success || !zona) mal('El token no puede leer esa zona: revisa el Zone ID y los permisos del token.', 'cloudflareZona');
        else if (r.dominio !== zona && !r.dominio.endsWith(`.${zona}`)) mal(`El Zone ID es de ${zona}, pero el dominio es ${r.dominio}.`, 'cloudflareZona');
        else ok(`La zona ${zona} es accesible con el token.`);
      }
    } catch {
      aviso('No se pudo contactar con Cloudflare para comprobar el token.');
    }
  }

  if (r.tls === 'http') aviso('Abre el puerto 80 (TCP) en el router hacia este equipo: Let\'s Encrypt comprueba el dominio por ahí.');
  if (r.tls === 'interno') aviso('Con el certificado interno los navegadores mostrarán un aviso de seguridad la primera vez.');

  if (r.jellyfinUrl) {
    try {
      const res2 = await pedir(`${r.jellyfinUrl}/System/Info/Public`);
      const info = await res2.json();
      ok(`Jellyfin responde${info.ServerName ? ` (${info.ServerName}, versión ${info.Version})` : ''}.`);
    } catch {
      aviso(`No se pudo contactar con Jellyfin en ${r.jellyfinUrl} desde el asistente. Si está en otra máquina, revisa la dirección y su cortafuegos.`);
    }
  }

  if (r.red !== 'lan') {
    const lista = [`${r.puertoHttps}/TCP`, `${r.puertoLivekit}/UDP y TCP`];
    if (r.neko) lista.push(`${r.puertoNeko}/UDP y TCP`);
    aviso(r.red === 'vpn'
      ? `Los puertos ${lista.join(', ')} deben estar reenviados en tu cuenta de AirVPN.`
      : `Abre en el router hacia este equipo los puertos ${lista.join(', ')}.`);
  }
  return res;
}
