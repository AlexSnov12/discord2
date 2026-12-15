// Formulario del asistente. Los secretos solo viajan hacia el servidor local (nunca vuelven).
const $ = (s) => document.querySelector(s);
const form = $('#form');

// El token llega en ?t=…: se guarda en la pestaña y se quita de la barra de direcciones.
const params = new URLSearchParams(location.search);
if (params.get('t')) {
  sessionStorage.setItem('asistente-token', params.get('t'));
  history.replaceState(null, '', location.pathname);
}
const TOKEN = sessionStorage.getItem('asistente-token') ?? '';

async function api(ruta, datos) {
  const res = await fetch(ruta, {
    method: datos === undefined ? 'GET' : 'POST',
    headers: { 'x-asistente': TOKEN, ...(datos === undefined ? {} : { 'content-type': 'application/json' }) },
    body: datos === undefined ? undefined : JSON.stringify(datos),
  });
  const cuerpo = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 422) throw new Error(cuerpo.error ?? `Error ${res.status}`);
  return { estado: res.status, ...cuerpo };
}

let estado = null;
const NOMBRES_SO = { linux: 'Linux', windows: 'Windows', mac: 'macOS' };

function valor(nombre) {
  const el = form.elements.namedItem(nombre);
  if (!el) return undefined;
  if (el instanceof RadioNodeList) return el.value;
  return el.type === 'checkbox' ? el.checked : el.value;
}

function poner(nombre, v) {
  const el = form.elements.namedItem(nombre);
  if (!el) return;
  if (el instanceof RadioNodeList) el.value = v;
  else if (el.type === 'checkbox') el.checked = Boolean(v);
  else el.value = v ?? '';
}

function respuestas() {
  const r = {};
  for (const el of form.elements) {
    if (!el.name || r[el.name] !== undefined) continue;
    r[el.name] = valor(el.name);
  }
  if (!r.jellyfin) { r.jellyfinUrl = ''; r.jellyfinClave = ''; r.jellyfinUsuario = ''; }
  delete r.jellyfin;
  return r;
}

/** Muestra u oculta lo que depende de la red, el certificado y los interruptores. */
function actualizarVisibles() {
  const red = valor('red');
  const permitidos = estado.tlsPorRed[red];
  for (const op of document.querySelectorAll('[data-tls-opcion]')) {
    const input = op.querySelector('input');
    input.disabled = !permitidos.includes(input.value);
  }
  if (!permitidos.includes(valor('tls'))) poner('tls', permitidos[0]);
  const tls = valor('tls');

  for (const el of document.querySelectorAll('[data-red]')) el.hidden = el.dataset.red !== red;
  for (const el of document.querySelectorAll('[data-tls]')) el.hidden = el.dataset.tls !== tls;
  for (const el of document.querySelectorAll('[data-si]')) {
    const visible = el.dataset.si.split(' ').every((n) => valor(n));
    if (!visible) el.hidden = true;
    else if (!el.dataset.tls || el.dataset.tls === tls) el.hidden = false;
  }
  for (const el of document.querySelectorAll('[data-so]')) if (el.dataset.so !== estado.so) el.hidden = true;
  for (const el of document.querySelectorAll('[data-red-num]')) el.textContent = red === 'vpn' ? '5' : '4';

  const etq = $('#dominio-etq');
  const ayuda = $('#dominio-ayuda');
  const dominio = $('#dominio');
  if (tls === 'interno') {
    etq.textContent = red === 'lan' ? 'IP del servidor en tu red' : 'IP o nombre del servidor';
    dominio.placeholder = '192.168.1.20';
    ayuda.textContent = red === 'lan' ? 'La IP local de este equipo (ip addr / ipconfig).' : 'La IP pública o un nombre que ya apunte aquí.';
  } else if (tls === 'duckdns') {
    etq.textContent = 'Subdominio de DuckDNS';
    dominio.placeholder = 'miservidor.duckdns.org';
    ayuda.textContent = 'Créalo antes en duckdns.org.';
  } else {
    etq.textContent = 'Dominio';
    dominio.placeholder = 'chat.midominio.com';
    ayuda.textContent = 'El nombre con el que entraréis al servidor.';
  }
  $('#nota-puertos').textContent = red === 'vpn'
    ? 'Los puertos que AirVPN te reenvía (Client Area › Forwarded ports). Deben ser distintos.'
    : red === 'lan'
      ? 'Puertos de este equipo; no hace falta abrirlos en el router.'
      : 'Los puertos que abrirás en el router hacia este equipo (en un VPS, en su cortafuegos).';
}

function limpiarErrores() {
  for (const el of document.querySelectorAll('.error-campo')) el.remove();
  for (const el of document.querySelectorAll('.con-error')) el.classList.remove('con-error');
}

