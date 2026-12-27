import type { Room } from 'livekit-client';
import { diag, type DiagArea, type DiagFields } from './diagLog.js';

/** Áreas que el motor nativo puede usar en sus eventos `diagnostics`. */
const DIAG_AREAS = ['voz', 'pantalla', 'audio'] as const;

/**
 * Diagnóstico de las llamadas (utils/diagLog.ts): eventos del motor nativo y, en la sala del navegador (web y
 * Android), un resumen de las estadísticas WebRTC cada STATS_INTERVAL_MS. Solo números y estados: calidad de red,
 * pérdidas, retardo, códecs y resoluciones; nada del contenido.
 */

export const STATS_INTERVAL_MS = 30_000;

/** Lo que interesa de cada evento del motor nativo (escritorio); el resto no se apunta. */
export function logNativeEvent(event: string, data: Record<string, unknown>): void {
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const bool = (v: unknown) => (typeof v === 'boolean' ? v : undefined);
  switch (event) {
    case 'connection_state_changed': {
      const state = String(data.state ?? '').toLowerCase();
      diag('voz', 'native_state', { state }, state.includes('fail') || state.includes('disconnect') ? 'warn' : 'info');
      break;
    }
    case 'error':
      diag('voz', 'native_error', { msg: str(data.message) ?? 'sin mensaje' }, 'error');
      break;
    case 'screen_share_state_changed':
      diag('pantalla', 'native_share_state', { active: bool(data.active), reason: str(data.reason) });
      break;
    case 'screen_share_encoder_fallback':
      diag('pantalla', 'encoder_fallback', { from: str(data.from), to: str(data.to), reason: str(data.reason) }, 'warn');
      break;
    case 'application_audio_unavailable':
      diag('pantalla', 'app_audio_unavailable', { reason: str(data.reason) }, 'warn');
      break;
    case 'audio_device_changed': {
      // Solo el tipo y el estado (opened, reopened, switched, unavailable, lost): los nombres no hacen falta.
      const state = str(data.state);
      diag('audio', 'native_device', { kind: str(data.kind), state }, state === 'lost' || state === 'unavailable' ? 'warn' : 'info');
      break;
    }
    case 'bridge_disconnected':
      diag('voz', 'native_engine_lost', undefined, 'error');
      break;
    case 'status_resync':
      diag('voz', 'native_resync', { connected: bool(data.connected) }, 'warn');
      break;
    case 'diagnostics': {
      // Cifras que el motor ya calcula (audio recibido, micrófono, transporte, transmisión): se envían tal cual.
      const area = str(data.area);
      const ev = str(data.ev);
      if (!area || !ev || !(DIAG_AREAS as readonly string[]).includes(area)) break;
      const fields = data.fields && typeof data.fields === 'object' ? (data.fields as DiagFields) : undefined;
      diag(area as DiagArea, ev, fields, data.level === 'warn' ? 'warn' : 'info');
      if (fields && (ev === 'native_transport' || ev === 'native_audio_in')) rememberNative(ev, fields);
      break;
    }
    default:
      break;
  }
}

type StatsLike = Record<string, unknown> & { type?: string; id?: string };
type ReportLike = { forEach: (cb: (s: StatsLike) => void) => void };

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const round = (v: number | undefined, digits = 0): number | undefined =>
  v === undefined ? undefined : Math.round(v * 10 ** digits) / 10 ** digits;

/** Ruta elegida por ICE: tipo de candidato (host/srflx/relay), protocolo y retardo. */
export function describeRoute(report: ReportLike): DiagFields {
  const all = new Map<string, StatsLike>();
  report.forEach((s) => {
    if (typeof s.id === 'string') all.set(s.id, s);
  });
  let pair: StatsLike | undefined;
  for (const s of all.values()) {
    if (s.type === 'transport' && typeof s.selectedCandidatePairId === 'string') {
      pair = all.get(s.selectedCandidatePairId);
      if (pair) break;
    }
  }
  if (!pair) {
    for (const s of all.values()) {
      if (s.type === 'candidate-pair' && s.state === 'succeeded' && (s.nominated === true || s.selected === true)) {
        pair = s;
        break;
      }
    }
  }
  if (!pair) return {};
  const local = typeof pair.localCandidateId === 'string' ? all.get(pair.localCandidateId) : undefined;
  const remote = typeof pair.remoteCandidateId === 'string' ? all.get(pair.remoteCandidateId) : undefined;
  return {
    localType: typeof local?.candidateType === 'string' ? local.candidateType : undefined,
    remoteType: typeof remote?.candidateType === 'string' ? remote.candidateType : undefined,
    proto: typeof local?.protocol === 'string' ? local.protocol : undefined,
    relayProto: typeof local?.relayProtocol === 'string' ? local.relayProtocol : undefined,
    rttMs: round((num(pair.currentRoundTripTime) ?? 0) * 1000) || undefined,
    outKbpsAvail: round((num(pair.availableOutgoingBitrate) ?? 0) / 1000) || undefined,
  };
}

