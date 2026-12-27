'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  parsear,
  filtrar,
  agregar,
  formatear,
  parsearFecha,
  formatearFecha,
} = require('../resumen-diagnostico.js');

const SCRIPT = path.join(__dirname, '..', 'resumen-diagnostico.js');

function linea(obj) {
  return JSON.stringify(obj);
}

/** Construye un conjunto realista que cubre las secciones (a)-(j). */
function datosCompletos() {
  const base = new Date(2026, 11, 26, 18, 0, 0, 0).getTime(); // 2026-12-26 18:00:00 local
  const min = (m, s = 0) => base + m * 60_000 + s * 1000;
  const cliWin = { platform: 'desktop-windows', version: '2.16.0', os: 'Windows 10/11' };
  const cliWeb = { platform: 'web', version: '2.16.0', os: 'Linux' };
  const cliAnd = { platform: 'android', version: '2.15.2', os: 'Android 14' };
  const cliSrv = { platform: 'servidor', version: null, os: null };

  const eventos = [
    // b) Sesiones, entradas a voz, fallos, caídas, reconexiones
    { t: min(0), lvl: 'info', area: 'app', ev: 'session_start', u: 1, cli: cliWin },
    { t: min(0, 5), lvl: 'info', area: 'voz', ev: 'joined', d: { mode: 'nativo', ms: 600 }, u: 1, cli: cliWin },
    { t: min(1), lvl: 'info', area: 'voz', ev: 'joined', d: { mode: 'nativo', ms: 1000, retry: true }, u: 1, cli: cliWin },
    { t: min(1, 10), lvl: 'error', area: 'voz', ev: 'join_failed', d: { err: 'Timeout al conectar' }, u: 1, cli: cliWin },
    { t: min(1, 20), lvl: 'error', area: 'voz', ev: 'join_failed', d: { err: 'Timeout al conectar' }, u: 1, cli: cliWin },
    { t: min(1, 30), lvl: 'error', area: 'voz', ev: 'join_failed', d: { err: 'Token expirado' }, u: 1, cli: cliWin },
    { t: min(1, 40), lvl: 'error', area: 'voz', ev: 'join_failed', d: { err: 'Sin red' }, u: 1, cli: cliWin },
    { t: min(1, 50), lvl: 'error', area: 'voz', ev: 'join_failed', d: { err: 'Cuarto error menos frecuente' }, u: 1, cli: cliWin },
    { t: min(2), lvl: 'warn', area: 'voz', ev: 'room_disconnected', d: { reason: 'SIGNAL_CLOSE' }, u: 1, cli: cliWin },
    { t: min(2, 10), lvl: 'warn', area: 'voz', ev: 'room_disconnected', d: { reason: 'SIGNAL_CLOSE' }, u: 1, cli: cliWin },
    { t: min(2, 20), lvl: 'warn', area: 'voz', ev: 'native_session_ended', d: { previous: 'connected' }, u: 1, cli: cliWin },
    { t: min(2, 30), lvl: 'error', area: 'voz', ev: 'native_engine_lost', u: 1, cli: cliWin },
    { t: min(2, 40), lvl: 'warn', area: 'conexion', ev: 'ws_closed', d: { code: 1006, wasOpen: true }, u: 1, cli: cliWin },
    // ws_closed con wasOpen:false NO debe contar como caída
    { t: min(2, 45), lvl: 'info', area: 'conexion', ev: 'ws_closed', d: { code: 1006, wasOpen: false }, u: 1, cli: cliWin },
    { t: min(3), lvl: 'info', area: 'conexion', ev: 'ws_reconnected', d: { attempts: 2, offlineMs: 4200 }, u: 1, cli: cliWin },
    { t: min(3, 5), lvl: 'warn', area: 'voz', ev: 'native_resync', d: { connected: true }, u: 1, cli: cliWin },

    { t: min(0, 10), lvl: 'info', area: 'app', ev: 'session_start', u: 2, cli: cliWeb },
    { t: min(0, 20), lvl: 'info', area: 'voz', ev: 'joined', d: { mode: 'navegador', ms: 420 }, u: 2, cli: cliWeb },

    // c) Calidad de llamada (native_audio_in, native_transport, call_stats, ice_route)
    { t: min(4), lvl: 'info', area: 'voz', ev: 'native_transport', d: { rttMs: 40, outKbpsAvail: 3000, localType: 'srflx', remoteType: 'host', proto: 'udp', micKbps: 48, micLossPct: 0, micJitterMs: 3 }, u: 1, cli: cliWin },
    { t: min(4, 30), lvl: 'warn', area: 'voz', ev: 'native_transport', d: { rttMs: 450, outKbpsAvail: 900, localType: 'srflx', remoteType: 'host', proto: 'udp' }, u: 1, cli: cliWin },
    { t: min(5), lvl: 'info', area: 'voz', ev: 'native_audio_in', d: { peer: 'u2', lossPct: 1.0, jitterMs: 8, concealedPct: 2.0, bufferMs: 40, targetMs: 30, accelPct: 0, decelPct: 0 }, u: 1, cli: cliWin },
    { t: min(5, 30), lvl: 'warn', area: 'voz', ev: 'native_audio_in', d: { peer: 'u2', lossPct: 12.5, jitterMs: 35, concealedPct: 18.0, bufferMs: 90, targetMs: 60, accelPct: 1, decelPct: 4 }, u: 1, cli: cliWin },

    { t: min(4), lvl: 'info', area: 'voz', ev: 'ice_route', d: { localType: 'relay', remoteType: 'host', proto: 'tcp', rttMs: 80 }, u: 2, cli: cliWeb },
    { t: min(4, 30), lvl: 'info', area: 'voz', ev: 'call_stats', d: { inLossPct: 0.5, rttMs: 60, jitterMaxMs: 12, concealedPct: 1.0, peers: 2 }, u: 2, cli: cliWeb },
    { t: min(5, 10), lvl: 'warn', area: 'voz', ev: 'call_stats', d: { inLossPct: 7.5, rttMs: 520, jitterMaxMs: 48, concealedPct: 14.0, peers: 2 }, u: 2, cli: cliWeb },
    { t: min(8), lvl: 'info', area: 'voz', ev: 'call_stats', d: { inLossPct: 0.2, rttMs: 55, jitterMaxMs: 9, concealedPct: 0.5, peers: 2 }, u: 2, cli: cliWeb },

    // d) Micrófono y audio del equipo
    { t: min(5), lvl: 'warn', area: 'audio', ev: 'native_audio_io', d: { kind: 'input', xruns: 4, lostMs: 80, maxGapMs: 25, underruns: 1 }, u: 1, cli: cliWin },
    { t: min(5, 30), lvl: 'warn', area: 'audio', ev: 'native_audio_io', d: { kind: 'output', xruns: 2, lostMs: 40, maxGapMs: 30, underruns: 3 }, u: 1, cli: cliWin },
    { t: min(5, 15), lvl: 'info', area: 'audio', ev: 'mic_level', d: { avgDb: -22, peakDb: -4, clipPct: 0.2, speakingPct: 40, ns: true, aec: true, agc: true }, u: 1, cli: cliWin },
    { t: min(5, 45), lvl: 'info', area: 'audio', ev: 'mic_level', d: { avgDb: -18, peakDb: -1, clipPct: 1.8, speakingPct: 60, ns: true, aec: true, agc: true }, u: 1, cli: cliWin },
    { t: min(6), lvl: 'warn', area: 'audio', ev: 'mic_start_failed', d: { err: 'NotAllowedError' }, u: 2, cli: cliWeb },
    { t: min(6, 5), lvl: 'warn', area: 'audio', ev: 'native_device', d: { kind: 'input', state: 'lost' }, u: 1, cli: cliWin },
    { t: min(6, 10), lvl: 'info', area: 'audio', ev: 'native_device', d: { kind: 'input', state: 'reopened' }, u: 1, cli: cliWin },
    { t: min(6, 15), lvl: 'warn', area: 'audio', ev: 'native_device', d: { kind: 'output', state: 'unavailable' }, u: 1, cli: cliWin },

    // e) Pantalla compartida
    { t: min(6), lvl: 'info', area: 'pantalla', ev: 'share_started', d: { mode: 'nativo' }, u: 1, cli: cliWin },
    { t: min(6, 10), lvl: 'error', area: 'pantalla', ev: 'share_failed', d: { mode: 'nativo', err: 'sin permisos' }, u: 1, cli: cliWin },
    { t: min(6, 20), lvl: 'info', area: 'pantalla', ev: 'share_cancelled', d: { mode: 'navegador' }, u: 2, cli: cliWeb },
    { t: min(6, 25), lvl: 'warn', area: 'pantalla', ev: 'encoder_fallback', d: { from: 'nvenc', to: 'openh264', reason: 'init_failed' }, u: 1, cli: cliWin },
    { t: min(6, 30), lvl: 'info', area: 'pantalla', ev: 'native_share_stats', d: { res: '1920x1080', captureFps: 60, encodedFps: 58, sentFps: 55, kbps: 4200, targetKbps: 5000, bweKbps: 4300, rttMs: 42, sfuLossPct: 0.4, limitedBy: 'bandwidth', encoder: 'openh264', hardware: false, qp: 28, nacks: 3, plis: 1 }, u: 1, cli: cliWin },
    { t: min(7), lvl: 'info', area: 'pantalla', ev: 'native_share_stats', d: { res: '1920x1080', captureFps: 60, encodedFps: 50, sentFps: 45, kbps: 3800, targetKbps: 5000, bweKbps: 3900, rttMs: 55, sfuLossPct: 1.2, limitedBy: 'bandwidth', encoder: 'openh264', hardware: false, qp: 31, nacks: 5, plis: 2 }, u: 1, cli: cliWin },
    { t: min(6, 35), lvl: 'info', area: 'pantalla', ev: 'watch_stats', d: { inVideoFps: 30, inVideoHeight: 1080, inVideoKbps: 3600, freezes: 2, inLossPct: 0.8 }, u: 2, cli: cliWeb },
    { t: min(7, 5), lvl: 'info', area: 'pantalla', ev: 'watch_stats', d: { inVideoFps: 26, inVideoHeight: 1080, inVideoKbps: 3200, freezes: 1, inLossPct: 1.4 }, u: 2, cli: cliWeb },

    // f) Actualizaciones
    { t: min(7), lvl: 'info', area: 'actualizacion', ev: 'update_downloaded', d: { to: '2.16.0', secs: 12, differential: true }, u: 1, cli: cliWin },
    { t: min(7, 10), lvl: 'info', area: 'actualizacion', ev: 'update_downloaded', d: { to: '2.16.0', secs: 48, differential: false }, u: 3, cli: cliAnd },
    { t: min(7, 12), lvl: 'warn', area: 'actualizacion', ev: 'differential_failed', d: { to: '2.16.0', reason: '404 blockmap' }, u: 3, cli: cliAnd },
    { t: min(7, 15), lvl: 'error', area: 'actualizacion', ev: 'update_error', d: { msg: 'net::ERR_CONNECTION_TIMED_OUT', downloading: true }, u: 3, cli: cliAnd },

    // g) Reportes de usuarios (uno cerca de min(5,30) de u1 y otro fuera de ±60 s de u2)
    { t: min(5, 42), lvl: 'warn', area: 'voz', ev: 'user_report', d: { cats: 'cortes,eco' }, u: 1, cli: cliWin },
    { t: min(12), lvl: 'warn', area: 'voz', ev: 'user_report', d: { cats: 'robot' }, u: 2, cli: cliWeb },

    // h) Servidor (LiveKit webhooks)
    { t: min(8), lvl: 'info', area: 'servidor', ev: 'participant_joined', u: 1, cli: cliSrv },
    { t: min(9), lvl: 'info', area: 'servidor', ev: 'participant_left', d: { reason: 'CLIENT_INITIATED', secs: 300 }, u: 1, cli: cliSrv },
    { t: min(9, 10), lvl: 'warn', area: 'servidor', ev: 'participant_left', d: { reason: 'SIGNAL_CLOSE', secs: 120 }, u: 2, cli: cliSrv },
    { t: min(9, 20), lvl: 'warn', area: 'servidor', ev: 'participant_connection_aborted', u: 2, cli: cliSrv },
    { t: min(9, 25), lvl: 'warn', area: 'servidor', ev: 'participant_connection_aborted', u: 2, cli: cliSrv },

    // j) Errores de la app
    { t: min(10), lvl: 'error', area: 'app', ev: 'js_error', d: { err: 'TypeError: Cannot read x' }, u: 2, cli: cliWeb },
    { t: min(10, 5), lvl: 'error', area: 'app', ev: 'js_error', d: { err: 'TypeError: Cannot read x' }, u: 3, cli: cliAnd },
    { t: min(10, 10), lvl: 'error', area: 'app', ev: 'unhandled_rejection', d: { err: 'AbortError: signal aborted' }, u: 2, cli: cliWeb },
    { t: min(10, 15), lvl: 'error', area: 'voz', ev: 'native_error', d: { msg: 'Audio device busy' }, u: 1, cli: cliWin },
  ];

  return { base, eventos };
}

