// Genera las maquetas estáticas de las 3 direcciones visuales (fase 1 del rediseño).
// Uso: node docs/rediseno-propuestas/generar.mjs  → escribe index.html, fogata.html, frecuencia.html, lumen.html
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = dirname(fileURLToPath(import.meta.url));

/* ---------- contraste WCAG ---------- */
const hex = (h) => h.replace('#', '').match(/../g).map((x) => parseInt(x, 16) / 255);
const lum = (h) => {
  const [r, g, b] = hex(h).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => {
  const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
};

/* ---------- iconos (trazos propios estilo lucide) ---------- */
const P = {
  mic: '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M19 10v1a7 7 0 0 1-14 0v-1M12 18v4"/>',
  head: '<path d="M3 14v-2a9 9 0 0 1 18 0v2"/><rect x="3" y="14" width="4" height="7" rx="1.5"/><rect x="17" y="14" width="4" height="7" rx="1.5"/>',
  cam: '<path d="M16 16v1a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2m4 0h4a2 2 0 0 1 2 2v3.3l1 1L22 8v8M2 2l20 20"/>',
  screen: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4M9 10l3-3 3 3M12 7v6"/>',
  smile: '<circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01"/>',
  vol: '<path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/>',
  hang: '<path d="M10.7 13.3a16 16 0 0 0 3.4 2.6l1.3-1.3a2 2 0 0 1 2.1-.4c.8.3 1.7.5 2.6.6A2 2 0 0 1 22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1M5.2 13.3A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8M22 2 2 22"/>',
  call: '<path d="M22 16.9v3a2 2 0 0 1-2.2 2A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.8.3 1.7.5 2.6.6a2 2 0 0 1 1.7 2z"/>',
  hash: '<path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18"/>',
  music: '<path d="M21 15V6M18.5 18a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM12 12H3M16 6H3M12 18H3"/>',
  globe: '<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15 15 0 0 1 0 20 15 15 0 0 1 0-20"/>',
  sliders: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  max: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>',
  out: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  play: '<path d="M7 4l13 8-13 8z"/>',
  pause: '<path d="M7 4v16M17 4v16"/>',
  next: '<path d="M5 4l10 8-10 8zM19 5v14"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>',
  speaker: '<path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/>',
  micoff: '<path d="M2 2l20 20M15 9.3V5a3 3 0 0 0-5.7-1.3M9 9v2a3 3 0 0 0 5.1 2.1M19 10v1a7 7 0 0 1-1.3 4M5 10v1a7 7 0 0 0 11.3 5.5M12 18v4"/>',
};
const ico = (n, s = 18) =>
  `<svg class="i" width="${s}" height="${s}" viewBox="0 0 24 24" aria-hidden="true">${P[n]}</svg>`;

/* ---------- contenido de ejemplo compartido ---------- */
const people = [
  { n: 'admin', i: 'AD', st: 'speaking' },
  { n: 'Lucía', i: 'LU', st: 'speaking-soft' },
  { n: 'Marco', i: 'MA', st: 'muted' },
  { n: 'Sofía', i: 'SO', st: 'screen' },
];

/* ---------- temas ---------- */
const themes = [
  {
    id: 'fogata',
    name: 'Fogata',
    one: 'Una sala de estar alrededor del fuego',
    concept:
      'Cálida, cercana y tranquila: el servidor se siente como quedar con los amigos de siempre. Fondos carbón tostado, acento brasa y verde salvia para quien habla. Todo es redondeado y blando, con sombras profundas y cálidas. Los participantes se sientan en “asientos” circulares y la barra de controles flota como una píldora.',
    fonts: 'family=Rubik:wght@400;500;600;700',
    font: "'Rubik', system-ui, sans-serif",
    fontH: "'Rubik', system-ui, sans-serif",
    fontNum: "'Rubik', system-ui, sans-serif",
    typeNote: 'Rubik (400/500/600/700): esquinas suavizadas que encajan con los radios grandes; una sola familia, ligera de cargar (@fontsource/rubik).',
    radii: ['8px', '14px', '22px', '999px'],
    radiiNote: 'Botones e inputs con 14 px, tarjetas con 22 px, controles de llamada en píldora.',
    shadowNote: 'Sombras largas y cálidas (marrón, no negro) y un halo brasa en el foco y en quien habla.',
    iconNote: 'Lucide con trazo de 1,75 px y extremos redondeados. Los iconos activos van sobre un disco de color.',
    stroke: 1.75,
    cap: 'round',
    v: {
      bg: '#16120f', side: '#1d1814', surf: '#241e19', raise: '#2f2720', hover: '#3a3027',
      ink: '#f7efe6', ink2: '#d4c6b6', ink3: '#a89786', acc: '#ff8a4c', accSoft: 'rgba(255,138,76,.16)',
      onAcc: '#1f0d03', ok: '#9fd4b1', live: '#ffc56b', danger: '#ff6b5e', onDanger: '#2a0705',
      line: 'rgba(255,236,214,.09)',
    },
    avatars: ['#ff8a4c', '#9fd4b1', '#e8b4d0', '#ffc56b'],
    sw: [['bg', 'Carbón'], ['side', 'Tizón'], ['surf', 'Ceniza'], ['raise', 'Leña'], ['ink', 'Lino'], ['ink2', 'Arena'], ['ink3', 'Humo'], ['acc', 'Brasa'], ['ok', 'Salvia'], ['live', 'Chispa'], ['danger', 'Ascua']],
  },
  {
    id: 'frecuencia',
    name: 'Frecuencia',
    one: 'Un estudio de radio entre amigos',
    concept:
      'Precisa y técnica, con alma de mesa de mezclas: líneas finas, retícula visible, medidores de nivel reales y una luz roja de “en antena” cuando alguien comparte. El acento verde señal marca lo activo y las cifras van en monoespaciada. Ideal si os gusta ver qué pasa por dentro (bitrate, resolución, latencia).',
    fonts: 'family=Space+Grotesk:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600',
    font: "'Space Grotesk', system-ui, sans-serif",
    fontH: "'Space Grotesk', system-ui, sans-serif",
    fontNum: "'JetBrains Mono', ui-monospace, monospace",
    typeNote: 'Space Grotesk para la interfaz y JetBrains Mono solo para cifras, contadores y estados técnicos (@fontsource/space-grotesk y @fontsource/jetbrains-mono).',
    radii: ['2px', '4px', '8px', '6px'],
    radiiNote: 'Casi recto: 4 px en controles y 8 px en paneles. La forma la dan los bordes de 1 px, no el radio.',
    shadowNote: 'Sin sombras. La profundidad sale de bordes de 1 px y del brillo del acento en los elementos activos.',
    iconNote: 'Lucide con trazo de 2 px y extremos rectos, más un juego propio de medidores (VU, onda) dibujado en SVG.',
    stroke: 2,
    cap: 'square',
    v: {
      bg: '#0a0e0f', side: '#0f1517', surf: '#141c1f', raise: '#1b2629', hover: '#233236',
      ink: '#e6f2ef', ink2: '#a9bdb8', ink3: '#85998f', acc: '#43e8c3', accSoft: 'rgba(67,232,195,.12)',
      onAcc: '#032019', ok: '#43e8c3', live: '#ff5468', danger: '#ff5468', onDanger: '#1d0004',
      line: 'rgba(180,255,235,.11)',
    },
    avatars: ['#43e8c3', '#f2d45c', '#8fb8ff', '#ff8fa3'],
    sw: [['bg', 'Fondo'], ['side', 'Chasis'], ['surf', 'Panel'], ['raise', 'Módulo'], ['ink', 'Texto'], ['ink2', 'Etiqueta'], ['ink3', 'Escala'], ['acc', 'Señal'], ['live', 'En antena'], ['danger', 'Cortar']],
  },
  {
    id: 'lumen',
    name: 'Lumen',
    one: 'Un estudio luminoso, de día y de noche',
    concept:
      'Clara, limpia y amable. Por defecto es luminosa, con papel cálido, tinta grafito y un azul cobalto decidido, y tiene una versión de noche con la misma lógica. Las tarjetas flotan sobre sombras suaves en capas, las salas se ordenan como un mosaico y la barra de controles es un dock con etiquetas que se entiende a la primera.',
    fonts: 'family=Plus+Jakarta+Sans:wght@400;500;600;700;800',
    font: "'Plus Jakarta Sans', system-ui, sans-serif",
    fontH: "'Plus Jakarta Sans', system-ui, sans-serif",
    fontNum: "'Plus Jakarta Sans', system-ui, sans-serif",
    typeNote: 'Plus Jakarta Sans (400 a 800): geométrica, muy legible en tamaños pequeños y con cifras tabulares (@fontsource-variable/plus-jakarta-sans).',
    radii: ['8px', '12px', '18px', '14px'],
    radiiNote: 'Controles con 12 px, tarjetas con 18 px y el dock con 14 px. Los avatares son cuadrados redondeados, no círculos.',
    shadowNote: 'Sombras en dos capas (contacto + ambiente) y muy suaves. En el modo noche se cambian por un borde claro de 1 px.',
    iconNote: 'Lucide con trazo de 1,6 px y relleno duotono (el acento al 15 %) en los iconos activos.',
    stroke: 1.6,
    cap: 'round',
    v: {
      bg: '#f4f3ef', side: '#ebe9e3', surf: '#ffffff', raise: '#f8f7f4', hover: '#e2dfd7',
      ink: '#1b1d23', ink2: '#464b57', ink3: '#5f6470', acc: '#2d55f0', accSoft: 'rgba(45,85,240,.10)',
      onAcc: '#ffffff', ok: '#0f6e42', live: '#b4430b', danger: '#cf2a31', onDanger: '#ffffff',
      line: 'rgba(20,22,30,.10)',
    },
    night: {
      bg: '#121318', side: '#181a20', surf: '#1f2129', raise: '#262934', hover: '#2f3340',
      ink: '#eef0f5', ink2: '#b4b9c6', ink3: '#8f95a3', acc: '#8aa2ff', accSoft: 'rgba(138,162,255,.14)',
      onAcc: '#0a1033', ok: '#5fd39a', live: '#ffa36b', danger: '#ff7a7f', onDanger: '#2b0507',
      line: 'rgba(255,255,255,.09)',
    },
    avatars: ['#2d55f0', '#e8743b', '#1f9d6a', '#b04fc4'],
    sw: [['bg', 'Papel'], ['side', 'Lino'], ['surf', 'Blanco'], ['ink', 'Grafito'], ['ink2', 'Pizarra'], ['ink3', 'Lápiz'], ['acc', 'Cobalto'], ['ok', 'Hoja'], ['live', 'Teja'], ['danger', 'Rojo']],
  },
  {
    id: 'mixtape',
    name: 'Mixtape',
    one: 'La calle, el vinilo y la cinta: aquí manda la música',
    concept:
      'Urbana, descarada y con ritmo, inspirada en la estética callejera de los 90 que reinterpretan juegos como Zenless Zone Zero: futurismo de casete, vinilos, carteles pegados y rotulación gruesa. Negro asfalto, amarillo ácido de cinta de obra y magenta para lo que está en directo. Las esquinas van cortadas, las sombras son duras y desplazadas y las etiquetas parecen pegatinas. La música es la protagonista: lo que suena está siempre arriba, en una pletina, y los estados vacíos son un tocadiscos o una cinta rebobinando.',
    fonts: 'family=Anton&family=Archivo:wght@400;500;600;700&family=DM+Mono:wght@400;500',
    font: "'Archivo', system-ui, sans-serif",
    fontH: "'Anton', Impact, 'Arial Narrow', sans-serif",
    fontNum: "'DM Mono', ui-monospace, monospace",
    typeNote: 'Anton (condensada, en mayúsculas) para títulos, etiquetas de pegatina y botones de la llamada; Archivo para leer y DM Mono para tiempos y cifras (@fontsource/anton, @fontsource/archivo, @fontsource/dm-mono).',
    radii: ['0px', '2px', '4px', '0px'],
    radiiNote: 'Sin redondeos: la forma la dan las esquinas cortadas (clip-path) y los botones inclinados como carteles.',
    shadowNote: 'Sombras duras sin desenfoque, desplazadas 4–10 px en negro, y en magenta bajo el botón principal. Al pulsar, el botón “se hunde” sobre su sombra.',
    iconNote: 'Lucide con trazo grueso de 2,5 px y extremos rectos, más pictogramas propios de música (casete, vinilo, ecualizador) en SVG plano.',
    stroke: 2.5,
    cap: 'square',
    v: {
      bg: '#0c0c0e', side: '#151517', surf: '#1c1c20', raise: '#27272c', hover: '#323238',
      ink: '#f4f4ee', ink2: '#c9c9bf', ink3: '#a2a298', acc: '#e4ff1a', accSoft: 'rgba(228,255,26,.14)',
      onAcc: '#0c0c0e', ok: '#3fd8ff', live: '#ff3d8b', danger: '#ff5136', onDanger: '#140300',
      line: 'rgba(255,255,255,.10)',
    },
    avatars: ['#e4ff1a', '#3fd8ff', '#ff3d8b', '#ff9f1c'],
    sw: [['bg', 'Asfalto'], ['side', 'Persiana'], ['surf', 'Hormigón'], ['raise', 'Cinta'], ['ink', 'Tiza'], ['ink2', 'Cartel'], ['ink3', 'Polvo'], ['acc', 'Ácido'], ['ok', 'Neón'], ['live', 'Directo'], ['danger', 'Alarma']],
  },
];

/* pares de contraste a verificar (texto/fondo) */
const PAIRS = [
  ['ink', 'bg', 'Texto principal / fondo'],
  ['ink2', 'side', 'Texto secundario / sidebar'],
  ['ink3', 'side', 'Texto atenuado / sidebar'],
  ['ink3', 'surf', 'Texto atenuado / tarjeta'],
  ['acc', 'bg', 'Acento como texto / fondo'],
  ['onAcc', 'acc', 'Texto sobre botón primario'],
  ['ok', 'side', 'Estado “en línea” / sidebar'],
  ['onDanger', 'danger', 'Texto sobre “Colgar”'],
  ['live', 'surf', 'Aviso / tarjeta'],
];

function contrastTable(v) {
  return PAIRS.map(([a, b, label]) => {
    const r = ratio(v[a], v[b]);
    const ok = r >= 4.5;
    return `<tr><td><span class="pair" style="background:${v[b]};color:${v[a]}">Aa</span></td><td>${label}</td><td class="num">${r.toFixed(2)}:1</td><td class="${ok ? 'pass' : 'fail'}">${ok ? 'AA ✓' : 'falla'}</td></tr>`;
  }).join('');
}

/* ---------- piezas de maqueta ---------- */
const av = (t, p, k, cls = '') =>
  `<span class="av ${cls}" style="--c:${t.avatars[k % 4]}">${p.i}</span>`;

function sidebar(t) {
  return `<aside class="side">
  <div class="srv"><span class="logo">${logo(t.id)}</span><div><b>Discord 2</b><small>Esta vez es personal</small></div><span class="dot-on" title="En línea"></span></div>
  <div class="sec">Actividades</div>
  <a class="row">${ico('music', 16)}<span>Playlist</span><em class="cnt">230</em></a>
  <a class="row">${ico('globe', 16)}<span>Navegador</span><em class="tag">Neko</em></a>
  <div class="sec">Canales de texto ${ico('plus', 14)}</div>
  <a class="row">${ico('hash', 16)}<span>general</span></a>
  <a class="row unread">${ico('hash', 16)}<span>mejoras</span><em class="cnt hot">3</em></a>
  <a class="row">${ico('hash', 16)}<span>memes</span></a>
  <div class="sec">Salas de voz ${ico('plus', 14)}</div>
  <a class="row on">${ico('speaker', 16)}<span>Sala principal</span><em class="tag live">4</em></a>
  <div class="peers">${people.map((p, k) => `<span class="peer ${p.st}">${av(t, p, k, 'xs')}${p.n}${p.st === 'muted' ? ico('micoff', 12) : ''}${p.st === 'screen' ? '<em class="mini-live">en directo</em>' : ''}</span>`).join('')}</div>
  <a class="row">${ico('speaker', 16)}<span>Sala de juegos</span></a>
  <div class="me">${av(t, people[0], 0, 'sm')}<div><b>admin</b><small>Sala principal</small></div><span class="me-act"><button>${ico('mic', 16)}</button><button>${ico('head', 16)}</button><button>${ico('sliders', 16)}</button></span></div>
</aside>`;
}

function logo(id) {
  if (id === 'fogata')
    return '<svg viewBox="0 0 32 32" width="22" height="22"><path d="M16 4c1 5 7 7 7 14a7 7 0 0 1-14 0c0-4 2-6 3-8 1 3 3 3 3 3s-2-5 1-9z" fill="currentColor"/></svg>';
  if (id === 'mixtape')
    return '<svg viewBox="0 0 32 32" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.6"><rect x="3" y="7" width="26" height="18" rx="1"/><circle cx="11" cy="15" r="2.6"/><circle cx="21" cy="15" r="2.6"/><path d="M8 25l2.5-4h11l2.5 4"/></svg>';
  if (id === 'frecuencia')
    return '<svg viewBox="0 0 32 32" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.4"><circle cx="16" cy="16" r="2.5" fill="currentColor"/><path d="M10.5 10.5a8 8 0 0 0 0 11M21.5 10.5a8 8 0 0 1 0 11M6.5 6.5a13.5 13.5 0 0 0 0 19M25.5 6.5a13.5 13.5 0 0 1 0 19"/></svg>';
  return '<svg viewBox="0 0 32 32" width="22" height="22"><circle cx="12.5" cy="16" r="7.5" fill="currentColor" opacity=".55"/><circle cx="19.5" cy="16" r="7.5" fill="currentColor"/></svg>';
}

function tile(t, p, k) {
  const meter = t.id === 'frecuencia' ? `<span class="vu">${Array.from({ length: 14 }, (_, j) => `<i style="--h:${p.st.startsWith('speaking') ? Math.max(15, 90 - Math.abs(7 - j) * 11 + (j % 3) * 6) : 6}%"></i>`).join('')}</span>` : '';
  const body =
    p.st === 'screen'
      ? `<div class="share"><div class="share-ui"><span></span><span></span><span></span></div><span class="onair">${t.id === 'frecuencia' ? 'EN ANTENA' : 'En directo'}</span></div>`
      : av(t, p, k, 'lg');
  return `<div class="tile ${p.st}">${body}<div class="tl"><span class="nm">${p.st === 'muted' ? ico('micoff', 13) : ''}${p.n}</span>${meter}${p.st === 'screen' ? `<span class="q">1080p · 60</span>` : ''}</div></div>`;
}

function controls(t) {
  const b = (i, l, cls = '', extra = '') => `<button class="cb ${cls}">${ico(i)}<span>${l}</span>${extra}</button>`;
  return `<div class="ctrl">
  <div class="cg">${b('mic', 'Micro', 'act')}${b('head', 'Audio')}</div>
  <div class="cg">${b('cam', 'Cámara')}${b('screen', 'Pantalla', '', '<em class="hint">1080p60</em>')}${b('smile', 'Reaccionar')}</div>
  <div class="cg volg">${ico('vol')}<span class="rng"><i style="width:72%"></i></span></div>
  <button class="cb hang">${ico('hang')}<span>Colgar</span></button>
</div>`;
}

function topbar(t, state) {
  const badge =
    state === 'connecting'
      ? '<em class="st wait">Conectando…</em>'
      : state === 'empty'
        ? '<em class="st">Solo tú</em>'
        : '<em class="st okb">4 en la sala · 32 ms</em>';
  return `<div class="top"><span class="tt">${ico('speaker', 18)}<b>Sala principal</b>${badge}</span><span class="np">${ico('music', 15)}<span>Sonando: <b>A donde van</b></span></span><button class="btn pri sm">${ico('call', 15)}Llamar a todos</button></div>`;
}

function stage(t, state) {
  if (state === 'participants')
    return `<div class="stage live-stage"><div class="grid">${people.map((p, k) => tile(t, p, k)).join('')}</div></div>`;
  if (state === 'connecting') return `<div class="stage empty">${t.id === 'fogata' ? fireConnecting() : t.id === 'frecuencia' ? waveConnecting() : t.id === 'mixtape' ? tapeConnecting() : rippleConnecting(t)}</div>`;
  return `<div class="stage empty">${t.id === 'fogata' ? fireEmpty() : t.id === 'frecuencia' ? waveEmpty() : t.id === 'mixtape' ? vinylEmpty() : lumenEmpty(t)}</div>`;
}

/* --- estados con identidad --- */
function fireConnecting() {
  return `<div class="ill fire"><svg viewBox="0 0 160 120" width="200" height="150" aria-hidden="true">
  <ellipse cx="80" cy="104" rx="56" ry="8" fill="var(--acc)" opacity=".14"/>
  <g class="flame f1"><path d="M80 22c6 18 26 26 26 50a26 26 0 0 1-52 0c0-14 8-22 12-30 3 10 10 12 10 12s-6-18 4-32z" fill="var(--acc)"/></g>
  <g class="flame f2"><path d="M80 54c3 9 13 13 13 25a13 13 0 0 1-26 0c0-7 4-11 6-15 2 5 5 6 5 6s-3-9 2-16z" fill="var(--live)"/></g>
  <rect x="44" y="94" width="72" height="10" rx="5" fill="#6b4a33" transform="rotate(-8 80 99)"/><rect x="44" y="94" width="72" height="10" rx="5" fill="#573b28" transform="rotate(8 80 99)"/>
  <circle class="spark s1" cx="70" cy="40" r="2" fill="var(--live)"/><circle class="spark s2" cx="92" cy="34" r="1.6" fill="var(--acc)"/><circle class="spark s3" cx="84" cy="30" r="1.3" fill="var(--live)"/>
</svg><h4>Encendiendo el fuego…</h4><p>Conectando con la sala de voz. Tu micro está listo.</p><span class="prog"><i></i></span></div>`;
}
function fireEmpty() {
  return `<div class="ill fire"><svg viewBox="0 0 160 120" width="200" height="150" aria-hidden="true">
  <ellipse cx="80" cy="104" rx="56" ry="8" fill="#000" opacity=".25"/>
  <rect x="44" y="94" width="72" height="10" rx="5" fill="#6b4a33" transform="rotate(-8 80 99)"/><rect x="44" y="94" width="72" height="10" rx="5" fill="#573b28" transform="rotate(8 80 99)"/>
  <path class="smoke" d="M80 86c-6-8 6-12 0-20s6-12 0-20" fill="none" stroke="var(--ink3)" stroke-width="2" stroke-linecap="round" opacity=".6"/>
  <circle cx="30" cy="70" r="12" fill="var(--raise)"/><circle cx="130" cy="70" r="12" fill="var(--raise)"/><circle cx="80" cy="30" r="0" />
</svg><h4>Aún no ha llegado nadie</h4><p>Quédate junto al fuego o avisa al grupo para que se unan.</p><button class="btn pri">${ico('call', 16)}Llamar a todos</button></div>`;
}
function waveConnecting() {
  return `<div class="ill wave"><div class="scope"><svg viewBox="0 0 320 90" preserveAspectRatio="none" aria-hidden="true"><path class="sine" d="M0 45 Q20 5 40 45 T80 45 T120 45 T160 45 T200 45 T240 45 T280 45 T320 45" fill="none" stroke="var(--acc)" stroke-width="2"/></svg><span class="scan"></span></div>
<div class="dial"><span>Sintonizando LiveKit</span><b class="num">ICE · DTLS · 2/3</b></div><p>Negociando la conexión segura con el servidor de medios.</p></div>`;
}
function waveEmpty() {
  return `<div class="ill wave"><div class="scope"><svg viewBox="0 0 320 90" preserveAspectRatio="none" aria-hidden="true"><path d="M0 45 H140 L148 30 L156 60 L164 45 H320" fill="none" stroke="var(--ink3)" stroke-width="2"/></svg></div>
<div class="dial"><span>Sin señal en la sala</span><b class="num">0 oyentes</b></div><p>Estás en antena tú solo. Llama al resto o espera a que entren.</p><button class="btn pri">${ico('call', 16)}Llamar a todos</button></div>`;
}
function rippleConnecting(t) {
  return `<div class="ill ripple"><div class="rings"><i></i><i></i><i></i>${av(t, people[0], 0, 'lg')}</div><h4>Conectando a la sala…</h4><p>Preparando el audio y el vídeo. Suele tardar un par de segundos.</p></div>`;
}
function lumenEmpty(t) {
  return `<div class="ill lempty"><div class="seats">${av(t, people[0], 0, 'lg')}<span class="seat">${ico('plus', 22)}</span><span class="seat">${ico('plus', 22)}</span></div><h4>La sala está lista</h4><p>Hay sitio para todos. Invita a alguien y empezad a hablar.</p><button class="btn pri">${ico('call', 16)}Llamar a todos</button></div>`;
}

function tapeConnecting() {
  const reel = (cx) => `<g class="reel" style="transform-origin:${cx}px 62px"><circle cx="${cx}" cy="62" r="17" fill="var(--bg)" stroke="var(--ink)" stroke-width="3"/><path d="M${cx} 47v30M${cx - 15} 62h30M${cx - 10.6} 51.4l21.2 21.2M${cx + 10.6} 51.4l-21.2 21.2" stroke="var(--ink)" stroke-width="3"/><circle cx="${cx}" cy="62" r="5" fill="var(--acc)"/></g>`;
  return `<div class="ill tape"><svg viewBox="0 0 200 130" width="220" height="143" aria-hidden="true">
  <rect x="10" y="12" width="180" height="108" fill="var(--raise)" stroke="#000" stroke-width="4"/><rect x="6" y="8" width="180" height="108" fill="var(--surf)" stroke="var(--ink)" stroke-width="3"/>
  <rect x="18" y="18" width="156" height="22" fill="var(--acc)"/><text x="26" y="34" font-family="Anton,Impact,sans-serif" font-size="14" fill="#0c0c0e">MIX · SALA PRINCIPAL · LADO A</text>
  <rect x="40" y="46" width="112" height="34" fill="#000"/><path d="M62 62h68" stroke="#4a3a2a" stroke-width="10"/>${reel(62)}${reel(130)}
  <path d="M46 116l10-18h80l10 18" fill="var(--raise)" stroke="var(--ink)" stroke-width="3"/>
</svg><h4>Rebobinando…</h4><p>Conectando con la sala. La música no se corta mientras tanto.</p><span class="prog"><i></i></span></div>`;
}
function vinylEmpty() {
  return `<div class="ill vinyl"><svg viewBox="0 0 200 130" width="220" height="143" aria-hidden="true">
  <rect x="14" y="14" width="176" height="110" fill="#000"/><rect x="8" y="8" width="176" height="110" fill="var(--surf)" stroke="var(--ink)" stroke-width="3"/>
  <circle cx="82" cy="63" r="46" fill="#050505"/><circle cx="82" cy="63" r="38" fill="none" stroke="#222" stroke-width="2"/><circle cx="82" cy="63" r="30" fill="none" stroke="#222" stroke-width="2"/><circle cx="82" cy="63" r="22" fill="none" stroke="#222" stroke-width="2"/>
  <circle cx="82" cy="63" r="13" fill="var(--live)"/><circle cx="82" cy="63" r="2.5" fill="#000"/>
  <circle cx="158" cy="28" r="8" fill="var(--raise)" stroke="var(--ink)" stroke-width="3"/><path d="M158 28 L162 92 L150 102" fill="none" stroke="var(--ink)" stroke-width="4" stroke-linecap="square"/>
  <rect x="144" y="100" width="12" height="8" fill="var(--acc)" transform="rotate(30 150 104)"/>
  <rect x="140" y="104" width="34" height="6" fill="var(--raise)"/>
</svg><h4>Pista vacía</h4><p>Aún no ha llegado nadie. Pon algo de música o avisa al resto.</p><span class="acts"><button class="btn pri">${ico('call', 16)}Llamar a todos</button><button class="btn">${ico('music', 16)}Poner música</button></span></div>`;
}
function deck(t) {
  return `<div class="deck"><span class="cass"><i></i><i></i></span><div class="dk-t"><small>Sonando en la playlist</small><b>A donde van</b><span>Silvana Estrada · puesta por Lucía</span></div><span class="eq" aria-hidden="true">${Array.from({ length: 36 }, (_, j) => `<i style="--h:${20 + ((j * 37) % 70)}%;--d:${(j % 6) * 0.09}s"></i>`).join('')}</span><span class="num dk-time">1:24 / 3:41</span><span class="dk-b"><button class="ib">${ico('pause', 18)}</button><button class="ib">${ico('next', 18)}</button><button class="ib">${ico('smile', 18)}</button></span></div>`;
}

function playlist(t) {
  return `<div class="pl">
  <div class="pl-head"><span class="tt">${ico('music', 18)}<b>Playlist sincronizada</b><em class="st okb">Sincronizada · 0 Mbps</em></span>
    <label class="sw"><input type="checkbox" checked><span class="track"><span class="knob"></span></span><span>Solo audio</span></label>
    <span class="seg"><button>${ico('max', 15)}Pantalla completa</button><button>${ico('out', 15)}Salir</button></span></div>
  <div class="pl-search"><span class="inp">${ico('search', 17)}<span class="ph">Busca en YouTube o pega una URL…</span><kbd>/</kbd></span><button class="btn pri">Añadir</button></div>
  <div class="pl-now"><span class="cover"></span><div class="meta"><b>A donde van</b><small>Silvana Estrada · añadida por Lucía</small><span class="bar"><i style="width:38%"></i></span><span class="times num"><span>1:24</span><span>3:41</span></span></div>
    <span class="tr"><button class="ib">${ico('pause', 18)}</button><button class="ib">${ico('next', 18)}</button><button class="ib">${ico('smile', 18)}</button></span></div>
  <ol class="q">${[
    ['Te guardo', 'Natalia Lafourcade', '4:02', 'Marco'],
    ['Lo que construimos', 'Bomba Estéreo', '3:18', 'admin'],
    ['Nunca es suficiente', 'Los Ángeles Azules', '4:45', 'Sofía'],
  ]
    .map(([a, b, c, d], k) => `<li><span class="num qn">${k + 2}</span><div><b>${a}</b><small>${b} · ${d}</small></div><span class="num">${c}</span></li>`)
    .join('')}</ol>
  <div class="pl-empty">${t.id === 'fogata' ? 'La cola está vacía: pon la primera canción de la noche.' : t.id === 'frecuencia' ? 'Cola vacía: no hay nada en el aire. Busca o pega una URL.' : t.id === 'mixtape' ? 'La cinta está en blanco. Graba la primera: busca, pega una URL o importa de Spotify.' : 'Todavía no hay canciones. Busca algo o importa una playlist de Spotify.'}</div>
</div>`;
}

function components(t) {
  return `<div class="comp">
  <button class="btn pri">${ico('call', 16)}Primario</button><button class="btn">Secundario</button><button class="btn ghost">Fantasma</button><button class="btn dang">${ico('hang', 16)}Colgar</button>
  <button class="btn focus">Foco visible</button>
  <label class="sw"><input type="checkbox" checked><span class="track"><span class="knob"></span></span><span>Activado</span></label>
  <label class="sw"><input type="checkbox"><span class="track"><span class="knob"></span></span><span>Desactivado</span></label>
  <span class="inp small">${ico('search', 16)}<span class="ph">Campo de texto</span></span>
  <em class="st okb">En línea</em><em class="st wait">Conectando</em><em class="cnt hot">3</em><em class="tag live">en directo</em>
</div>`;
}

/* ---------- CSS ---------- */
const varsCss = (v) =>
  Object.entries(v)
    .map(([k, val]) => `--${k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())}:${val}`)
    .join(';');

const baseCss = `
*{box-sizing:border-box;min-width:0}
html{scroll-padding-top:72px}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 var(--font);overflow-x:clip;-webkit-font-smoothing:antialiased}
a{color:inherit}
.i{fill:none;stroke:currentColor;stroke-width:var(--stroke);stroke-linecap:var(--cap);stroke-linejoin:round;flex:none}
.num{font-family:var(--font-num);font-variant-numeric:tabular-nums}
.nav{position:sticky;top:0;z-index:5;display:flex;gap:6px;flex-wrap:wrap;align-items:center;padding:10px max(4vw,16px);background:color-mix(in srgb,var(--bg) 88%,transparent);backdrop-filter:blur(10px);border-bottom:1px solid var(--line)}
.nav a{padding:8px 14px;border-radius:var(--r-md);text-decoration:none;font-weight:600;font-size:14px;color:var(--ink2)}
.nav a[aria-current]{background:var(--acc);color:var(--on-acc)}
.nav span{margin-inline-end:auto;font-weight:700}
.band{padding:clamp(28px,4vw,56px) max(4vw,16px);max-width:1320px;margin:0 auto}
h1{font:700 clamp(36px,5vw,52px)/1.05 var(--font-h);margin:0 0 8px;text-wrap:balance}
h2{font:700 26px/1.15 var(--font-h);margin:0 0 6px}
h3{font:600 17px/1.3 var(--font-h);margin:0 0 10px}
.lead{font-size:17px;max-width:68ch;color:var(--ink2);margin:0}
.one{color:var(--acc);font-weight:600;margin:0 0 10px;font-size:17px}
.note{color:var(--ink3);font-size:14px;margin:4px 0 18px;max-width:70ch}
.frame{overflow-x:auto;overflow-y:hidden;border-radius:var(--r-lg);border:1px solid var(--line);box-shadow:var(--shadow-lg)}
.app{display:grid;grid-template-columns:248px minmax(0,1fr);min-width:980px;height:640px;background:var(--bg);color:var(--ink)}
.side{background:var(--side);display:flex;flex-direction:column;gap:2px;padding:12px 10px;border-inline-end:1px solid var(--line);font-size:14px}
.srv{display:flex;align-items:center;gap:10px;padding:6px 6px 14px;border-bottom:1px solid var(--line);margin-bottom:8px}
.srv b{display:block;font-size:15px}.srv small{display:block;color:var(--ink3);font-size:12px}
.logo{width:36px;height:36px;display:grid;place-items:center;border-radius:var(--r-md);background:var(--acc);color:var(--on-acc);flex:none}
.dot-on{width:9px;height:9px;border-radius:50%;background:var(--ok);margin-inline-start:auto;box-shadow:0 0 0 3px color-mix(in srgb,var(--ok) 25%,transparent)}
.sec{display:flex;justify-content:space-between;align-items:center;color:var(--ink3);font-size:12px;font-weight:600;padding:12px 8px 4px}
.row{display:flex;align-items:center;gap:9px;padding:7px 8px;border-radius:var(--r-sm);color:var(--ink2);text-decoration:none;cursor:pointer}
.row:hover{background:var(--hover);color:var(--ink)}
.row span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row.unread{color:var(--ink);font-weight:600}
.row.on{background:var(--acc-soft);color:var(--ink);font-weight:600}
.row.on .i{color:var(--acc)}
.cnt,.tag{font-style:normal;font-size:11px;font-weight:600;padding:1px 7px;border-radius:999px;background:var(--raise);color:var(--ink2)}
.cnt.hot{background:var(--acc);color:var(--on-acc)}
.tag.live{background:color-mix(in srgb,var(--ok) 18%,transparent);color:var(--ok)}
.peers{display:flex;flex-direction:column;gap:2px;padding:2px 0 6px 30px}
.peer{display:flex;align-items:center;gap:7px;font-size:13px;color:var(--ink2);padding:3px 4px}
.peer .i{color:var(--danger)}
.mini-live{font-style:normal;font-size:10px;font-weight:700;color:var(--on-danger);background:var(--danger);padding:0 6px;border-radius:999px}
.av{--c:#888;display:grid;place-items:center;border-radius:50%;background:color-mix(in srgb,var(--c) 26%,var(--surf));color:var(--ink);font-weight:700;font-size:12px;width:32px;height:32px;flex:none;border:2px solid color-mix(in srgb,var(--c) 70%,transparent)}
.av.xs{width:20px;height:20px;font-size:8px;border-width:1.5px}.av.sm{width:34px;height:34px}.av.lg{width:88px;height:88px;font-size:24px;border-width:3px}
.speaking .av.xs,.speaking-soft .av.xs{box-shadow:0 0 0 2px var(--ok)}
.me{margin-top:auto;display:flex;align-items:center;gap:9px;padding:10px 6px 2px;border-top:1px solid var(--line)}
.me b{display:block;font-size:14px}.me small{display:block;font-size:12px;color:var(--ok)}
.me-act{margin-inline-start:auto;display:flex;gap:2px}
.me-act button,.ib{border:0;background:transparent;color:var(--ink2);width:32px;height:32px;display:grid;place-items:center;border-radius:var(--r-sm);cursor:pointer}
.me-act button:hover,.ib:hover{background:var(--hover);color:var(--ink)}
.main{display:flex;flex-direction:column;min-height:0;overflow:hidden}
.top{display:flex;align-items:center;gap:14px;padding:10px 16px;border-bottom:1px solid var(--line);font-size:14px}
.tt{display:flex;align-items:center;gap:9px;white-space:nowrap}.tt .i{color:var(--acc)}.tt b{font-size:16px}
.np{display:flex;align-items:center;gap:7px;color:var(--ink2);margin-inline-start:auto;font-size:13px;padding:5px 11px;border-radius:999px;background:var(--surf);border:1px solid var(--line)}
.st{font-style:normal;font-size:12px;font-weight:600;padding:2px 9px;border-radius:999px;background:var(--raise);color:var(--ink2);white-space:nowrap}
.st.okb{background:color-mix(in srgb,var(--ok) 15%,transparent);color:var(--ok)}
.st.wait{background:color-mix(in srgb,var(--live) 16%,transparent);color:var(--live)}
.btn{display:inline-flex;align-items:center;gap:7px;border:1px solid var(--line);background:var(--raise);color:var(--ink);font:600 14px/1 var(--font);padding:0 16px;min-height:40px;border-radius:var(--r-md);cursor:pointer;white-space:nowrap}
.btn:hover{background:var(--hover)}
.btn.pri{background:var(--acc);color:var(--on-acc);border-color:transparent}
.btn.pri:hover{filter:brightness(1.07)}
.btn.ghost{background:transparent;border-color:transparent;color:var(--ink2)}
.btn.dang{background:var(--danger);color:var(--on-danger);border-color:transparent}
.btn.sm{min-height:32px;padding:0 12px;font-size:13px}
.btn.focus,.btn:focus-visible{outline:2px solid var(--acc);outline-offset:3px}
.stage{flex:1;min-height:0;display:grid;place-items:center;padding:18px;position:relative;overflow:hidden}
.live-stage{place-items:stretch}
.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));grid-auto-rows:minmax(0,1fr);gap:12px;width:100%;height:100%}
.tile{position:relative;display:grid;place-items:center;background:var(--surf);border:1px solid var(--line);border-radius:var(--r-lg);overflow:hidden;min-height:150px}
.tile.speaking{outline:2px solid var(--ok);outline-offset:-2px}
.tl{position:absolute;inset:auto 10px 10px 10px;display:flex;align-items:center;gap:8px}
.nm{display:inline-flex;align-items:center;gap:5px;font-size:13px;font-weight:600;padding:3px 10px;border-radius:999px;background:color-mix(in srgb,var(--bg) 78%,transparent);backdrop-filter:blur(6px)}
.nm .i{color:var(--danger)}
.q{font-size:11px;font-family:var(--font-num);color:var(--ink2);margin-inline-start:auto}
.share{position:absolute;inset:0;background:linear-gradient(160deg,color-mix(in srgb,var(--acc) 22%,var(--raise)),var(--surf));display:grid;place-items:center}
.share-ui{width:62%;aspect-ratio:16/9;border-radius:var(--r-sm);background:var(--bg);display:grid;grid-template-columns:1fr 3fr;grid-template-rows:auto 1fr;gap:6px;padding:8px;opacity:.85}
.share-ui span{background:var(--raise);border-radius:3px}.share-ui span:first-child{grid-column:1/-1;height:10px}
.onair{position:absolute;top:10px;left:10px;font-size:11px;font-weight:700;padding:2px 9px;border-radius:999px;background:var(--danger);color:var(--on-danger)}
.ctrl{display:flex;align-items:center;justify-content:center;gap:10px;padding:12px 16px 16px;flex-wrap:nowrap;width:max-content;max-width:100%}
.cg{display:flex;gap:4px;padding:4px;border-radius:var(--r-md);background:var(--surf);border:1px solid var(--line)}
.cb{display:inline-flex;align-items:center;gap:7px;border:0;background:transparent;color:var(--ink2);font:600 13px/1 var(--font);min-height:40px;padding:0 12px;border-radius:var(--r-sm);cursor:pointer}
.cb:hover{background:var(--hover);color:var(--ink)}
.cb.act{color:var(--ink)}
.cb .hint{font-style:normal;font-size:10px;color:var(--ink3);font-family:var(--font-num)}
.cb.hang{background:var(--danger);color:var(--on-danger);padding:0 16px;border-radius:var(--r-md)}
.volg{align-items:center;padding:4px 12px;gap:10px;color:var(--ink2)}
.rng{width:90px;height:6px;border-radius:999px;background:var(--raise);position:relative}
.rng i{position:absolute;inset:0 auto 0 0;border-radius:inherit;background:var(--acc)}
.rng i::after{content:"";position:absolute;right:-7px;top:-4px;width:14px;height:14px;border-radius:50%;background:var(--ink)}
.ill{display:flex;flex-direction:column;align-items:center;text-align:center;gap:6px;max-width:380px}
.ill h4{margin:6px 0 0;font:700 19px/1.2 var(--font-h)}
.ill p{margin:0 0 8px;color:var(--ink2);font-size:14px}
.prog{width:160px;height:4px;border-radius:999px;background:var(--raise);overflow:hidden}
.prog i{display:block;width:40%;height:100%;background:var(--acc);border-radius:inherit;animation:slide 1.4s ease-in-out infinite}
@keyframes slide{0%{transform:translateX(-100%)}100%{transform:translateX(260%)}}
.states{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}
.mini{border:1px solid var(--line);border-radius:var(--r-lg);overflow:hidden;background:var(--bg);display:flex;flex-direction:column;height:380px;box-shadow:var(--shadow)}
.mini .top{padding:8px 12px}.mini .np,.mini .top .btn{display:none}.mini .tt b{font-size:14px}
.mini .stage{padding:12px}.mini .tile{min-height:0}.mini .av.lg{width:56px;height:56px;font-size:17px}
.mini .ill>svg{width:150px;height:auto}.mini .ill h4{font-size:16px}.mini .ill p{font-size:13px}
.cap{font-size:13px;color:var(--ink3);margin:8px 2px 0}
.pl{background:var(--bg);border:1px solid var(--line);border-radius:var(--r-lg);overflow:hidden;box-shadow:var(--shadow)}
.pl-head{display:flex;align-items:center;gap:16px;flex-wrap:wrap;padding:12px 16px;border-bottom:1px solid var(--line)}
.pl-head .seg{margin-inline-start:auto}
.seg{display:inline-flex;padding:3px;gap:3px;border-radius:var(--r-md);background:var(--surf);border:1px solid var(--line)}
.seg button{display:inline-flex;align-items:center;gap:6px;border:0;background:transparent;color:var(--ink2);font:600 13px/1 var(--font);min-height:32px;padding:0 11px;border-radius:var(--r-sm);cursor:pointer}
.seg button:hover{background:var(--hover);color:var(--ink)}
.sw{display:inline-flex;align-items:center;gap:9px;font-size:14px;font-weight:500;cursor:pointer;position:relative;color:var(--ink2)}
.sw input{position:absolute;opacity:0;width:1px;height:1px}
.track{width:40px;height:22px;border-radius:999px;background:var(--hover);position:relative;transition:background .2s;flex:none}
.knob{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:var(--ink);transition:transform .2s}
.sw input:checked+.track{background:var(--acc)}
.sw input:checked+.track .knob{transform:translateX(18px);background:var(--on-acc)}
.sw input:checked~span:last-child{color:var(--ink)}
.sw input:focus-visible+.track{outline:2px solid var(--acc);outline-offset:3px}
.pl-search{display:flex;gap:10px;padding:14px 16px}
.inp{flex:1;display:flex;align-items:center;gap:10px;min-height:44px;padding:0 14px;border-radius:var(--r-md);background:var(--surf);border:1px solid var(--line);color:var(--ink3)}
.inp .ph{flex:1;font-size:15px}
.inp kbd{font:600 11px/1 var(--font-num);padding:3px 6px;border-radius:4px;border:1px solid var(--line);color:var(--ink3)}
.inp.small{flex:0 1 220px;min-height:40px}
.pl-now{display:flex;align-items:center;gap:14px;margin:0 16px;padding:12px;border-radius:var(--r-lg);background:var(--surf);border:1px solid var(--line)}
.cover{width:64px;height:64px;border-radius:var(--r-md);background:linear-gradient(135deg,var(--acc),color-mix(in srgb,var(--acc) 30%,var(--live)));flex:none}
.meta{flex:1;display:flex;flex-direction:column;gap:2px}
.meta small{color:var(--ink3);font-size:13px}
.bar{height:5px;border-radius:999px;background:var(--raise);margin-top:8px;overflow:hidden}.bar i{display:block;height:100%;background:var(--acc);border-radius:inherit}
.times{display:flex;justify-content:space-between;font-size:11px;color:var(--ink3)}
.tr{display:flex;gap:2px}
.q{list-style:none;margin:10px 0 0;padding:0 16px 8px}
.q li{display:flex;align-items:center;gap:14px;padding:9px 6px;border-bottom:1px solid var(--line);font-size:14px}
.q li div{flex:1}.q li small{display:block;color:var(--ink3);font-size:12px}.q li>.num{color:var(--ink3);font-size:13px}
.qn{width:18px;text-align:right}
.pl-empty{margin:6px 16px 16px;padding:14px;border:1.5px dashed var(--line);border-radius:var(--r-md);color:var(--ink3);font-size:14px;text-align:center}
.sys{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px}
.card{background:var(--surf);border:1px solid var(--line);border-radius:var(--r-lg);padding:20px;box-shadow:var(--shadow)}
.swatches{display:grid;grid-template-columns:repeat(auto-fill,minmax(92px,1fr));gap:10px}
.swc{border-radius:var(--r-md);overflow:hidden;border:1px solid var(--line);font-size:12px}
.swc i{display:block;height:46px}.swc span{display:block;padding:6px 8px 7px;color:var(--ink2)}.swc b{display:block;color:var(--ink);font-size:12px}
table{width:100%;border-collapse:collapse;font-size:13px;margin-top:14px}
td{padding:6px 6px;border-bottom:1px solid var(--line)}
td.num{text-align:right;white-space:nowrap}
.pair{display:inline-grid;place-items:center;width:34px;height:24px;border-radius:5px;font-weight:700;border:1px solid var(--line)}
.pass{color:var(--ok);font-weight:700;white-space:nowrap}.fail{color:var(--danger);font-weight:700}
.spec .big{font:700 40px/1.05 var(--font-h);margin:0}
.spec .md{font:600 20px/1.3 var(--font-h);margin:6px 0}
.spec p{margin:4px 0;color:var(--ink2)}
.radii{display:flex;gap:14px;flex-wrap:wrap;align-items:flex-end}
.radii div{width:72px;height:56px;background:var(--raise);border:1px solid var(--line);display:grid;place-items:center;font-size:11px;color:var(--ink2);font-family:var(--font-num)}
.shadows{display:flex;gap:18px;margin-top:16px}
.shadows div{flex:1;height:64px;border-radius:var(--r-md);background:var(--surf);display:grid;place-items:center;font-size:12px;color:var(--ink2)}
.icons{display:flex;flex-wrap:wrap;gap:10px}
.icons span{width:44px;height:44px;display:grid;place-items:center;border-radius:var(--r-md);background:var(--raise);color:var(--ink)}
.icons span.on{background:var(--acc);color:var(--on-acc)}
.comp{display:flex;flex-wrap:wrap;gap:12px;align-items:center}
.pick{margin-top:28px;padding:18px 20px;border-radius:var(--r-lg);background:var(--acc-soft);border:1px solid color-mix(in srgb,var(--acc) 40%,transparent);color:var(--ink)}
@media(max-width:900px){.states,.sys{grid-template-columns:minmax(0,1fr)}}
@media(max-width:600px){.pl-head .seg{margin:0}.pl-search{flex-direction:column}.shadows{flex-direction:column}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
`;

const themeCss = {
  fogata: `
.app{background:radial-gradient(120% 80% at 60% 120%,rgba(255,138,76,.10),transparent 60%),var(--bg)}
.side{border:0;margin:10px 0 10px 10px;border-radius:var(--r-lg);box-shadow:var(--shadow)}
.logo{border-radius:50%}
.row{border-radius:12px}
.row.on{box-shadow:inset 0 0 0 1px rgba(255,138,76,.35)}
.tile{border-radius:50%;height:min(170px,100%);width:auto;aspect-ratio:1;min-height:0;justify-self:center;align-self:center;background:radial-gradient(circle at 50% 35%,var(--raise),var(--surf));box-shadow:var(--shadow)}
.tile.speaking{outline:0;box-shadow:0 0 0 3px var(--ok),0 0 34px rgba(159,212,177,.35)}
.tile.screen{border-radius:var(--r-lg);width:100%;height:100%;aspect-ratio:auto;grid-column:1/-1;order:-1}
.grid{grid-template-columns:repeat(3,minmax(0,1fr));grid-template-rows:minmax(0,1.25fr) minmax(0,1fr);align-items:center;justify-items:center;gap:18px}
.tl{inset:auto 0 -2px 0;justify-content:center}
.tile:not(.screen) .tl{position:absolute;bottom:8px}
.tile.screen .tl{justify-content:flex-start;left:12px;bottom:12px}
.live-stage{background:radial-gradient(50% 40% at 50% 100%,rgba(255,138,76,.18),transparent 70%)}
.ctrl{position:relative}
.ctrl{margin:0 auto 14px;padding:8px;gap:6px;border-radius:999px;background:var(--side);box-shadow:var(--shadow-lg);border:1px solid var(--line)}
.cg{border:0;background:transparent;padding:0}
.cb{border-radius:999px;padding:0 14px}
.cb.act{background:var(--acc-soft);color:var(--acc)}
.cb.hang{border-radius:999px}
.btn,.inp,.seg{border-radius:14px}
.btn.pri{box-shadow:0 6px 18px rgba(255,138,76,.28)}
.flame{transform-origin:80px 100px;animation:flick 1.6s ease-in-out infinite alternate}
.f2{animation-duration:1.1s}
@keyframes flick{0%{transform:scale(1,1) skewX(0)}50%{transform:scale(.96,1.05) skewX(2deg)}100%{transform:scale(1.03,.97) skewX(-2deg)}}
.spark{animation:rise 2.4s ease-out infinite}.s2{animation-delay:.8s}.s3{animation-delay:1.5s}
@keyframes rise{0%{transform:translateY(0);opacity:1}100%{transform:translateY(-30px);opacity:0}}
.smoke{stroke-dasharray:6 6;animation:drift 3s linear infinite}
@keyframes drift{to{stroke-dashoffset:-24}}
.cover{border-radius:50%}
.av.lg{box-shadow:0 10px 26px rgba(0,0,0,.35)}
.mini .tile:not(.screen){height:min(90px,100%)}.mini .grid{gap:8px}.mini .ctrl{display:none}
`,
  frecuencia: `
body{background-image:linear-gradient(var(--line) 1px,transparent 1px),linear-gradient(90deg,var(--line) 1px,transparent 1px);background-size:48px 48px;background-attachment:fixed}
.app{background:var(--bg)}
.sec{font-family:var(--font-num);font-weight:500;font-size:11px;color:var(--ink3)}
.cnt,.tag,.st{font-family:var(--font-num);border-radius:3px;font-weight:500}
.logo{background:transparent;color:var(--acc);border:1px solid var(--acc)}
.row.on{background:transparent;box-shadow:inset 2px 0 0 var(--acc);border-radius:0 4px 4px 0}
.av{border-radius:4px}
.tile{border-radius:var(--r-lg);background:linear-gradient(var(--surf),var(--surf)) padding-box}
.tile.speaking{outline:1px solid var(--acc);box-shadow:inset 0 0 40px rgba(67,232,195,.08)}
.tl{inset:auto 0 0 0;padding:8px 10px;background:var(--side);border-top:1px solid var(--line);border-radius:0}
.nm{background:transparent;padding:0;backdrop-filter:none}
.vu{display:flex;gap:2px;align-items:flex-end;height:14px;margin-inline-start:auto}
.vu i{width:4px;height:var(--h);background:var(--acc);opacity:.9}
.vu i:nth-child(n+11){background:var(--live)}
.speaking .vu i{animation:vu .5s ease-in-out infinite alternate}
.vu i:nth-child(odd){animation-delay:.15s}
@keyframes vu{to{transform:scaleY(.55)}}
.vu i{transform-origin:bottom}
.onair{border-radius:3px;font-family:var(--font-num);letter-spacing:.06em;box-shadow:0 0 14px rgba(255,84,104,.6)}
.ctrl{width:auto;max-width:none;justify-content:space-between;border-top:1px solid var(--line);background:var(--side);padding:10px 14px;gap:8px}
.cg{border-radius:4px;padding:3px;gap:2px;background:var(--bg)}
.cb{border-radius:3px;font-family:var(--font-num);font-weight:500;font-size:12px}
.cb.act{background:var(--acc-soft);color:var(--acc);box-shadow:inset 0 -2px 0 var(--acc)}
.cb.hang{border-radius:4px}
.btn{border-radius:4px}
.btn.pri{box-shadow:0 0 18px rgba(67,232,195,.25)}
.rng{border-radius:0;height:4px}.rng i::after{border-radius:2px;width:8px;height:16px;top:-6px;right:-4px}
.np{border-radius:4px;font-family:var(--font-num);font-size:12px}
.scope{position:relative;width:320px;height:90px;border:1px solid var(--line);background:repeating-linear-gradient(90deg,transparent 0 31px,var(--line) 31px 32px),repeating-linear-gradient(0deg,transparent 0 29px,var(--line) 29px 30px),var(--side);overflow:hidden;border-radius:4px}
.scope svg{position:absolute;inset:0;width:100%;height:100%}
.sine{stroke-dasharray:400;animation:trace 1.8s linear infinite;filter:drop-shadow(0 0 4px var(--acc))}
@keyframes trace{from{stroke-dashoffset:400}to{stroke-dashoffset:-400}}
.scan{position:absolute;top:0;bottom:0;width:2px;background:var(--acc);opacity:.5;animation:scan 1.8s linear infinite}
@keyframes scan{from{left:0}to{left:100%}}
.dial{display:flex;gap:12px;align-items:baseline;margin-top:12px;font-weight:600}
.dial b{font-size:12px;color:var(--acc);font-weight:500}
.track{border-radius:3px}.knob{border-radius:2px}
.seg,.inp{border-radius:4px}.seg button{border-radius:3px}
.cover{border-radius:4px;background:repeating-linear-gradient(90deg,var(--acc) 0 3px,transparent 3px 6px),var(--raise)}
.bar{border-radius:0;height:3px}
.pl-empty{border-style:solid;border-radius:4px;font-family:var(--font-num);font-size:13px}
.mini .ctrl{display:none}.mini .scope{width:240px}
`,
  lumen: `
.side{background:var(--side)}
.logo{border-radius:12px}
.av{border-radius:30%}
.av.lg{border-radius:28px}
.row.on{background:var(--surf);box-shadow:var(--shadow)}
.tile{background:var(--surf);box-shadow:var(--shadow);border-color:transparent}
.tile.speaking{outline:3px solid var(--ok);outline-offset:-3px}
.grid{grid-template-columns:2fr 1fr;grid-template-rows:1fr 1fr}
.tile.screen{grid-row:1/3;grid-column:1;order:-1}
.grid .tile:nth-child(4){display:grid}
.grid{grid-template-areas:"s a" "s b" "s c";grid-template-rows:repeat(3,minmax(0,1fr))}
.tile.screen{grid-area:s}
.live-stage .tile:not(.screen) .av.lg{width:64px;height:64px;font-size:19px;border-radius:20px}
.ctrl{margin:0 auto 14px;padding:8px;background:var(--surf);border-radius:var(--r-lg);box-shadow:var(--shadow-lg);gap:6px}
.cg{border:0;background:transparent;padding:0}
.cb{flex-direction:column;gap:4px;min-height:54px;font-size:11px;padding:6px 12px;border-radius:12px}
.cb .hint{display:none}
.cb.act{background:var(--acc-soft);color:var(--acc)}
.cb.act .i{fill:color-mix(in srgb,var(--acc) 18%,transparent)}
.cb.hang{flex-direction:column;border-radius:12px}
.volg{flex-direction:row}
.np{background:var(--surf);box-shadow:var(--shadow);border-color:transparent}
.btn.pri{box-shadow:0 1px 2px rgba(45,85,240,.3),0 6px 16px rgba(45,85,240,.22)}
.rings{position:relative;width:180px;height:180px;display:grid;place-items:center}
.rings i{position:absolute;inset:40px;border-radius:40px;border:2px solid var(--acc);opacity:0;animation:ring 2.4s ease-out infinite}
.rings i:nth-child(2){animation-delay:.8s}.rings i:nth-child(3){animation-delay:1.6s}
@keyframes ring{0%{transform:scale(.9);opacity:.7}100%{transform:scale(2);opacity:0}}
.seats{display:flex;gap:12px;align-items:center;margin-bottom:6px}
.seat{width:88px;height:88px;border-radius:28px;border:2px dashed color-mix(in srgb,var(--ink3) 60%,transparent);display:grid;place-items:center;color:var(--ink3)}
.pl,.mini{box-shadow:var(--shadow);border-color:transparent}
.pl-now{background:var(--raise);border-color:transparent}
.mini .seat{width:56px;height:56px;border-radius:18px}.mini .rings{width:130px;height:130px}.mini .rings i{inset:37px;border-radius:18px}
.mini .ctrl{display:none}
.mini .grid{grid-template-columns:2fr 1fr}
.night{margin-top:24px}
.night .app{height:420px}
`,
  mixtape: `
body{background:radial-gradient(circle,rgba(255,255,255,.045) 1px,transparent 1.3px) 0 0/10px 10px,var(--bg)}
h1,h2,.ill h4,.spec .big,.tt b{font-family:var(--font-h);text-transform:uppercase;font-weight:400;letter-spacing:.01em}
h1{font-size:clamp(52px,8vw,96px);line-height:.92}
.one{display:inline-block;background:var(--acc);color:var(--on-acc);padding:3px 12px;transform:rotate(-1.5deg);box-shadow:4px 4px 0 var(--live)}
.nav a[aria-current]{border-radius:0;clip-path:polygon(8px 0,100% 0,calc(100% - 8px) 100%,0 100%);padding-inline:18px}
.frame{border-radius:0;border:2px solid #000;box-shadow:10px 10px 0 var(--acc)}
.side{border-inline-end:2px solid #000}
.logo{border-radius:0;clip-path:polygon(0 0,100% 0,100% 72%,72% 100%,0 100%)}
.sec{font-family:var(--font-h);text-transform:uppercase;font-weight:400;font-size:14px;letter-spacing:.04em;color:var(--ink2)}
.row{border-radius:0}
.row.on{background:var(--acc);color:var(--on-acc);clip-path:polygon(0 0,100% 0,calc(100% - 10px) 100%,0 100%)}
.row.on .i{color:var(--on-acc)}.row.on .tag.live{background:var(--on-acc);color:var(--acc)}
.cnt,.tag,.st{border-radius:0;font-family:var(--font-num);font-weight:500}
.cnt.hot{background:var(--live);color:#140208}
.mini-live{border-radius:0;background:var(--live);color:#140208}
.av{border-radius:0;border:0;background:var(--c);color:#0c0c0e;clip-path:polygon(0 0,100% 0,100% 74%,74% 100%,0 100%)}
.speaking .av.xs,.speaking-soft .av.xs{box-shadow:none}
.top{border-bottom:2px solid #000;background:var(--side)}
.np{display:none}
.tt .i{color:var(--acc)}.tt b{font-size:22px}
.deck{display:flex;align-items:center;gap:16px;padding:10px 18px;background:var(--acc);color:var(--on-acc);border-bottom:2px solid #000}
.cass{width:58px;height:38px;border:3px solid #0c0c0e;display:flex;gap:10px;align-items:center;justify-content:center;flex:none}
.cass i{width:14px;height:14px;border-radius:50%;border:3px dashed #0c0c0e;animation:spin 2.2s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.dk-t{display:flex;flex-direction:column;line-height:1.15;flex:none}
.dk-t small{font-size:11px;font-weight:700}
.dk-t b{font-family:var(--font-h);font-weight:400;font-size:22px;text-transform:uppercase;letter-spacing:.02em}
.dk-t span{font-size:12px;font-weight:600}
.eq{flex:1;display:flex;align-items:center;gap:3px;height:34px}
.eq i{flex:1;height:var(--h);background:#0c0c0e;transform-origin:center;animation:eq .7s ease-in-out var(--d) infinite alternate}
.eq i:nth-child(-n+13){opacity:1}.eq i:nth-child(n+14){opacity:.35}
@keyframes eq{to{transform:scaleY(.4)}}
.dk-time{font-size:13px;font-weight:500}
.deck .ib{color:#0c0c0e}.deck .ib:hover{background:rgba(0,0,0,.12);color:#000}
.tile{border-radius:0;border:2px solid #000;background:radial-gradient(circle,rgba(255,255,255,.07) 1.2px,transparent 1.5px) 0 0/8px 8px,var(--surf);clip-path:polygon(0 0,100% 0,100% calc(100% - 20px),calc(100% - 20px) 100%,0 100%)}
.tile.speaking{outline:0;box-shadow:inset 0 0 0 4px var(--acc)}
.nm{background:var(--ink);color:var(--bg);border-radius:0;transform:skewX(-10deg);font-family:var(--font-h);text-transform:uppercase;font-weight:400;letter-spacing:.04em;font-size:14px;backdrop-filter:none}
.speaking .nm{background:var(--acc);color:var(--on-acc)}
.nm .i{color:#b3200f}
.onair{border-radius:0;background:var(--live);color:#140208;transform:rotate(-4deg);font-family:var(--font-h);font-weight:400;letter-spacing:.06em;font-size:14px;box-shadow:3px 3px 0 #000;top:14px;left:14px}
.share{background:repeating-linear-gradient(-45deg,rgba(228,255,26,.06) 0 14px,transparent 14px 28px),var(--raise)}
.q{font-family:var(--font-num)}
.ctrl{background:var(--side);border-top:2px solid #000;width:auto;max-width:none;padding:12px 16px;gap:14px}
.cg{border-radius:0;border:2px solid #000;background:var(--bg);transform:skewX(-10deg);box-shadow:3px 3px 0 #000}
.cg>*{transform:skewX(10deg)}
.cb{border-radius:0;font-family:var(--font-h);text-transform:uppercase;font-weight:400;letter-spacing:.04em;font-size:15px;color:var(--ink2);padding:0 10px}
.cb .hint{display:none}
.cb.act{background:var(--acc);color:var(--on-acc)}
.cb.hang{border-radius:0;transform:skewX(-10deg);box-shadow:4px 4px 0 #000;border:2px solid #000}
.cb.hang>*{transform:skewX(10deg)}
.rng{border-radius:0;height:6px}.rng i::after{border-radius:0;width:8px;height:18px;top:-6px;right:-4px;background:var(--acc);outline:2px solid #000}
.btn{border-radius:0;border:2px solid #000;font-family:var(--font-h);text-transform:uppercase;font-weight:400;letter-spacing:.04em;font-size:15px;box-shadow:3px 3px 0 #000;transition:transform .08s,box-shadow .08s}
.btn.pri{box-shadow:4px 4px 0 var(--live)}
.btn:active{transform:translate(3px,3px);box-shadow:0 0 0 #000}
.btn.focus,.btn:focus-visible{outline:3px solid var(--ok);outline-offset:4px}
.track{border-radius:0;border:2px solid #000;width:44px;height:24px}.knob{border-radius:0}
.sw input:checked+.track{background:var(--acc)}
.seg,.inp{border-radius:0;border:2px solid #000}.seg button{border-radius:0;font-family:var(--font-h);text-transform:uppercase;font-weight:400;letter-spacing:.04em;font-size:14px}
.inp kbd{border-radius:0;background:var(--acc);color:var(--on-acc);border:0}
.pl,.mini,.card{border-radius:0;border:2px solid #000;box-shadow:8px 8px 0 #000}
.pl-head{background:var(--side);border-bottom:2px solid #000}
.pl-now{border-radius:0;border:2px solid #000;background:var(--surf)}
.cover{width:72px;height:72px;border-radius:50%;background:radial-gradient(circle,#0c0c0e 0 6%,var(--live) 7% 26%,#000 27% 30%,transparent 31%),repeating-radial-gradient(circle,#111 0 2px,#1d1d1d 2px 4px);animation:spin 5s linear infinite}
.bar{border-radius:0;height:16px;background:repeating-linear-gradient(90deg,var(--raise) 0 3px,transparent 3px 5px)}
.bar i{border-radius:0;background:repeating-linear-gradient(90deg,var(--acc) 0 3px,transparent 3px 5px)}
.q li .qn{font-family:var(--font-h);font-size:20px;color:var(--acc);width:24px}
.pl-empty{border:2px dashed var(--acc);border-radius:0;color:var(--ink2)}
.swc,.icons span,.shadows div{border-radius:0}
.radii div{border-radius:0!important;clip-path:polygon(0 0,100% 0,100% 72%,80% 100%,0 100%)}
.shadows div{border:2px solid #000}
.icons span.on{background:var(--acc)}
.pick{border-radius:0;border:2px solid #000;transform:rotate(-.6deg);box-shadow:6px 6px 0 #000}
.reel{animation:spin 1.6s linear infinite}
.acts{display:flex;gap:12px;flex-wrap:wrap;justify-content:center}
.mini .deck{display:none}.mini .ctrl{display:none}
.mini .tile{clip-path:polygon(0 0,100% 0,100% calc(100% - 12px),calc(100% - 12px) 100%,0 100%)}
.mini .acts .btn{font-size:13px;padding:0 10px}
.mini .ill>svg{width:170px}
`,
};

/* ---------- página por tema ---------- */
function page(t, idx) {
  const vars = varsCss(t.v);
  const shadow =
    t.id === 'fogata'
      ? '--shadow:0 10px 30px rgba(10,5,0,.45);--shadow-lg:0 24px 60px rgba(10,5,0,.6)'
      : t.id === 'frecuencia'
        ? '--shadow:none;--shadow-lg:none'
        : t.id === 'mixtape'
          ? '--shadow:5px 5px 0 #000;--shadow-lg:10px 10px 0 #000'
          : '--shadow:0 1px 2px rgba(20,22,30,.06),0 6px 20px rgba(20,22,30,.07);--shadow-lg:0 2px 4px rgba(20,22,30,.06),0 18px 44px rgba(20,22,30,.12)';
  const [rs, rm, rl] = t.radii;
  const nav = `<nav class="nav" aria-label="Propuestas"><span>Rediseño · Discord 2</span><a href="index.html">Comparar</a>${themes.map((x) => `<a href="${x.id}.html"${x.id === t.id ? ' aria-current="page"' : ''}>${idx + 1 === themes.indexOf(x) + 1 ? '' : ''}${x.name}</a>`).join('')}</nav>`;
  const app = (state) => `<div class="app">${sidebar(t)}<div class="main">${topbar(t, state)}${t.id === 'mixtape' ? deck(t) : ''}${stage(t, state)}${controls(t)}</div></div>`;
  const nightBlock = t.night
    ? `<div class="night" style="${varsCss(t.night)};--shadow:0 0 0 1px rgba(255,255,255,.07);--shadow-lg:0 0 0 1px rgba(255,255,255,.08),0 20px 50px rgba(0,0,0,.5)"><h3>Lumen de noche</h3><p class="note">La misma lógica con fondos grafito y un cobalto más claro. Se elige en Ajustes o sigue al sistema (<code>prefers-color-scheme</code>).</p><div class="frame">${app('participants')}</div><table>${contrastTable(t.night)}</table></div>`
    : '';
  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t.name} · Rediseño Discord 2</title>
<meta name="claude:search" content="Maqueta de la propuesta visual “${t.name}” para el rediseño de una app de voz y playlist compartida estilo servidores. Muestra la paleta con contraste verificado, la tipografía, los componentes, la barra lateral, el escenario de voz en sus estados vacío, conectando y con participantes, la playlist y la barra de controles.">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?${t.fonts}&display=swap" rel="stylesheet">
<style>
/* VOICE: propuesta de diseño, concreta y comparable
   IDEA: ${t.one}
   PICTURE: la propia app maquetada a tamaño real
   COLOUR and TYPE: paleta propia de la dirección, contraste AA verificado
   LAYOUT: maqueta grande, estados, playlist y sistema de diseño */
:root{color-scheme:${t.id === 'lumen' ? 'light' : 'dark'};${vars};--font:${t.font};--font-h:${t.fontH};--font-num:${t.fontNum};--r-sm:${rs};--r-md:${rm};--r-lg:${rl};--stroke:${t.stroke};--cap:${t.cap};${shadow}}
${baseCss}
${themeCss[t.id]}
</style></head><body>
${nav}
<header class="band"><p class="one">Propuesta ${idx + 1} de ${themes.length} · ${t.one}</p><h1>${t.name}</h1><p class="lead">${t.concept}</p></header>
<section class="band" style="padding-top:0"><div class="frame">${app('participants')}</div><p class="cap">En llamada: cuatro personas, una comparte pantalla y dos hablan (anillo de “hablando”). La barra lateral mantiene la estructura de servidor, canales y salas.</p>${nightBlock}</section>
<section class="band"><h2>El escenario de voz en sus tres estados</h2><p class="note">Se acabaron las pantallas grises: cada estado tiene ilustración, texto que explica qué pasa y una acción clara. Las animaciones se paran con <code>prefers-reduced-motion</code>.</p>
<div class="states">${['empty', 'connecting', 'participants']
    .map((s) => `<div><div class="mini">${topbar(t, s)}${stage(t, s)}</div><p class="cap">${s === 'empty' ? 'Sala vacía' : s === 'connecting' ? 'Conectando a LiveKit' : 'Con participantes'}</p></div>`)
    .join('')}</div></section>
<section class="band"><h2>Playlist: cabecera, búsqueda y cola</h2><p class="note">El checkbox nativo de “Modo solo audio” pasa a ser un interruptor, y los botones sueltos de la cabecera se agrupan en un control segmentado. La búsqueda tiene atajo de teclado (<kbd>/</kbd>) y la cola vacía da una pista de qué hacer.</p>${playlist(t)}</section>
<section class="band"><h2>Sistema de diseño</h2>
<div class="sys">
<div class="card"><h3>Paleta y contraste</h3><div class="swatches">${t.sw.map(([k, n]) => `<div class="swc"><i style="background:${t.v[k]}"></i><span><b>${n}</b>${t.v[k]}</span></div>`).join('')}</div><table>${contrastTable(t.v)}</table></div>
<div class="card spec"><h3>Tipografía</h3><p class="big">Sala principal</p><p class="md">Playlist sincronizada · 230 canciones</p><p>Texto de cuerpo a 15–16 px para el chat y las descripciones. Las etiquetas van en minúscula normal, sin mayúsculas espaciadas.</p><p class="num" style="color:var(--ink)">1080p · 60 fps · 32 ms · 3:41</p><p class="note">${t.typeNote}</p></div>
<div class="card"><h3>Radios y sombras</h3><div class="radii"><div style="border-radius:${rs}">${rs}</div><div style="border-radius:${rm}">${rm}</div><div style="border-radius:${rl}">${rl}</div><div style="border-radius:${t.radii[3]};width:110px">${t.radii[3]}</div></div><div class="shadows"><div style="box-shadow:var(--shadow)">reposo</div><div style="box-shadow:var(--shadow-lg)">elevada</div></div><p class="note">${t.radiiNote} ${t.shadowNote}</p></div>
<div class="card"><h3>Iconos</h3><div class="icons">${['mic', 'head', 'cam', 'screen', 'smile', 'vol', 'music', 'globe', 'hash', 'search', 'sliders', 'users'].map((n, k) => `<span class="${k === 0 ? 'on' : ''}">${ico(n, 20)}</span>`).join('')}</div><p class="note">${t.iconNote}</p></div>
<div class="card" style="grid-column:1/-1"><h3>Componentes base</h3>${components(t)}</div>
</div>
<div class="pick"><b>¿Te quedas con ${t.name}?</b> Dímelo en el chat, o pide una mezcla (por ejemplo: “la paleta de ${t.name} con el dock de Lumen”).</div>
</section>
</body></html>`;
}

/* ---------- índice comparativo ---------- */
function index() {
  const cards = themes
    .map((t, k) => {
      const v = t.v;
      return `<a class="pc" href="${t.id}.html" style="--b:${v.bg};--s:${v.side};--su:${v.surf};--i:${v.ink};--i2:${v.ink2};--a:${v.acc};--oa:${v.onAcc};--ok:${v.ok};--d:${v.danger};--r:${t.radii[2]};--f:${t.font}">
  <div class="mock"><div class="ms"><i style="background:var(--a)"></i><i></i><i></i><i class="on"></i><i></i></div><div class="mm"><div class="mt">${[0, 1, 2, 3].map((j) => `<span style="--c:${t.avatars[j]}"></span>`).join('')}</div><div class="mc"><b></b><b class="on"></b><b></b><b class="d"></b></div></div></div>
  <div class="tx"><small>Propuesta ${k + 1}</small><h2>${t.name}</h2><p>${t.one}.</p><span class="chips">${t.sw.slice(0, 8).map(([key]) => `<i style="background:${v[key]}"></i>`).join('')}</span><span class="go">Ver maqueta completa →</span></div></a>`;
    })
    .join('');
  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Rediseño Discord 2</title>
<meta name="claude:search" content="Comparativa de cuatro direcciones visuales para el rediseño de una app de voz, playlist y navegador compartido estilo servidores: Fogata (cálida), Frecuencia (técnica, de estudio de radio) Lumen (clara, con modo noche) y Mixtape (urbana y centrada en la música). Cada tarjeta enlaza a su maqueta completa.">
<link href="https://fonts.googleapis.com/css2?family=Rubik:wght@500;700&family=Space+Grotesk:wght@500;700&family=Plus+Jakarta+Sans:wght@500;700;800&family=Anton&family=Archivo:wght@500;700&display=swap" rel="stylesheet">
<style>
/* VOICE: elección entre tres caminos, clara y directa
   IDEA: tres muestras de material puestas una junto a otra
   PICTURE: una miniatura de la app en cada dirección
   COLOUR and TYPE: neutro, para que mande el color de cada propuesta
   LAYOUT: tres columnas que se apilan en el móvil */
:root{color-scheme:light dark;--bg:light-dark(#f2f1ee,#121214);--ink:light-dark(#18181b,#f1f1f3);--ink2:light-dark(#4b4b55,#b6b6c0);--line:light-dark(rgba(0,0,0,.1),rgba(255,255,255,.1))}
:root[data-theme=light]{color-scheme:light}:root[data-theme=dark]{color-scheme:dark}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 'Plus Jakarta Sans',system-ui,sans-serif;overflow-x:clip}
.band{padding:clamp(28px,4vw,64px) max(5vw,16px);max-width:1320px;margin:0 auto}
h1{font:800 clamp(34px,5vw,52px)/1.05 'Plus Jakarta Sans',sans-serif;margin:0 0 10px;text-wrap:balance}
.lead{color:var(--ink2);max-width:68ch;margin:0;font-size:17px}
.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:20px;margin-top:28px}
@media(max-width:1180px){.grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
.pc{display:flex;flex-direction:column;text-decoration:none;color:var(--i);background:var(--b);border-radius:var(--r);overflow:hidden;border:1px solid var(--line);font-family:var(--f);transition:transform .2s}
.pc:hover{transform:translateY(-3px)}.pc:focus-visible{outline:3px solid var(--a);outline-offset:3px}
.mock{display:grid;grid-template-columns:30% 1fr;height:220px;margin:14px 14px 0;border-radius:calc(var(--r) * .6);overflow:hidden;border:1px solid rgba(127,127,127,.18)}
.ms{background:var(--s);padding:12px 10px;display:flex;flex-direction:column;gap:8px}
.ms i{height:9px;border-radius:5px;background:var(--su)}.ms i:first-child{width:28px;height:28px;border-radius:30%;margin-bottom:6px}.ms i.on{background:var(--a);opacity:.45}
.mm{display:flex;flex-direction:column;padding:12px;gap:10px}
.mt{flex:1;display:grid;grid-template-columns:1fr 1fr;gap:8px}
.mt span{background:var(--su);border-radius:calc(var(--r) * .45);position:relative}
.mt span::after{content:"";position:absolute;left:50%;top:50%;width:26px;height:26px;margin:-13px;border-radius:50%;background:var(--c);opacity:.8}
.mt span:first-child{box-shadow:inset 0 0 0 2px var(--ok)}
.mc{display:flex;gap:6px;justify-content:center}.mc b{width:26px;height:18px;border-radius:6px;background:var(--su)}.mc b.on{background:var(--a)}.mc b.d{background:var(--d);width:34px}
.tx{padding:18px 20px 22px;display:flex;flex-direction:column;gap:6px;flex:1}
.tx small{color:var(--i2);font-size:13px}.tx h2{margin:0;font-size:28px;line-height:1.1}.tx p{margin:0;color:var(--i2)}
.chips{display:flex;gap:5px;margin:8px 0}.chips i{width:20px;height:20px;border-radius:50%;border:1px solid rgba(127,127,127,.3)}
.go{margin-top:auto;font-weight:700;color:var(--a)}
ul{color:var(--ink2);max-width:72ch;padding-inline-start:1.2em}
@media(max-width:900px){.grid{grid-template-columns:minmax(0,1fr)}}
@media(prefers-reduced-motion:reduce){.pc{transition:none}}
</style></head><body>
<header class="band"><h1>Cuatro caminos para la nueva cara de Discord 2</h1><p class="lead">Las cuatro mantienen la estructura de servidor, canales de texto y salas de voz. Cambia la personalidad: el color, la forma, la tipografía y cómo se sienten los estados vacíos y de carga. Abre cada una para ver la maqueta completa, los estados del escenario, la playlist y su sistema de diseño con el contraste verificado.</p>
<div class="grid">${cards}</div></header>
<section class="band" style="padding-top:0"><h2>Qué se hará igual elijas la que elijas</h2><ul>
<li>Tokens CSS (variables) para color, tipografía, radios, sombras y movimiento, y componentes base: botón, interruptor, input, badge, tarjeta y modal.</li>
<li>Estados vacíos y de carga ilustrados: conectando, sala vacía, playlist vacía, Neko cargando y chat sin mensajes.</li>
<li>Foco visible en todo, contraste AA, animaciones que respetan <code>prefers-reduced-motion</code> y una disposición que se adapta a ventanas estrechas (la barra lateral se pliega).</li>
<li>Se mantienen Lucide (ya está instalado) y las funciones actuales: voz, playlist, Neko, stickers, reacciones y chat.</li></ul>
<p class="lead">Puedes elegir una o mezclar, por ejemplo: “la paleta de Fogata con el dock con etiquetas de Lumen”.</p></section>
</body></html>`;
}

writeFileSync(join(OUT, 'index.html'), index());
themes.forEach((t, k) => writeFileSync(join(OUT, `${t.id}.html`), page(t, k)));
for (const t of themes) {
  for (const set of [t.v, t.night].filter(Boolean)) {
    for (const [a, b, l] of PAIRS) {
      const r = ratio(set[a], set[b]);
      if (r < 4.5) console.log(`FALLA ${t.id}${set === t.night ? ' (noche)' : ''}: ${l} ${r.toFixed(2)}`);
    }
  }
}
console.log('ok');