interface Prev {
  bytes: number;
  packets: number;
  lost: number;
  concealed: number;
  samples: number;
  t: number;
}

/**
 * Resume un conjunto de informes WebRTC (los de las pistas de la sala) en un evento: retardo, pérdidas, jitter,
 * bitrate de entrada y salida, audio ocultado, resolución y fps del vídeo, y por qué se limita la calidad.
 * `prev` guarda los contadores anteriores para calcular el intervalo.
 */
export function summarizeStats(reports: ReportLike[], prev: Map<string, Prev>, nowMs: number): DiagFields {
  let outAudioKbps = 0;
  let inAudioKbps = 0;
  let outVideoKbps = 0;
  let inVideoKbps = 0;
  let inPackets = 0;
  let inLost = 0;
  let concealed = 0;
  let samples = 0;
  let jitterMax = 0;
  let remoteRtt: number | undefined;
  let remoteLoss: number | undefined;
  let outVideo: DiagFields = {};
  let inVideoFps: number | undefined;
  let inVideoHeight: number | undefined;
  let freezes = 0;
  let inVideoPackets = 0;
  let inVideoLost = 0;
  let audioCodec: string | undefined;
  let videoCodec: string | undefined;
  const seen = new Set<string>();
  const codecs = new Map<string, string>();
  for (const report of reports) {
    report.forEach((s) => {
      if (s.type === 'codec' && typeof s.id === 'string' && typeof s.mimeType === 'string') codecs.set(s.id, s.mimeType);
    });
  }
  const rate = (id: string, bytes: number, packets = 0, lost = 0, conc = 0, samp = 0) => {
    const p = prev.get(id);
    prev.set(id, { bytes, packets, lost, concealed: conc, samples: samp, t: nowMs });
    if (!p || nowMs <= p.t) return null;
    const secs = (nowMs - p.t) / 1000;
    return {
      kbps: ((bytes - p.bytes) * 8) / 1000 / secs,
      packets: Math.max(0, packets - p.packets),
      lost: Math.max(0, lost - p.lost),
      concealed: Math.max(0, conc - p.concealed),
      samples: Math.max(0, samp - p.samples),
    };
  };
  for (const report of reports) {
    report.forEach((s) => {
      const id = typeof s.id === 'string' ? s.id : '';
      if (!id || seen.has(id)) return;
      seen.add(id);
      const kind = s.kind ?? s.mediaType;
      const codec = typeof s.codecId === 'string' ? codecs.get(s.codecId) : undefined;
      if (s.type === 'outbound-rtp') {
        const r = rate(id, num(s.bytesSent) ?? 0);
        if (kind === 'audio') {
          if (r) outAudioKbps += r.kbps;
          audioCodec ??= codec;
        } else if (kind === 'video') {
          if (r) outVideoKbps += r.kbps;
          videoCodec ??= codec;
          const h = num(s.frameHeight);
          if (h && h > (num(outVideo.outHeight) ?? 0)) {
            outVideo = {
              outWidth: num(s.frameWidth),
              outHeight: h,
              outFps: round(num(s.framesPerSecond)),
              limitedBy: typeof s.qualityLimitationReason === 'string' ? s.qualityLimitationReason : undefined,
              encoder: typeof s.encoderImplementation === 'string' ? s.encoderImplementation : undefined,
            };
          }
        }
      } else if (s.type === 'inbound-rtp') {
        const r = rate(
          id,
          num(s.bytesReceived) ?? 0,
          num(s.packetsReceived) ?? 0,
          num(s.packetsLost) ?? 0,
          num(s.concealedSamples) ?? 0,
          num(s.totalSamplesReceived) ?? 0,
        );
        jitterMax = Math.max(jitterMax, (num(s.jitter) ?? 0) * 1000);
        if (kind === 'audio') {
          audioCodec ??= codec;
          if (r) {
            inAudioKbps += r.kbps;
            inPackets += r.packets;
            inLost += r.lost;
            concealed += r.concealed;
            samples += r.samples;
          }
        } else if (kind === 'video') {
          videoCodec ??= codec;
          if (r) {
            inVideoKbps += r.kbps;
            inVideoPackets += r.packets;
            inVideoLost += r.lost;
          }
          inVideoFps = Math.max(inVideoFps ?? 0, num(s.framesPerSecond) ?? 0) || undefined;
          inVideoHeight = Math.max(inVideoHeight ?? 0, num(s.frameHeight) ?? 0) || undefined;
          freezes += num(s.freezeCount) ?? 0;
        }
      } else if (s.type === 'remote-inbound-rtp' && kind === 'audio') {
        remoteRtt = num(s.roundTripTime) !== undefined ? (num(s.roundTripTime) as number) * 1000 : remoteRtt;
        remoteLoss = num(s.fractionLost) !== undefined ? (num(s.fractionLost) as number) * 100 : remoteLoss;
      }
    });
  }
  const total = inPackets + inLost;
  const videoTotal = inVideoPackets + inVideoLost;
  return {
    outAudioKbps: round(outAudioKbps) || undefined,
    inAudioKbps: round(inAudioKbps) || undefined,
    outVideoKbps: round(outVideoKbps) || undefined,
    inVideoKbps: round(inVideoKbps) || undefined,
    inLossPct: total > 0 ? round((inLost / total) * 100, 1) : undefined,
    outLossPct: round(remoteLoss, 1),
    concealedPct: samples > 0 ? round((concealed / samples) * 100, 1) : undefined,
    jitterMaxMs: round(jitterMax) || undefined,
    rttMs: round(remoteRtt),
    audioCodec,
    videoCodec,
    ...outVideo,
    inVideoFps: round(inVideoFps),
    inVideoHeight,
    inVideoLossPct: videoTotal > 0 ? round((inVideoLost / videoTotal) * 100, 1) : undefined,
    freezes: freezes || undefined,
  };
}