function marcarErrores(lista) {
  limpiarErrores();
  let primero = null;
  for (const e of lista) {
    const input = e.campo && form.elements.namedItem(e.campo);
    const campo = input && !(input instanceof RadioNodeList) ? input.closest('.campo') : null;
    if (!campo || campo.hidden) continue;
    campo.classList.add('con-error');
    const p = document.createElement('p');
    p.className = 'error-campo';
    p.textContent = e.texto;
    campo.append(p);
    primero ??= input;
  }
  primero?.focus();
}

function mostrarResultados(lista) {
  const ul = $('#resultados');
  ul.replaceChildren();
  const ETQ = { ok: 'OK', aviso: 'AVISO', error: 'ERROR' };
  for (const r of lista) {
    const li = document.createElement('li');
    li.className = `nivel-${r.nivel}`;
    const icono = document.createElement('span');
    icono.className = 'icono';
    icono.textContent = ETQ[r.nivel];
    const texto = document.createElement('span');
    texto.textContent = r.texto;
    li.append(icono, texto);
    ul.append(li);
  }
  $('#tarjeta-resultados').hidden = false;
}

function ocupado(si) {
  for (const b of document.querySelectorAll('.barra button')) b.disabled = si;
}

async function comprobar() {
  ocupado(true);
  mostrarResultados([{ nivel: 'aviso', texto: 'Comprobando…' }]);
  try {
    const { resultados } = await api('/api/comprobar', respuestas());
    mostrarResultados(resultados);
    marcarErrores(resultados.filter((r) => r.nivel === 'error'));
    $('#tarjeta-resultados').scrollIntoView({ block: 'nearest' });
    return resultados;
  } catch (e) {
    mostrarResultados([{ nivel: 'error', texto: e.message }]);
    return null;
  } finally {
    ocupado(false);
  }
}

async function guardar() {
  const resultados = await comprobar();
  if (!resultados || resultados.some((r) => r.nivel === 'error')) return;
  ocupado(true);
  try {
    const res = await api('/api/guardar', respuestas());
    if (res.estado === 422) { marcarErrores(res.errores); ocupado(false); return; }
    form.hidden = true;
    $('#aviso-env').hidden = true;
    $('#barra').hidden = true;
    $('#final-url').textContent = res.url;
    $('#final-codigo').textContent = res.invitacion;
    $('#final-admin').textContent = res.admin;
    $('#final').hidden = false;
  } catch (e) {
    mostrarResultados([{ nivel: 'error', texto: e.message }]);
    ocupado(false);
  }
}

async function cancelar() {
  if (!confirm('¿Salir sin guardar? No se cambia nada.')) return;
  await api('/api/cancelar', {}).catch(() => {});
  form.hidden = true;
  $('#barra').hidden = true;
  $('#aviso-env').textContent = 'Instalación cancelada. Puedes cerrar esta pestaña.';
  $('#aviso-env').hidden = false;
}

async function iniciar() {
  try {
    estado = await api('/api/estado');
  } catch (e) {
    $('#aviso-env').textContent = e.message;
    $('#aviso-env').hidden = false;
    form.hidden = true;
    $('#barra').hidden = true;
    return;
  }
  $('#so-pill').textContent = NOMBRES_SO[estado.so] ?? estado.so;
  const r = estado.respuestas;
  for (const [k, v] of Object.entries(r)) poner(k, v);
  poner('jellyfin', Boolean(r.jellyfinUrl));
  if (!estado.envDelAsistente) {
    const zona = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (zona) poner('zonaHoraria', zona);
  }
  if (estado.envExistente) {
    $('#aviso-env').textContent = estado.envDelAsistente
      ? 'Ya hay una configuración del asistente: se ha cargado. Los secretos guardados se conservan si dejas su campo en blanco.'
      : 'Ya existe un .env que no creó el asistente. Al guardar se hará una copia (.env.antes-…) y se conservarán sus secretos y ajustes extra.';
    $('#aviso-env').hidden = false;
  }
  for (const campo of estado.guardados) {
    const input = form.elements.namedItem(campo);
    if (!input) continue;
    input.placeholder = 'Guardado: déjalo en blanco para conservarlo';
    const marca = document.createElement('span');
    marca.className = 'guardado';
    marca.textContent = 'guardado';
    input.closest('.campo')?.querySelector('label')?.append(marca);
  }

  // Al cambiar de red, los puertos por defecto cambian si la persona no los tocó.
  let redAnterior = valor('red');
  form.addEventListener('change', (ev) => {
    if (ev.target.name === 'red') {
      const antes = estado.porDefecto[redAnterior];
      const ahora = estado.porDefecto[valor('red')];
      for (const p of ['puertoHttps', 'puertoLivekit', 'puertoNeko']) if (valor(p) === antes[p]) poner(p, ahora[p]);
      redAnterior = valor('red');
    }
    actualizarVisibles();
  });
  actualizarVisibles();
  $('#comprobar').addEventListener('click', comprobar);
  $('#guardar').addEventListener('click', guardar);
  $('#cancelar').addEventListener('click', cancelar);
  form.addEventListener('submit', (ev) => ev.preventDefault());
}

iniciar();
