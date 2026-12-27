#!/usr/bin/env node
'use strict';

/**
 * Resume registros de diagnóstico (JSON lines) de Concord para ver de un vistazo
 * por qué fallan o suenan mal las llamadas, transmisiones y actualizaciones.
 *
 * Uso:
 *   node scripts/resumen-diagnostico.js [opciones] [archivo1.jsonl ...]
 *   cat logs.jsonl | node scripts/resumen-diagnostico.js --desde 2026-12-26
 */

const fs = require('node:fs');

const BAD_LOSS_PCT = 5;
const BAD_RTT_MS = 400;
const BAD_CONCEALED_PCT = 10;
const REPORT_WINDOW_MS = 60_000;

const AYUDA = `Uso: node scripts/resumen-diagnostico.js [opciones] [archivos...]

Lee líneas JSON de los archivos indicados o de stdin si no se pasa ninguno.

Opciones:
  --desde AAAA-MM-DD[THH:MM]   Incluye eventos desde esa fecha/hora local
  --hasta AAAA-MM-DD[THH:MM]   Incluye eventos hasta esa fecha/hora local
  --usuario N                  Filtra por id de usuario
  --area X                     Filtra por área (voz, pantalla, audio, servidor…)
  --json                       Devuelve el resumen en JSON en vez de texto
  -h, --help                   Muestra esta ayuda
`;

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

function round(v, decimales = 1) {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const f = 10 ** decimales;
  return Math.round(v * f) / f;
}

function media(valores, decimales = 1) {
  if (!valores || valores.length === 0) return null;
  let suma = 0;
  for (const v of valores) suma += v;
  return round(suma / valores.length, decimales);
}

function percentil(valores, p, decimales = 1) {
  if (!valores || valores.length === 0) return null;
  const ordenados = [...valores].sort((a, b) => a - b);
  const n = ordenados.length;
  if (n === 1) return round(ordenados[0], decimales);
  if (p === 50) {
    const mid = Math.floor(n / 2);
    const val = n % 2 === 1 ? ordenados[mid] : (ordenados[mid - 1] + ordenados[mid]) / 2;
    return round(val, decimales);
  }
  const idx = Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1));
  return round(ordenados[idx], decimales);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatearFecha(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/**
 * Parsea AAAA-MM-DD[THH:MM[:SS]] en hora local del sistema (o con zona explícita Z/±HH:MM).
 * Con esHasta=true y solo fecha, devuelve las 23:59:59.999 locales de ese día.
 */
function parsearFecha(valor, esHasta = false) {
  if (valor === undefined || valor === null || valor === '') return null;
  if (typeof valor === 'number' && Number.isFinite(valor)) return valor;
  if (valor instanceof Date) {
    const t = valor.getTime();
    if (!Number.isFinite(t)) throw new Error(`Fecha inválida: ${valor}`);
    return t;
  }
  if (typeof valor !== 'string') throw new Error(`Fecha inválida: ${valor}`);
  const s = valor.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(s);
  if (!m) throw new Error(`Formato de fecha inválido (usa AAAA-MM-DD[THH:MM]): ${valor}`);

  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hasTime = m[4] !== undefined;
  const hour = hasTime ? Number(m[4]) : esHasta ? 23 : 0;
  const minute = hasTime ? Number(m[5]) : esHasta ? 59 : 0;
  const second = m[6] !== undefined ? Number(m[6]) : hasTime ? 0 : esHasta ? 59 : 0;
  const ms = m[7] !== undefined ? Number(m[7].padEnd(3, '0')) : hasTime ? 0 : esHasta ? 999 : 0;
  const tz = m[8];

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new Error(`Fecha fuera de rango: ${valor}`);
  }

  if (tz) {
    const parsed = Date.parse(s.includes(' ') ? s.replace(' ', 'T') : s);
    if (!Number.isFinite(parsed)) throw new Error(`Fecha inválida: ${valor}`);
    const check = new Date(Date.UTC(year, month - 1, day));
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
      throw new Error(`Fecha inexistente: ${valor}`);
    }
    return parsed;
  }

  const d = new Date(year, month - 1, day, hour, minute, second, ms);
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
    throw new Error(`Fecha inexistente: ${valor}`);
  }
  return d.getTime();
}

function compararUsuarios(a, b) {
  const na = typeof a === 'number' ? a : Number(a);
  const nb = typeof b === 'number' ? b : Number(b);
  const fa = Number.isFinite(na);
  const fb = Number.isFinite(nb);
  if (fa && fb && na !== nb) return na - nb;
  if (fa && !fb) return -1;
  if (!fa && fb) return 1;
  return String(a).localeCompare(String(b));
}

function etiquetaUsuario(u) {
  return u === null || u === undefined ? 'sin-usuario' : `u${u}`;
}

function incrementar(mapa, clave, delta = 1) {
  mapa.set(clave, (mapa.get(clave) || 0) + delta);
}