async function collectReports(room: Room): Promise<ReportLike[]> {
  const tracks: Array<{ getRTCStatsReport?: () => Promise<RTCStatsReport | undefined> }> = [];
  room.localParticipant.trackPublications.forEach((pub) => {
    if (pub.track) tracks.push(pub.track as never);
  });
  room.remoteParticipants.forEach((p) =>
    p.trackPublications.forEach((pub) => {
      if (pub.track) tracks.push(pub.track as never);
    }),
  );
  const reports = await Promise.all(
    tracks.map((t) => (typeof t.getRTCStatsReport === 'function' ? t.getRTCStatsReport().catch(() => undefined) : undefined)),
  );
  return reports.filter((r): r is RTCStatsReport => Boolean(r)) as unknown as ReportLike[];
}

/** Lo último que se midió en la llamada (lo adjunta «Reportar problema»). */
let lastSummary: DiagFields | null = null;
let lastSummaryAt = 0;

/** Últimas cifras del motor nativo: el transporte y, del audio recibido, la persona que peor se oía. */
const lastNative = new Map<string, { at: number; fields: DiagFields }>();

function rememberNative(ev: string, fields: DiagFields, nowMs = Date.now()): void {
  if (ev === 'native_audio_in') {
    const prev = lastNative.get(ev);
    const worse = (f: DiagFields) => (num(f.lossPct) ?? 0) + (num(f.concealedPct) ?? 0);
    // Dentro del mismo intervalo se queda la peor; en uno nuevo, la nueva.
    if (prev && nowMs - prev.at < STATS_INTERVAL_MS && worse(prev.fields) >= worse(fields)) return;
  }
  lastNative.set(ev, { at: nowMs, fields });
}

/** Las cifras más recientes de la llamada (navegador o motor nativo), si son de hace menos de dos intervalos. */
export function recentCallStats(nowMs = Date.now()): DiagFields | null {
  const fresh = (at: number) => nowMs - at <= 2 * STATS_INTERVAL_MS;
  if (lastSummary && fresh(lastSummaryAt)) return lastSummary;
  const transport = lastNative.get('native_transport');
  const audio = lastNative.get('native_audio_in');
  const out: DiagFields = {};
  if (transport && fresh(transport.at)) Object.assign(out, transport.fields);
  if (audio && fresh(audio.at)) {
    const { peer, lossPct, jitterMs, concealedPct, bufferMs } = audio.fields;
    Object.assign(out, { worstPeer: peer, inLossPct: lossPct, jitterMs, concealedPct, bufferMs });
  }
  return Object.keys(out).length > 0 ? out : null;
}

interface EnergyPrev {
  energy: number;
  duration: number;
}

/**
 * Nivel medio del micrófono en el intervalo (`media-source` de audio: energía total / duración), en dBFS.
 * `null` si no hubo audio o es la primera muestra.
 */
export function micLevelDb(reports: ReportLike[], prev: { value: EnergyPrev | null }): number | null {
  let energy: number | undefined;
  let duration: number | undefined;
  for (const report of reports) {
    report.forEach((s) => {
      if (s.type === 'media-source' && s.kind === 'audio' && energy === undefined) {
        energy = num(s.totalAudioEnergy);
        duration = num(s.totalSamplesDuration);
      }
    });
  }
  if (energy === undefined || duration === undefined) return null;
  const before = prev.value;
  prev.value = { energy, duration };
  if (!before) return null;
  const dE = energy - before.energy;
  const dT = duration - before.duration;
  if (!(dT > 0) || !(dE > 0)) return null;
  return Math.round(10 * Math.log10(dE / dT) * 10) / 10;
}

