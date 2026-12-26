import type { Room } from 'livekit-client';
import { diag, type DiagFields } from './diagLog.js';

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
          if (r) inVideoKbps += r.kbps;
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

/**
 * Apunta la ruta de conexión una vez y luego un resumen cada `intervalMs` mientras la sala esté conectada.
 * Devuelve la función que lo para.
 */
export function startCallStats(room: Room, intervalMs = STATS_INTERVAL_MS): () => void {
  const prev = new Map<string, Prev>();
  let routeLogged = false;
  let stopped = false;
  const tick = async () => {
    if (stopped || room.state !== 'connected') return;
    try {
      const reports = await collectReports(room);
      if (stopped || reports.length === 0) return;
      if (!routeLogged) {
        const route = reports.map(describeRoute).find((r) => Object.keys(r).length > 0);
        if (route) {
          routeLogged = true;
          diag('voz', 'ice_route', route);
        }
      }
      const summary = summarizeStats(reports, prev, Date.now());
      const peers = room.remoteParticipants.size;
      const bad = (num(summary.inLossPct) ?? 0) >= 5 || (num(summary.rttMs) ?? 0) >= 400 || (num(summary.concealedPct) ?? 0) >= 10;
      diag('voz', 'call_stats', { ...summary, peers }, bad ? 'warn' : 'info');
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