test('parsear ignora líneas vacías, cuenta inválidas y conserva eventos válidos', () => {
  const { eventos } = datosCompletos();
  const texto = [
    '',
    '   ',
    '{json roto',
    'null',
    '[]',
    '{"solo":"sin campos"}',
    linea(eventos[0]),
    linea(eventos[1]),
  ].join('\n');

  const res = parsear(texto);
  assert.equal(res.eventos.length, 2);
  assert.equal(res.invalidas, 4);
  assert.equal(res.eventos[0].ev, 'session_start');
  assert.equal(res.eventos[1].cli.platform, 'desktop-windows');
});

test('agregar y formatear cubren todas las secciones (a)-(j)', () => {
  const { eventos } = datosCompletos();
  const res = agregar(eventos, { invalidas: 2 });

  // a) Resumen general
  assert.equal(res.resumen.eventos, eventos.length);
  assert.equal(res.resumen.lineasInvalidas, 2);
  assert.deepEqual(res.resumen.usuarios, [1, 2, 3]);
  assert.equal(res.resumen.plataformas['desktop-windows'] > 0, true);
  assert.equal(res.resumen.versiones['2.16.0'] > 0, true);

  // b) Por usuario y plataforma
  const u1Win = res.porUsuarioPlataforma.find((x) => x.u === 1 && x.platform === 'desktop-windows');
  assert.ok(u1Win);
  assert.equal(u1Win.sesiones, 1);
  assert.equal(u1Win.entradasVoz, 2);
  assert.equal(u1Win.msEntradaMedio, 800);
  assert.equal(u1Win.fallosEntrada, 5);
  assert.equal(u1Win.topErroresEntrada.length, 3);
  assert.equal(u1Win.topErroresEntrada[0].texto, 'Timeout al conectar');
  assert.equal(u1Win.topErroresEntrada[0].n, 2);
  assert.equal(u1Win.caidas.roomDisconnected.SIGNAL_CLOSE, 2);
  assert.equal(u1Win.caidas.nativeSessionEnded, 1);
  assert.equal(u1Win.caidas.nativeEngineLost, 1);
  assert.equal(u1Win.caidas.wsClosedWasOpen, 1); // excluye wasOpen:false
  assert.equal(u1Win.caidas.total, 5);
  assert.equal(u1Win.reconexiones.ws, 1);
  assert.equal(u1Win.reconexiones.voz, 2); // retry + native_resync

  // c) Calidad de llamada
  const cal1 = res.calidadLlamada.find((x) => x.u === 1);
  assert.ok(cal1);
  assert.equal(cal1.muestras, 4);
  assert.equal(cal1.muestrasMalas, 2); // rtt 450 y loss 12.5/concealed 18
  assert.equal(cal1.pctMalas, 50);
  assert.equal(cal1.rutaIceComun, 'srflx/host/udp');
  assert.equal(cal1.perdida.p95, 12.5);
  assert.equal(cal1.rttMs.p95, 450);

  const cal2 = res.calidadLlamada.find((x) => x.u === 2);
  assert.ok(cal2);
  assert.equal(cal2.muestras, 3);
  assert.equal(cal2.muestrasMalas, 1);
  assert.equal(cal2.rutaIceComun, 'relay/host/tcp');

  // d) Micrófono y audio del equipo
  const aud1 = res.audioEquipo.find((x) => x.u === 1);
  assert.ok(aud1);
  assert.equal(aud1.xruns, 6);
  assert.equal(aud1.lostMs, 120);
  assert.equal(aud1.underruns, 4);
  assert.equal(aud1.maxGapMs, 30);
  assert.equal(aud1.micLevel.avgDbMedio, -20);
  assert.equal(aud1.micLevel.clipPctMedio, 1);
  assert.deepEqual(aud1.dispositivosAviso, { 'input:lost': 1, 'output:unavailable': 1 });

  const aud2 = res.audioEquipo.find((x) => x.u === 2);
  assert.equal(aud2.micStartFailed, 1);

  // e) Pantalla compartida
  const pan1 = res.pantallaCompartida.find((x) => x.u === 1);
  assert.equal(pan1.inicios, 1);
  assert.equal(pan1.fallos, 1);
  assert.equal(pan1.encoderFallback, 1);
  assert.equal(pan1.emision.fpsMedio, 50);
  assert.equal(pan1.emision.kbpsMedio, 4000);
  assert.equal(pan1.emision.limitedByComun, 'bandwidth');

  const pan2 = res.pantallaCompartida.find((x) => x.u === 2);
  assert.equal(pan2.cancelaciones, 1);
  assert.equal(pan2.visionado.fpsMedio, 28);
  assert.equal(pan2.visionado.kbpsMedio, 3400);
  assert.equal(pan2.visionado.freezes, 3);

  // f) Actualizaciones
  assert.equal(res.actualizaciones.descargadas.total, 2);
  assert.equal(res.actualizaciones.descargadas.diferencial, 1);
  assert.equal(res.actualizaciones.descargadas.completa, 1);
  assert.equal(res.actualizaciones.differentialFailed.total, 1);
  assert.equal(res.actualizaciones.differentialFailed.motivos[0].motivo, '404 blockmap');
  assert.equal(res.actualizaciones.errores.total, 1);

  // g) Reportes de usuarios con muestra cercana (±60 s)
  assert.equal(res.reportesUsuarios.length, 2);
  const rep1 = res.reportesUsuarios[0];
  assert.equal(rep1.u, 1);
  assert.deepEqual(rep1.categorias, ['cortes', 'eco']);
  assert.ok(rep1.cercano);
  assert.equal(rep1.cercano.ev, 'native_audio_in');
  assert.equal(rep1.cercano.deltaSec, -12);
  assert.equal(rep1.cercano.lossPct, 12.5);

  const rep2 = res.reportesUsuarios[1];
  assert.equal(rep2.u, 2);
  assert.equal(rep2.cercano, null); // la muestra más cercana está a 4 min (> 60 s)

  // h) Servidor
  assert.equal(res.servidor.eventos, 5);
  assert.equal(res.servidor.participantLeftPorMotivo.CLIENT_INITIATED.n, 1);
  assert.equal(res.servidor.participantLeftPorMotivo.SIGNAL_CLOSE.secsMedio, 120);
  assert.equal(res.servidor.connectionAbortedPorUsuario.u2, 2);

  // i) Peores momentos
  assert.ok(res.peoresMomentos.length > 0 && res.peoresMomentos.length <= 10);
  assert.equal(res.peoresMomentos[0].u, 1); // loss 12.5 + concealed 18 => puntuación más alta (4.3)
  assert.equal(res.peoresMomentos[1].u, 2); // loss 7.5 + concealed 14 + rtt 520 => 4.2

  // j) Errores de la app
  assert.equal(res.erroresApp.length, 3);
  assert.equal(res.erroresApp[0].texto, 'TypeError: Cannot read x');
  assert.equal(res.erroresApp[0].n, 2);

  // Formato de texto: contiene todas las cabeceras
  const texto = formatear(res);
  for (const cabecera of [
    '== Resumen general ==',
    '== Por usuario y plataforma ==',
    '== Calidad de llamada (mediana/p95) ==',
    '== Micrófono y audio del equipo ==',
    '== Pantalla compartida ==',
    '== Actualizaciones ==',
    '== Reportes de usuarios ==',
    '== Servidor (LiveKit) ==',
    '== 10 peores momentos ==',
    '== Errores de la app (top 10) ==',
  ]) {
    assert.ok(texto.includes(cabecera), `falta sección: ${cabecera}`);
  }
});