/** Qué procesado aplica el navegador al micrófono (los flags de getUserMedia que de verdad quedaron). */
function micSettings(room: Room): DiagFields {
  const pub = [...room.localParticipant.trackPublications.values()].find((p) => p.source === 'microphone');
  const track = pub?.track?.mediaStreamTrack;
  if (!track || typeof track.getSettings !== 'function') return {};
  const st = track.getSettings() as MediaTrackSettings & { voiceIsolation?: boolean };
  return {
    ns: typeof st.noiseSuppression === 'boolean' ? st.noiseSuppression : undefined,
    aec: typeof st.echoCancellation === 'boolean' ? st.echoCancellation : undefined,
    agc: typeof st.autoGainControl === 'boolean' ? st.autoGainControl : undefined,
    voiceIsolation: typeof st.voiceIsolation === 'boolean' ? st.voiceIsolation : undefined,
    sampleRate: st.sampleRate,
    channels: st.channelCount,
    muted: pub?.isMuted,
  };
}

export interface CallStatsOptions {
  intervalMs?: number;
  /**
   * Escritorio: la voz va por el motor nativo y esta sala solo recibe las pantallas compartidas. Entonces se
   * apunta `watch_stats` (lo que llega a quien mira) y solo cuando llega vídeo.
   */
  watchOnly?: boolean;
  /** Ajustes del micrófono que la pista no dice (estéreo, limpiador con IA): se añaden a `mic_level`. */
  micInfo?: () => DiagFields;
}

/**
 * Apunta la ruta de conexión una vez y luego, cada `intervalMs` mientras la sala esté conectada, un resumen de
 * la llamada (`call_stats`) y del micrófono (`mic_level`), o solo lo recibido (`watch_stats`) con `watchOnly`.
 * Devuelve la función que lo para.
 */
export function startCallStats(room: Room, opts: CallStatsOptions = {}): () => void {
  const intervalMs = opts.intervalMs ?? STATS_INTERVAL_MS;
  const prev = new Map<string, Prev>();
  const energy = { value: null as EnergyPrev | null };
  let routeLogged = false;
  let stopped = false;
  const tick = async () => {
    if (stopped || room.state !== 'connected') return;
    try {
      const reports = await collectReports(room);
      if (stopped || reports.length === 0) return;
      const summary = summarizeStats(reports, prev, Date.now());
      if (opts.watchOnly) {
        if (!summary.inVideoKbps && !summary.inVideoFps) return;
        const bad = (num(summary.inVideoLossPct) ?? 0) >= 5 || (num(summary.freezes) ?? 0) > 0;
        diag(
          'pantalla',
          'watch_stats',
          {
            inVideoFps: summary.inVideoFps,
            inVideoHeight: summary.inVideoHeight,
            inVideoKbps: summary.inVideoKbps,
            inVideoLossPct: summary.inVideoLossPct,
            freezes: summary.freezes,
            jitterMaxMs: summary.jitterMaxMs,
            videoCodec: summary.videoCodec,
          },
          bad ? 'warn' : 'info',
        );
        return;
      }
      if (!routeLogged) {
        const route = reports.map(describeRoute).find((r) => Object.keys(r).length > 0);
        if (route) {
          routeLogged = true;
          diag('voz', 'ice_route', route);
        }
      }
      const peers = room.remoteParticipants.size;
      const bad = (num(summary.inLossPct) ?? 0) >= 5 || (num(summary.rttMs) ?? 0) >= 400 || (num(summary.concealedPct) ?? 0) >= 10;
      lastSummary = { ...summary, peers };
      lastSummaryAt = Date.now();
      diag('voz', 'call_stats', lastSummary, bad ? 'warn' : 'info');
      const avgDb = micLevelDb(reports, energy);
      const settings = micSettings(room);
      if (avgDb !== null || Object.keys(settings).length > 0) {
        // Muy bajo (< −50 dBFS de media mientras está abierto) suele ser el micrófono equivocado o sin ganancia.
        const quiet = avgDb !== null && avgDb < -50 && settings.muted === false;
        diag('audio', 'mic_level', { avgDb: avgDb ?? undefined, ...settings, ...(opts.micInfo?.() ?? {}) }, quiet ? 'warn' : 'info');
      }
    } catch {
      // las estadísticas nunca pueden romper la llamada
    }
  };
  const first = setTimeout(() => void tick(), 5000);
  const timer = setInterval(() => void tick(), intervalMs);
  return () => {
    stopped = true;
    clearTimeout(first);
    clearInterval(timer);
  };
}