function mapaAObjeto(mapa) {
  const entradas = [...mapa.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
  const obj = {};
  for (const [k, v] of entradas) obj[k] = v;
  return obj;
}

function masFrecuente(mapa) {
  let mejorClave = null;
  let mejorN = -1;
  for (const [k, n] of mapa.entries()) {
    if (n > mejorN || (n === mejorN && (mejorClave === null || String(k).localeCompare(String(mejorClave)) < 0))) {
      mejorClave = k;
      mejorN = n;
    }
  }
  return mejorClave;
}

function topEntradas(mapa, limite, campoClave = 'texto') {
  return [...mapa.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .slice(0, limite)
    .map(([k, n]) => ({ [campoClave]: k, n }));
}

/**
 * Parsea texto JSONL (o un iterable de líneas). Ignora líneas vacías y cuenta las inválidas.
 */
function parsear(entrada) {
  const eventos = [];
  let invalidas = 0;
  const lineas = typeof entrada === 'string' ? entrada.split(/\r?\n/) : entrada || [];

  for (const bruta of lineas) {
    if (typeof bruta !== 'string') {
      invalidas += 1;
      continue;
    }
    const linea = bruta.trim();
    if (!linea) continue;

    let obj;
    try {
      obj = JSON.parse(linea);
    } catch {
      invalidas += 1;
      continue;
    }

    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      invalidas += 1;
      continue;
    }

    const area = str(obj.area);
    const ev = str(obj.ev);
    const t = num(obj.t) ?? num(obj.rt);
    if (!area || !ev || t === null) {
      invalidas += 1;
      continue;
    }

    const d = obj.d && typeof obj.d === 'object' && !Array.isArray(obj.d) ? obj.d : {};
    const cliRaw = obj.cli && typeof obj.cli === 'object' && !Array.isArray(obj.cli) ? obj.cli : {};
    const cli = {
      platform: str(cliRaw.platform) || 'desconocido',
      version: str(cliRaw.version),
      os: str(cliRaw.os),
    };
    const u = num(obj.u) !== null ? obj.u : str(obj.u);
    const lvl = str(obj.lvl) || 'info';
    const rt = num(obj.rt);

    eventos.push({ t, rt, lvl, area, ev, d, u, cli });
  }

  return { eventos, invalidas };
}

/**
 * Filtra eventos por rango temporal (--desde/--hasta), usuario (--usuario) y área (--area).
 */
function filtrar(eventos, opciones = {}) {
  const desdeMs = parsearFecha(opciones.desde, false);
  const hastaMs = parsearFecha(opciones.hasta, true);
  const usuarioFiltro =
    opciones.usuario !== undefined && opciones.usuario !== null && opciones.usuario !== ''
      ? String(opciones.usuario).trim()
      : null;
  const areasFiltro =
    opciones.area !== undefined && opciones.area !== null && String(opciones.area).trim() !== ''
      ? new Set(
          String(opciones.area)
            .split(',')
            .map((a) => a.trim())
            .filter(Boolean),
        )
      : null;

  return eventos.filter((e) => {
    if (desdeMs !== null && e.t < desdeMs) return false;
    if (hastaMs !== null && e.t > hastaMs) return false;
    if (usuarioFiltro !== null && (e.u === null || e.u === undefined || String(e.u) !== usuarioFiltro)) {
      return false;
    }
    if (areasFiltro !== null && !areasFiltro.has(e.area)) return false;
    return true;
  });
}

function extraerCalidadMuestra(e) {
  const d = e.d || {};
  if (e.ev === 'call_stats') {
    const lossPct = num(d.inLossPct) ?? num(d.lossPct);
    const rttMs = num(d.rttMs);
    const jitterMs = num(d.jitterMaxMs) ?? num(d.jitterMs);
    const concealedPct = num(d.concealedPct);
    if (lossPct === null && rttMs === null && jitterMs === null && concealedPct === null) return null;
    return { lossPct, rttMs, jitterMs, concealedPct, peer: null };
  }
  if (e.ev === 'native_audio_in') {
    const lossPct = num(d.lossPct) ?? num(d.inLossPct);
    const jitterMs = num(d.jitterMs) ?? num(d.jitterMaxMs);
    const concealedPct = num(d.concealedPct);
    if (lossPct === null && jitterMs === null && concealedPct === null) return null;
    return { lossPct, rttMs: null, jitterMs, concealedPct, peer: str(d.peer) };
  }
  if (e.ev === 'native_transport') {
    const rttMs = num(d.rttMs);
    if (rttMs === null) return null;
    return { lossPct: null, rttMs, jitterMs: null, concealedPct: null, peer: null };
  }
  return null;
}

function esMuestraMala(m) {
  return (
    (m.lossPct !== null && m.lossPct >= BAD_LOSS_PCT) ||
    (m.rttMs !== null && m.rttMs >= BAD_RTT_MS) ||
    (m.concealedPct !== null && m.concealedPct >= BAD_CONCEALED_PCT)
  );
}

function puntuacionPeorMomento(m) {
  const pLoss = m.lossPct !== null ? m.lossPct / BAD_LOSS_PCT : 0;
  const pConc = m.concealedPct !== null ? m.concealedPct / BAD_CONCEALED_PCT : 0;
  const pRtt = m.rttMs !== null ? m.rttMs / BAD_RTT_MS : 0;
  return pLoss + pConc + pRtt;
}

function extraerRutaIce(d) {
  const local = str(d.localType);
  const remote = str(d.remoteType);
  const proto = str(d.proto);
  if (!local && !remote && !proto) return null;
  return `${local || '?'}/${remote || '?'}/${proto || '?'}`;
}

/**
 * Agrega todos los eventos en las secciones (a)-(j).
 */
function agregar(eventos, meta = {}) {
  const lineasInvalidas = num(meta.invalidas) ?? 0;

  let minT = null;
  let maxT = null;
  const usuariosSet = new Set();
  const plataformas = new Map();
  const versiones = new Map();

  // b) Por usuario y plataforma
  const porUP = new Map();
  const obtenerUP = (u, platform) => {
    const clave = `${u === null ? 'null' : u}\0${platform}`;
    let st = porUP.get(clave);
    if (!st) {
      st = {
        u,
        platform,
        sesiones: 0,
        entradasVoz: 0,
        msEntrada: [],
        fallosEntrada: 0,
        erroresEntrada: new Map(),
        roomDisconnected: new Map(),
        nativeSessionEnded: 0,
        nativeEngineLost: 0,
        wsClosedWasOpen: 0,
        reconexionesWs: 0,
        reconexionesVoz: 0,
      };
      porUP.set(clave, st);
    }
    return st;
  };

  // c) Calidad de llamada por usuario
  const calidadPorU = new Map();
  const obtenerCalidad = (u) => {
    let st = calidadPorU.get(u);
    if (!st) {
      st = {
        u,
        muestras: 0,
        muestrasMalas: 0,
        perdidas: [],
        rtts: [],
        jitters: [],
        ocultados: [],
        rutasIce: new Map(),
      };
      calidadPorU.set(u, st);
    }
    return st;
  };

  // d) Micrófono y audio del equipo por usuario
  const audioPorU = new Map();
  const obtenerAudio = (u) => {
    let st = audioPorU.get(u);
    if (!st) {
      st = {
        u,
        xruns: 0,
        lostMs: 0,
        underruns: 0,
        maxGapMs: null,
        io: {
          input: { xruns: 0, lostMs: 0, underruns: 0, maxGapMs: null },
          output: { xruns: 0, lostMs: 0, underruns: 0, maxGapMs: null },
        },
        avgDbs: [],
        peakDbMax: null,
        clipPcts: [],
        speakingPcts: [],
        micStartFailed: 0,
        dispositivosAviso: new Map(),
      };
      audioPorU.set(u, st);
    }
    return st;
  };

  // e) Pantalla compartida por usuario
  const pantallaPorU = new Map();
  const obtenerPantalla = (u) => {
    let st = pantallaPorU.get(u);
    if (!st) {
      st = {
        u,
        inicios: 0,
        fallos: 0,
        cancelaciones: 0,
        encoderFallback: 0,
        encoderFallbackDetalles: new Map(),
        emisionMuestras: 0,
        sentFps: [],
        captureFps: [],
        encodedFps: [],
        emisionKbps: [],
        limitedBy: new Map(),
        visionadoMuestras: 0,
        watchFps: [],
        watchKbps: [],
        watchLoss: [],
        freezes: 0,
      };
      pantallaPorU.set(u, st);
    }
    return st;
  };

  // f) Actualizaciones
  const actualizaciones = {
    descargadasTotal: 0,
    diferencial: 0,
    completa: 0,
    secs: [],
    diffFailedTotal: 0,
    diffFailedMotivos: new Map(),
    erroresTotal: 0,
    erroresMensajes: new Map(),
    bloqueadasTotal: 0,
    bloqueadasMotivos: new Map(),
  };

  // g) Reportes de usuarios + muestras cercanas de call_stats/native_audio_in por usuario
  const reportesRaw = [];
  const muestrasReportePorU = new Map();

  // h) Servidor
  let servidorEventos = 0;
  const participantLeftPorMotivo = new Map(); // reason -> { n, secs: [] }
  const connectionAbortedPorUsuario = new Map();
  const servidorOtros = new Map();

  // i) Peores momentos
  const candidatosPeores = [];

  // j) Errores de la app
  const erroresAppMap = new Map(); // texto -> { n, eventos: Map, usuarios: Set }

  for (const e of eventos) {
    if (minT === null || e.t < minT) minT = e.t;
    if (maxT === null || e.t > maxT) maxT = e.t;

    if (e.u !== null && e.u !== undefined) usuariosSet.add(e.u);
    incrementar(plataformas, e.cli.platform);
    if (e.cli.version) incrementar(versiones, e.cli.version);

    const d = e.d || {};
    const platform = e.cli.platform;

    // --- b) Por usuario y plataforma ---
    if (e.ev === 'session_start') {
      obtenerUP(e.u, platform).sesiones += 1;
    } else if (e.ev === 'joined') {
      const st = obtenerUP(e.u, platform);
      st.entradasVoz += 1;
      const ms = num(d.ms);
      if (ms !== null) st.msEntrada.push(ms);
      if (d.retry === true) st.reconexionesVoz += 1;
    } else if (e.ev === 'join_failed') {
      const st = obtenerUP(e.u, platform);
      st.fallosEntrada += 1;
      const errTxt = str(d.err) || str(d.msg) || str(d.reason) || 'sin detalle';
      incrementar(st.erroresEntrada, errTxt);
    } else if (e.ev === 'room_disconnected') {
      const st = obtenerUP(e.u, platform);
      incrementar(st.roomDisconnected, str(d.reason) || 'desconocido');
    } else if (e.ev === 'native_session_ended') {
      obtenerUP(e.u, platform).nativeSessionEnded += 1;
    } else if (e.ev === 'native_engine_lost') {
      obtenerUP(e.u, platform).nativeEngineLost += 1;
    } else if (e.ev === 'ws_closed' && d.wasOpen === true) {
      obtenerUP(e.u, platform).wsClosedWasOpen += 1;
    } else if (e.ev === 'ws_reconnected') {
      obtenerUP(e.u, platform).reconexionesWs += 1;
    } else if (e.ev === 'native_resync') {
      obtenerUP(e.u, platform).reconexionesVoz += 1;
    }

    // --- c) Calidad de llamada + i) peores momentos + g) índice cercano ---
    if (e.ev === 'ice_route' || e.ev === 'native_transport') {
      const ruta = extraerRutaIce(d);
      if (ruta) incrementar(obtenerCalidad(e.u).rutasIce, ruta);
    }

    const muestra = extraerCalidadMuestra(e);
    if (muestra) {
      const cal = obtenerCalidad(e.u);
      cal.muestras += 1;
      if (esMuestraMala(muestra)) cal.muestrasMalas += 1;
      if (muestra.lossPct !== null) cal.perdidas.push(muestra.lossPct);
      if (muestra.rttMs !== null) cal.rtts.push(muestra.rttMs);
      if (muestra.jitterMs !== null) cal.jitters.push(muestra.jitterMs);
      if (muestra.concealedPct !== null) cal.ocultados.push(muestra.concealedPct);

      const puntuacion = puntuacionPeorMomento(muestra);
      if (puntuacion > 0) {
        candidatosPeores.push({
          t: e.t,
          u: e.u,
          ev: e.ev,
          peer: muestra.peer,
          lossPct: muestra.lossPct,
          concealedPct: muestra.concealedPct,
          rttMs: muestra.rttMs,
          jitterMs: muestra.jitterMs,
          puntuacion: round(puntuacion, 2),
        });
      }

      if (e.ev === 'call_stats' || e.ev === 'native_audio_in') {
        let lista = muestrasReportePorU.get(e.u);
        if (!lista) {
          lista = [];
          muestrasReportePorU.set(e.u, lista);
        }
        lista.push({ t: e.t, ev: e.ev, ...muestra });
      }
    }

    // --- d) Micrófono y audio del equipo ---
    if (e.ev === 'native_audio_io') {
      const aud = obtenerAudio(e.u);
      const xruns = num(d.xruns) ?? 0;
      const lostMs = num(d.lostMs) ?? 0;
      const underruns = num(d.underruns) ?? 0;
      const maxGapMs = num(d.maxGapMs);
      aud.xruns += xruns;
      aud.lostMs += lostMs;
      aud.underruns += underruns;
      if (maxGapMs !== null) aud.maxGapMs = aud.maxGapMs === null ? maxGapMs : Math.max(aud.maxGapMs, maxGapMs);
      const kind = d.kind === 'input' || d.kind === 'output' ? d.kind : null;
      if (kind) {
        aud.io[kind].xruns += xruns;
        aud.io[kind].lostMs += lostMs;
        aud.io[kind].underruns += underruns;
        if (maxGapMs !== null) {
          aud.io[kind].maxGapMs = aud.io[kind].maxGapMs === null ? maxGapMs : Math.max(aud.io[kind].maxGapMs, maxGapMs);
        }
      }
    } else if (e.ev === 'mic_level') {
      const aud = obtenerAudio(e.u);
      const avgDb = num(d.avgDb);
      const peakDb = num(d.peakDb);
      const clipPct = num(d.clipPct);
      const speakingPct = num(d.speakingPct);
      if (avgDb !== null) aud.avgDbs.push(avgDb);
      if (peakDb !== null) aud.peakDbMax = aud.peakDbMax === null ? peakDb : Math.max(aud.peakDbMax, peakDb);
      if (clipPct !== null) aud.clipPcts.push(clipPct);
      if (speakingPct !== null) aud.speakingPcts.push(speakingPct);
    } else if (e.ev === 'mic_start_failed') {
      obtenerAudio(e.u).micStartFailed += 1;
    } else if (e.ev === 'native_device') {
      const state = str(d.state);
      if (state === 'lost' || state === 'unavailable') {
        const kind = str(d.kind);
        const clave = kind ? `${kind}:${state}` : state;
        incrementar(obtenerAudio(e.u).dispositivosAviso, clave);
      }
    }

    // --- e) Pantalla compartida ---
    if (e.ev === 'share_started') {
      obtenerPantalla(e.u).inicios += 1;
    } else if (e.ev === 'share_failed') {
      obtenerPantalla(e.u).fallos += 1;
    } else if (e.ev === 'share_cancelled') {
      obtenerPantalla(e.u).cancelaciones += 1;
    } else if (e.ev === 'encoder_fallback') {
      const p = obtenerPantalla(e.u);
      p.encoderFallback += 1;
      const from = str(d.from) || '?';
      const to = str(d.to) || '?';
      const reason = str(d.reason);
      const det = reason ? `${from}->${to} (${reason})` : `${from}->${to}`;
      incrementar(p.encoderFallbackDetalles, det);
    } else if (e.ev === 'native_share_stats') {
      const p = obtenerPantalla(e.u);
      p.emisionMuestras += 1;
      const sent = num(d.sentFps);
      const encoded = num(d.encodedFps);
      const capture = num(d.captureFps);
      const fps = sent ?? encoded ?? capture;
      if (fps !== null) p.sentFps.push(fps);
      if (capture !== null) p.captureFps.push(capture);
      if (encoded !== null) p.encodedFps.push(encoded);
      const kbps = num(d.kbps);
      if (kbps !== null) p.emisionKbps.push(kbps);
      const lim = str(d.limitedBy);
      if (lim) incrementar(p.limitedBy, lim);
    } else if (e.ev === 'watch_stats') {
      const p = obtenerPantalla(e.u);
      p.visionadoMuestras += 1;
      const fps = num(d.inVideoFps);
      if (fps !== null) p.watchFps.push(fps);
      const kbps = num(d.inVideoKbps);
      if (kbps !== null) p.watchKbps.push(kbps);
      const loss = num(d.inLossPct);
      if (loss !== null) p.watchLoss.push(loss);
      const freezes = num(d.freezes);
      if (freezes !== null) p.freezes += freezes;
    }

    // --- f) Actualizaciones ---
    if (e.ev === 'update_downloaded') {
      actualizaciones.descargadasTotal += 1;
      if (d.differential === true) actualizaciones.diferencial += 1;
      else if (d.differential === false) actualizaciones.completa += 1;
      const secs = num(d.secs);
      if (secs !== null) actualizaciones.secs.push(secs);
    } else if (e.ev === 'differential_failed') {
      actualizaciones.diffFailedTotal += 1;
      incrementar(actualizaciones.diffFailedMotivos, str(d.reason) || 'sin motivo');
    } else if (e.ev === 'update_error') {
      actualizaciones.erroresTotal += 1;
      incrementar(actualizaciones.erroresMensajes, str(d.msg) || str(d.err) || 'sin mensaje');
    } else if (e.ev === 'update_blocked') {
      actualizaciones.bloqueadasTotal += 1;
      incrementar(actualizaciones.bloqueadasMotivos, str(d.reason) || 'sin motivo');
    }

    // --- g) Reportes de usuarios ---
    if (e.ev === 'user_report') {
      let cats = [];
      if (typeof d.cats === 'string') {
        cats = d.cats.split(',').map((c) => c.trim()).filter(Boolean);
      } else if (Array.isArray(d.cats)) {
        cats = d.cats.map((c) => String(c).trim()).filter(Boolean);
      } else if (str(d.category)) {
        cats = [str(d.category)];
      }
      reportesRaw.push({ t: e.t, u: e.u, categorias: cats });
    }

    // --- h) Servidor ---
    if (e.area === 'servidor') {
      servidorEventos += 1;
      if (e.ev === 'participant_left') {
        const reason = str(d.reason) || 'desconocido';
        let info = participantLeftPorMotivo.get(reason);
        if (!info) {
          info = { n: 0, secs: [] };
          participantLeftPorMotivo.set(reason, info);
        }
        info.n += 1;
        const secs = num(d.secs);
        if (secs !== null) info.secs.push(secs);
      } else if (e.ev === 'participant_connection_aborted' || e.ev === 'connection_aborted') {
        const claveU = etiquetaUsuario(e.u ?? num(d.userId) ?? str(d.identity));
        incrementar(connectionAbortedPorUsuario, claveU);
      } else {
        incrementar(servidorOtros, e.ev);
      }
    }

    // --- j) Errores de la app ---
    if (e.ev === 'js_error' || e.ev === 'unhandled_rejection' || e.ev === 'native_error') {
      const texto = str(d.err) || str(d.msg) || str(d.message) || 'sin mensaje';
      let item = erroresAppMap.get(texto);
      if (!item) {
        item = { n: 0, eventos: new Map(), usuarios: new Set() };
        erroresAppMap.set(texto, item);
      }
      item.n += 1;
      incrementar(item.eventos, e.ev);
      if (e.u !== null && e.u !== undefined) item.usuarios.add(e.u);
    }
  }

  // Construir secciones ordenadas y limpias
  const porUsuarioPlataforma = [...porUP.values()]
    .sort((a, b) => compararUsuarios(a.u, b.u) || a.platform.localeCompare(b.platform))
    .map((st) => {
      let roomDiscTotal = 0;
      for (const n of st.roomDisconnected.values()) roomDiscTotal += n;
      const caidasTotal = roomDiscTotal + st.nativeSessionEnded + st.nativeEngineLost + st.wsClosedWasOpen;
      return {
        u: st.u,
        platform: st.platform,
        sesiones: st.sesiones,
        entradasVoz: st.entradasVoz,
        msEntradaMedio: media(st.msEntrada, 0),
        fallosEntrada: st.fallosEntrada,
        topErroresEntrada: topEntradas(st.erroresEntrada, 3, 'texto'),
        caidas: {
          roomDisconnected: mapaAObjeto(st.roomDisconnected),
          nativeSessionEnded: st.nativeSessionEnded,
          nativeEngineLost: st.nativeEngineLost,
          wsClosedWasOpen: st.wsClosedWasOpen,
          total: caidasTotal,
        },
        reconexiones: {
          ws: st.reconexionesWs,
          voz: st.reconexionesVoz,
          total: st.reconexionesWs + st.reconexionesVoz,
        },
      };
    });

  const calidadLlamada = [...calidadPorU.values()]
    .sort((a, b) => compararUsuarios(a.u, b.u))
    .map((st) => ({
      u: st.u,
      muestras: st.muestras,
      muestrasMalas: st.muestrasMalas,
      pctMalas: st.muestras > 0 ? round((st.muestrasMalas / st.muestras) * 100, 1) : null,
      perdida: { mediana: percentil(st.perdidas, 50), p95: percentil(st.perdidas, 95) },
      rttMs: { mediana: percentil(st.rtts, 50, 0), p95: percentil(st.rtts, 95, 0) },
      jitterMs: { mediana: percentil(st.jitters, 50), p95: percentil(st.jitters, 95) },
      ocultadoPct: { mediana: percentil(st.ocultados, 50), p95: percentil(st.ocultados, 95) },
      rutaIceComun: masFrecuente(st.rutasIce),
      rutasIce: mapaAObjeto(st.rutasIce),
    }));

  const audioEquipo = [...audioPorU.values()]
    .sort((a, b) => compararUsuarios(a.u, b.u))
    .map((st) => ({
      u: st.u,
      xruns: st.xruns,
      lostMs: round(st.lostMs, 1),
      underruns: st.underruns,
      maxGapMs: st.maxGapMs !== null ? round(st.maxGapMs, 1) : null,
      io: {
        input: { ...st.io.input, lostMs: round(st.io.input.lostMs, 1) },
        output: { ...st.io.output, lostMs: round(st.io.output.lostMs, 1) },
      },
      micLevel:
        st.avgDbs.length > 0 || st.clipPcts.length > 0 || st.speakingPcts.length > 0
          ? {
              muestras: Math.max(st.avgDbs.length, st.clipPcts.length, st.speakingPcts.length),
              avgDbMedio: media(st.avgDbs, 1),
              peakDbMax: st.peakDbMax !== null ? round(st.peakDbMax, 1) : null,
              clipPctMedio: media(st.clipPcts, 2),
              speakingPctMedio: media(st.speakingPcts, 1),
            }
          : null,
      micStartFailed: st.micStartFailed,
      dispositivosAviso: mapaAObjeto(st.dispositivosAviso),
    }));

  const pantallaCompartida = [...pantallaPorU.values()]
    .sort((a, b) => compararUsuarios(a.u, b.u))
    .map((st) => {
      // Si hay limitaciones reales (distintas de 'none'), priorizarlas sobre 'none'.
      const limSinNone = new Map();
      for (const [k, v] of st.limitedBy.entries()) {
        if (k.toLowerCase() !== 'none') limSinNone.set(k, v);
      }
      const limitedByComun = limSinNone.size > 0 ? masFrecuente(limSinNone) : masFrecuente(st.limitedBy);
      return {
        u: st.u,
        inicios: st.inicios,
        fallos: st.fallos,
        cancelaciones: st.cancelaciones,
        encoderFallback: st.encoderFallback,
        encoderFallbackDetalles: mapaAObjeto(st.encoderFallbackDetalles),
        emision:
          st.emisionMuestras > 0
            ? {
                muestras: st.emisionMuestras,
                fpsMedio: media(st.sentFps, 1),
                captureFpsMedio: media(st.captureFps, 1),
                encodedFpsMedio: media(st.encodedFps, 1),
                kbpsMedio: media(st.emisionKbps, 0),
                limitedByComun,
                limitedBy: mapaAObjeto(st.limitedBy),
              }
            : null,
        visionado:
          st.visionadoMuestras > 0
            ? {
                muestras: st.visionadoMuestras,
                fpsMedio: media(st.watchFps, 1),
                kbpsMedio: media(st.watchKbps, 0),
                freezes: st.freezes,
                lossPctMedio: media(st.watchLoss, 1),
              }
            : null,
      };
    });

  const reportesUsuarios = reportesRaw
    .sort((a, b) => a.t - b.t)
    .map((r) => {
      const lista = muestrasReportePorU.get(r.u) || [];
      let mejor = null;
      let mejorDiff = Infinity;
      for (const m of lista) {
        const diff = Math.abs(m.t - r.t);
        if (diff <= REPORT_WINDOW_MS && diff < mejorDiff) {
          mejorDiff = diff;
          mejor = m;
        }
      }
      return {
        t: r.t,
        fechaLocal: formatearFecha(r.t),
        u: r.u,
        categorias: r.categorias,
        cercano: mejor
          ? {
              t: mejor.t,
              deltaSec: Math.round((mejor.t - r.t) / 1000),
              ev: mejor.ev,
              peer: mejor.peer,
              lossPct: mejor.lossPct,
              rttMs: mejor.rttMs,
              jitterMs: mejor.jitterMs,
              concealedPct: mejor.concealedPct,
            }
          : null,
      };
    });

  const participantLeftObj = {};
  for (const [motivo, info] of [...participantLeftPorMotivo.entries()].sort(
    (a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]),
  )) {
    participantLeftObj[motivo] = { n: info.n, secsMedio: media(info.secs, 0) };
  }

  const peoresMomentos = candidatosPeores
    .sort((a, b) => b.puntuacion - a.puntuacion || a.t - b.t)
    .slice(0, 10)
    .map((m) => ({
      ...m,
      fechaLocal: formatearFecha(m.t),
    }));

  const erroresApp = [...erroresAppMap.entries()]
    .sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([texto, item]) => ({
      texto,
      n: item.n,
      eventos: mapaAObjeto(item.eventos),
      usuarios: [...item.usuarios].sort(compararUsuarios),
    }));

  return {
    resumen: {
      eventos: eventos.length,
      lineasInvalidas,
      desde: minT,
      hasta: maxT,
      desdeLocal: formatearFecha(minT),
      hastaLocal: formatearFecha(maxT),
      usuarios: [...usuariosSet].sort(compararUsuarios),
      plataformas: mapaAObjeto(plataformas),
      versiones: mapaAObjeto(versiones),
    },
    porUsuarioPlataforma,
    calidadLlamada,
    audioEquipo,
    pantallaCompartida,
    actualizaciones: {
      descargadas: {
        total: actualizaciones.descargadasTotal,
        diferencial: actualizaciones.diferencial,
        completa: actualizaciones.completa,
        secsMedio: media(actualizaciones.secs, 0),
      },
      differentialFailed: {
        total: actualizaciones.diffFailedTotal,
        motivos: topEntradas(actualizaciones.diffFailedMotivos, 10, 'motivo'),
      },
      errores: {
        total: actualizaciones.erroresTotal,
        mensajes: topEntradas(actualizaciones.erroresMensajes, 10, 'msg'),
      },
      bloqueadas: {
        total: actualizaciones.bloqueadasTotal,
        motivos: topEntradas(actualizaciones.bloqueadasMotivos, 10, 'motivo'),
      },
    },
    reportesUsuarios,
    servidor: {
      eventos: servidorEventos,
      participantLeftPorMotivo: participantLeftObj,
      connectionAbortedPorUsuario: mapaAObjeto(connectionAbortedPorUsuario),
      otrosEventos: mapaAObjeto(servidorOtros),
    },
    peoresMomentos,
    erroresApp,
  };
}