test('formatear omite secciones vacías', () => {
  const base = new Date(2026, 11, 26, 10, 0, 0, 0).getTime();
  const { eventos } = parsear(
    linea({ t: base, lvl: 'info', area: 'app', ev: 'session_start', u: 7, cli: { platform: 'web', version: '2.16.0', os: 'Linux' } }),
  );
  const texto = formatear(agregar(eventos));
  assert.ok(texto.includes('== Resumen general =='));
  assert.ok(texto.includes('== Por usuario y plataforma =='));
  assert.equal(texto.includes('== Calidad de llamada'), false);
  assert.equal(texto.includes('== Pantalla compartida =='), false);
  assert.equal(texto.includes('== Actualizaciones =='), false);
  assert.equal(texto.includes('== Servidor (LiveKit) =='), false);
  assert.equal(texto.includes('== Errores de la app'), false);
});

test('filtrar aplica --desde, --hasta, --usuario y --area correctamente', () => {
  const { eventos } = datosCompletos();

  const soloU2 = filtrar(eventos, { usuario: '2' });
  assert.ok(soloU2.length > 0);
  assert.ok(soloU2.every((e) => e.u === 2));

  const soloAudio = filtrar(eventos, { area: 'audio' });
  assert.ok(soloAudio.length > 0);
  assert.ok(soloAudio.every((e) => e.area === 'audio'));

  const rango = filtrar(eventos, { desde: '2026-12-26T18:05', hasta: '2026-12-26T18:06' });
  const dDesde = parsearFecha('2026-12-26T18:05', false);
  const dHasta = parsearFecha('2026-12-26T18:06', true);
  assert.ok(rango.length > 0);
  assert.ok(rango.every((e) => e.t >= dDesde && e.t <= dHasta));

  // Solo fecha en --hasta incluye todo el día local
  const diaEntero = filtrar(eventos, { desde: '2026-12-26', hasta: '2026-12-26' });
  assert.equal(diaEntero.length, eventos.length);

  // Fuera de rango devuelve vacío
  const vacio = filtrar(eventos, { desde: '2026-12-27' });
  assert.equal(vacio.length, 0);
});

test('archivo vacío no rompe ni en texto ni en --json', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-resumen-'));
  const vacio = path.join(dir, 'vacio.jsonl');
  fs.writeFileSync(vacio, '', 'utf8');

  try {
    const outTxt = execFileSync(process.execPath, [SCRIPT, vacio], { encoding: 'utf8' });
    assert.match(outTxt, /Sin eventos para resumir/);

    const outJson = execFileSync(process.execPath, [SCRIPT, '--json', vacio], { encoding: 'utf8' });
    const parsed = JSON.parse(outJson);
    assert.equal(parsed.resumen.eventos, 0);
    assert.equal(parsed.resumen.lineasInvalidas, 0);
    assert.deepEqual(parsed.peoresMomentos, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI soporta stdin, --json, filtros y archivos múltiples', () => {
  const { eventos } = datosCompletos();
  const payload = `${eventos.map(linea).join('\n')}\nlinea invalida\n`;

  // Por stdin con --json y --usuario
  const outStdin = execFileSync(process.execPath, [SCRIPT, '--json', '--usuario', '1'], {
    input: payload,
    encoding: 'utf8',
  });
  const json = JSON.parse(outStdin);
  assert.deepEqual(json.resumen.usuarios, [1]);
  assert.equal(json.resumen.lineasInvalidas, 1);
  assert.equal(json.calidadLlamada.length, 1);
  assert.equal(json.calidadLlamada[0].u, 1);

  // Por archivos múltiples
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-resumen-multi-'));
  const f1 = path.join(dir, 'a.jsonl');
  const f2 = path.join(dir, 'b.jsonl');
  fs.writeFileSync(f1, `${eventos.slice(0, 10).map(linea).join('\n')}\n`, 'utf8');
  fs.writeFileSync(f2, `${eventos.slice(10).map(linea).join('\n')}\n`, 'utf8');

  try {
    const outFiles = execFileSync(process.execPath, [SCRIPT, '--json', f1, f2], { encoding: 'utf8' });
    const parsed = JSON.parse(outFiles);
    assert.equal(parsed.resumen.eventos, eventos.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('formatearFecha usa hora local y los peores momentos se limitan a 10', () => {
  const t0 = new Date(2026, 5, 15, 9, 5, 3, 0).getTime();
  assert.equal(formatearFecha(t0), '2026-06-15 09:05:03');

  const eventos = [];
  for (let i = 0; i < 15; i += 1) {
    eventos.push({
      t: t0 + i * 30_000,
      lvl: 'warn',
      area: 'voz',
      ev: 'call_stats',
      d: { inLossPct: i + 1, rttMs: 100 + i * 30, concealedPct: i },
      u: 4,
      cli: { platform: 'web', version: '2.16.0', os: 'Linux' },
    });
  }
  const res = agregar(eventos);
  assert.equal(res.peoresMomentos.length, 10);
  assert.equal(res.peoresMomentos[0].lossPct, 15);
  assert.equal(res.peoresMomentos[9].lossPct, 6);
});