function fmtConteos(obj) {
  return Object.entries(obj)
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');
}

function fmtMedP95(par, unidad) {
  if (!par || (par.mediana === null && par.p95 === null)) return null;
  return `${par.mediana ?? '-'}/${par.p95 ?? '-'}${unidad}`;
}

/**
 * Formatea el resumen agregado en texto compacto en español. Omite secciones vacías.
 */
function formatear(res) {
  const r = res.resumen;
  if (r.eventos === 0) {
    const inv = r.lineasInvalidas > 0 ? ` (${r.lineasInvalidas} líneas inválidas ignoradas)` : '';
    return `Sin eventos para resumir${inv}.`;
  }

  const bloques = [];

  // a) Resumen general
  const a = ['== Resumen general =='];
  a.push(`Fechas: ${r.desdeLocal} .. ${r.hastaLocal}`);
  a.push(
    `Eventos: ${r.eventos}` +
      (r.lineasInvalidas > 0 ? ` (inválidas ignoradas: ${r.lineasInvalidas})` : '') +
      ` | Usuarios (${r.usuarios.length}): ${r.usuarios.map(etiquetaUsuario).join(', ') || 'ninguno'}`,
  );
  if (Object.keys(r.plataformas).length > 0) a.push(`Plataformas: ${fmtConteos(r.plataformas)}`);
  if (Object.keys(r.versiones).length > 0) a.push(`Versiones: ${fmtConteos(r.versiones)}`);
  bloques.push(a.join('\n'));

  // b) Por usuario y plataforma
  if (res.porUsuarioPlataforma.length > 0) {
    const b = ['== Por usuario y plataforma =='];
    for (const row of res.porUsuarioPlataforma) {
      const partes = [];
      partes.push(`sesiones=${row.sesiones}`);
      const ent = row.msEntradaMedio !== null ? `${row.entradasVoz} (media ${row.msEntradaMedio} ms)` : `${row.entradasVoz}`;
      partes.push(`voz=${ent}`);
      if (row.fallosEntrada > 0) partes.push(`fallos_voz=${row.fallosEntrada}`);
      if (row.caidas.total > 0) {
        const detCaidas = [];
        for (const [mot, n] of Object.entries(row.caidas.roomDisconnected)) detCaidas.push(`disc:${mot}=${n}`);
        if (row.caidas.nativeSessionEnded > 0) detCaidas.push(`native_ended=${row.caidas.nativeSessionEnded}`);
        if (row.caidas.nativeEngineLost > 0) detCaidas.push(`engine_lost=${row.caidas.nativeEngineLost}`);
        if (row.caidas.wsClosedWasOpen > 0) detCaidas.push(`ws_closed=${row.caidas.wsClosedWasOpen}`);
        partes.push(`caídas=${row.caidas.total} (${detCaidas.join(', ')})`);
      }
      if (row.reconexiones.total > 0) {
        const detRec = [];
        if (row.reconexiones.ws > 0) detRec.push(`ws=${row.reconexiones.ws}`);
        if (row.reconexiones.voz > 0) detRec.push(`voz=${row.reconexiones.voz}`);
        partes.push(`reconexiones=${row.reconexiones.total} (${detRec.join(', ')})`);
      }
      b.push(`- ${etiquetaUsuario(row.u)} [${row.platform}]: ${partes.join(' | ')}`);
      if (row.topErroresEntrada.length > 0) {
        const errs = row.topErroresEntrada.map((e) => `"${e.texto}" (x${e.n})`).join('; ');
        b.push(`    top errores al entrar: ${errs}`);
      }
    }
    bloques.push(b.join('\n'));
  }

  // c) Calidad de llamada por usuario
  if (res.calidadLlamada.length > 0) {
    const c = ['== Calidad de llamada (mediana/p95) =='];
    for (const row of res.calidadLlamada) {
      const partes = [];
      const perd = fmtMedP95(row.perdida, '%');
      const rtt = fmtMedP95(row.rttMs, ' ms');
      const jit = fmtMedP95(row.jitterMs, ' ms');
      const ocu = fmtMedP95(row.ocultadoPct, '%');
      if (perd) partes.push(`pérdida=${perd}`);
      if (rtt) partes.push(`rtt=${rtt}`);
      if (jit) partes.push(`jitter=${jit}`);
      if (ocu) partes.push(`ocultado=${ocu}`);
      if (row.muestras > 0) partes.push(`malas=${row.pctMalas}% (${row.muestrasMalas}/${row.muestras})`);
      if (row.rutaIceComun) partes.push(`ICE=${row.rutaIceComun}`);
      c.push(`- ${etiquetaUsuario(row.u)}: ${partes.join(' | ')}`);
    }
    bloques.push(c.join('\n'));
  }

  // d) Micrófono y audio del equipo
  if (res.audioEquipo.length > 0) {
    const d = ['== Micrófono y audio del equipo =='];
    for (const row of res.audioEquipo) {
      const partes = [];
      if (row.xruns > 0 || row.lostMs > 0 || row.underruns > 0 || row.maxGapMs !== null) {
        let ioTxt = `xruns=${row.xruns}, lostMs=${row.lostMs}`;
        if (row.underruns > 0) ioTxt += `, underruns=${row.underruns}`;
        if (row.maxGapMs !== null) ioTxt += `, maxGap=${row.maxGapMs} ms`;
        partes.push(ioTxt);
      }
      if (row.micLevel) {
        const ml = [];
        if (row.micLevel.avgDbMedio !== null) ml.push(`avgDb=${row.micLevel.avgDbMedio}`);
        if (row.micLevel.clipPctMedio !== null) ml.push(`clip=${row.micLevel.clipPctMedio}%`);
        if (ml.length > 0) partes.push(`mic(${ml.join(', ')})`);
      }
      if (row.micStartFailed > 0) partes.push(`mic_start_failed=${row.micStartFailed}`);
      if (Object.keys(row.dispositivosAviso).length > 0) {
        partes.push(`dispositivo=${fmtConteos(row.dispositivosAviso)}`);
      }
      d.push(`- ${etiquetaUsuario(row.u)}: ${partes.join(' | ')}`);
    }
    bloques.push(d.join('\n'));
  }

  // e) Pantalla compartida
  if (res.pantallaCompartida.length > 0) {
    const e = ['== Pantalla compartida =='];
    for (const row of res.pantallaCompartida) {
      const partes = [];
      if (row.inicios || row.fallos || row.cancelaciones) {
        partes.push(`inicios=${row.inicios}, fallos=${row.fallos}, cancel=${row.cancelaciones}`);
      }
      if (row.encoderFallback > 0) {
        const det = Object.keys(row.encoderFallbackDetalles).length > 0 ? ` (${fmtConteos(row.encoderFallbackDetalles)})` : '';
        partes.push(`encoder_fallback=${row.encoderFallback}${det}`);
      }
      if (row.emision) {
        const em = [];
        if (row.emision.fpsMedio !== null) em.push(`${row.emision.fpsMedio} fps`);
        if (row.emision.kbpsMedio !== null) em.push(`${row.emision.kbpsMedio} kbps`);
        if (row.emision.limitedByComun) em.push(`limitedBy=${row.emision.limitedByComun}`);
        partes.push(`emisión(${em.join(', ')})`);
      }
      if (row.visionado) {
        const vi = [];
        if (row.visionado.fpsMedio !== null) vi.push(`${row.visionado.fpsMedio} fps`);
        if (row.visionado.kbpsMedio !== null) vi.push(`${row.visionado.kbpsMedio} kbps`);
        vi.push(`freezes=${row.visionado.freezes}`);
        partes.push(`viendo(${vi.join(', ')})`);
      }
      e.push(`- ${etiquetaUsuario(row.u)}: ${partes.join(' | ')}`);
    }
    bloques.push(e.join('\n'));
  }

  // f) Actualizaciones
  const act = res.actualizaciones;
  const hayAct =
    act.descargadas.total > 0 ||
    act.differentialFailed.total > 0 ||
    act.errores.total > 0 ||
    act.bloqueadas.total > 0;
  if (hayAct) {
    const f = ['== Actualizaciones =='];
    if (act.descargadas.total > 0) {
      const secs = act.descargadas.secsMedio !== null ? `, media ${act.descargadas.secsMedio} s` : '';
      f.push(
        `Descargadas: ${act.descargadas.total} (diferencial=${act.descargadas.diferencial}, completa=${act.descargadas.completa}${secs})`,
      );
    }
    if (act.differentialFailed.total > 0) {
      const mots = act.differentialFailed.motivos.map((m) => `"${m.motivo}" (x${m.n})`).join('; ');
      f.push(`Fallos diferenciales (${act.differentialFailed.total}): ${mots}`);
    }
    if (act.errores.total > 0) {
      const msgs = act.errores.mensajes.map((m) => `"${m.msg}" (x${m.n})`).join('; ');
      f.push(`Errores (${act.errores.total}): ${msgs}`);
    }
    if (act.bloqueadas.total > 0) {
      const mots = act.bloqueadas.motivos.map((m) => `"${m.motivo}" (x${m.n})`).join('; ');
      f.push(`Bloqueadas (${act.bloqueadas.total}): ${mots}`);
    }
    bloques.push(f.join('\n'));
  }

  // g) Reportes de usuarios
  if (res.reportesUsuarios.length > 0) {
    const g = ['== Reportes de usuarios =='];
    for (const rep of res.reportesUsuarios) {
      const cats = rep.categorias.length > 0 ? rep.categorias.join(',') : 'sin categoría';
      let ctx = 'sin muestra cercana (±60 s)';
      if (rep.cercano) {
        const c = rep.cercano;
        const vals = [];
        if (c.lossPct !== null) vals.push(`pérdida=${c.lossPct}%`);
        if (c.rttMs !== null) vals.push(`rtt=${c.rttMs} ms`);
        if (c.jitterMs !== null) vals.push(`jitter=${c.jitterMs} ms`);
        if (c.concealedPct !== null) vals.push(`ocultado=${c.concealedPct}%`);
        const signo = c.deltaSec >= 0 ? `+${c.deltaSec}` : `${c.deltaSec}`;
        const peer = c.peer ? ` peer=${c.peer}` : '';
        ctx = `${c.ev}${peer} (${signo} s): ${vals.join(', ')}`;
      }
      g.push(`- ${rep.fechaLocal} ${etiquetaUsuario(rep.u)} [${cats}] -> ${ctx}`);
    }
    bloques.push(g.join('\n'));
  }

  // h) Servidor
  const srv = res.servidor;
  if (srv.eventos > 0) {
    const h = ['== Servidor (LiveKit) =='];
    const leftEntries = Object.entries(srv.participantLeftPorMotivo);
    if (leftEntries.length > 0) {
      const txt = leftEntries
        .map(([mot, info]) => (info.secsMedio !== null ? `${mot}=${info.n} (media ${info.secsMedio} s)` : `${mot}=${info.n}`))
        .join(', ');
      h.push(`participant_left: ${txt}`);
    }
    if (Object.keys(srv.connectionAbortedPorUsuario).length > 0) {
      h.push(`connection_aborted: ${fmtConteos(srv.connectionAbortedPorUsuario)}`);
    }
    if (Object.keys(srv.otrosEventos).length > 0) {
      h.push(`Otros: ${fmtConteos(srv.otrosEventos)}`);
    }
    bloques.push(h.join('\n'));
  }

  // i) Los 10 peores momentos
  if (res.peoresMomentos.length > 0) {
    const iSec = ['== 10 peores momentos =='];
    for (const m of res.peoresMomentos) {
      const vals = [];
      if (m.lossPct !== null) vals.push(`pérdida=${m.lossPct}%`);
      if (m.concealedPct !== null) vals.push(`ocultado=${m.concealedPct}%`);
      if (m.rttMs !== null) vals.push(`rtt=${m.rttMs} ms`);
      if (m.jitterMs !== null) vals.push(`jitter=${m.jitterMs} ms`);
      const peer = m.peer ? ` peer=${m.peer}` : '';
      iSec.push(`- ${m.fechaLocal} ${etiquetaUsuario(m.u)} (${m.ev}${peer}): ${vals.join(', ')}`);
    }
    bloques.push(iSec.join('\n'));
  }

  // j) Errores de la app
  if (res.erroresApp.length > 0) {
    const j = ['== Errores de la app (top 10) =='];
    for (const err of res.erroresApp) {
      const evs = fmtConteos(err.eventos);
      j.push(`- x${err.n} [${evs}] (${err.usuarios.length} u): ${err.texto}`);
    }
    bloques.push(j.join('\n'));
  }

  return bloques.join('\n\n');
}

function parsearArgs(argv) {
  const opciones = {
    desde: null,
    hasta: null,
    usuario: null,
    area: null,
    json: false,
    help: false,
    archivos: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opciones.help = true;
    } else if (arg === '--json') {
      opciones.json = true;
    } else if (arg === '--') {
      opciones.archivos.push(...argv.slice(i + 1));
      break;
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const clave = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const valor = eq >= 0 ? arg.slice(eq + 1) : argv[i + 1];
      if (!['desde', 'hasta', 'usuario', 'area'].includes(clave)) {
        throw new Error(`Opción desconocida: --${clave}`);
      }
      if (eq < 0) {
        if (i + 1 >= argv.length) throw new Error(`Falta el valor para --${clave}`);
        i += 1;
      }
      opciones[clave] = valor;
    } else {
      opciones.archivos.push(arg);
    }
  }

  // Validar fechas y usuario antes de leer archivos
  if (opciones.desde !== null) parsearFecha(opciones.desde, false);
  if (opciones.hasta !== null) parsearFecha(opciones.hasta, true);
  return opciones;
}

function leerStdin() {
  return new Promise((resolve, reject) => {
    const partes = [];
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => partes.push(chunk));
    process.stdin.on('end', () => resolve(partes.join('')));
    process.stdin.on('error', reject);
  });
}

async function main(argv = process.argv.slice(2)) {
  let opciones;
  try {
    opciones = parsearArgs(argv);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  if (opciones.help) {
    process.stdout.write(AYUDA);
    return;
  }

  let contenido = '';
  try {
    if (opciones.archivos.length > 0) {
      const textos = opciones.archivos.map((ruta) => fs.readFileSync(ruta, 'utf8'));
      contenido = textos.join('\n');
    } else {
      contenido = await leerStdin();
    }
  } catch (err) {
    process.stderr.write(`Error al leer entrada: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  const { eventos, invalidas } = parsear(contenido);
  const filtrados = filtrar(eventos, opciones);
  const resumen = agregar(filtrados, { invalidas });

  if (opciones.json) {
    process.stdout.write(`${JSON.stringify(resumen, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatear(resumen)}\n`);
  }
}

module.exports = {
  parsear,
  filtrar,
  agregar,
  formatear,
  parsearArgs,
  parsearFecha,
  formatearFecha,
  percentil,
};

if (require.main === module) {
  main();
}
