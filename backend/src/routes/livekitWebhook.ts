import type { FastifyInstance } from 'fastify';
import { DisconnectReason } from '@livekit/protocol';
import { TrackSource, TrackType, WebhookReceiver, type WebhookEvent } from 'livekit-server-sdk';
import { ClientLogStore, MAX_BATCH_BYTES, type CleanEvent, type Level } from '../clientLogs.js';
import type { AppConfig } from '../config.js';

const ALLOWED_EVENTS = new Set([
  'participant_joined',
  'participant_left',
  'participant_connection_aborted',
  'track_published',
  'track_unpublished',
  'room_started',
  'room_finished',
]);

const PARTICIPANT_IDENTITY = /^user-([1-9]\d*)(-viewer)?$/;

export interface WebhookLogLine {
  userId: number;
  event: CleanEvent;
}

function toEpochSec(raw: bigint | number | string | undefined | null): number | null {
  if (raw === undefined || raw === null) return null;
  const n = typeof raw === 'bigint' ? Number(raw) : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n >= 1e11 ? n / 1000 : n;
}

function parseParticipantIdentity(identity: string | undefined): { userId: number; viewer: boolean } {
  if (typeof identity !== 'string') return { userId: 0, viewer: false };
  const match = PARTICIPANT_IDENTITY.exec(identity);
  if (!match?.[1]) return { userId: 0, viewer: false };
  const userId = Number(match[1]);
  if (!Number.isSafeInteger(userId) || userId <= 0) return { userId: 0, viewer: false };
  return { userId, viewer: match[2] === '-viewer' };
}

function disconnectReasonName(raw: unknown): string | undefined {
  if (typeof raw === 'number' && raw !== DisconnectReason.UNKNOWN_REASON) {
    const name = DisconnectReason[raw];
    return typeof name === 'string' ? name : undefined;
  }
  if (typeof raw === 'string' && raw.length > 0 && raw !== 'UNKNOWN_REASON') {
    return raw;
  }
  return undefined;
}

function trackSourceName(raw: unknown): string | undefined {
  if (typeof raw === 'number' && raw !== TrackSource.UNKNOWN) {
    const name = TrackSource[raw];
    return typeof name === 'string' ? name : undefined;
  }
  if (typeof raw === 'string' && raw.length > 0 && raw !== 'UNKNOWN') {
    return raw;
  }
  return undefined;
}

function trackTypeName(raw: unknown): string | undefined {
  if (typeof raw === 'number') {
    const name = TrackType[raw];
    return typeof name === 'string' ? name : undefined;
  }
  if (typeof raw === 'string' && raw.length > 0) {
    return raw;
  }
  return undefined;
}

/**
 * Maps a verified LiveKit webhook event into a single diagnostic log line (`area: 'servidor'`),
 * stripping display names, metadata, SIDs and anything outside the closed technical schema.
 * Returns `null` for events Concord does not track (egress, ingress, track_subscribed…).
 */
export function webhookEventToLine(event: WebhookEvent, now = Date.now()): WebhookLogLine | null {
  const ev = event?.event;
  if (typeof ev !== 'string' || !ALLOWED_EVENTS.has(ev)) return null;

  const { userId, viewer } = parseParticipantIdentity(event.participant?.identity);
  const createdAtSec = toEpochSec(event.createdAt);
  const t = createdAtSec !== null ? Math.round(createdAtSec * 1000) : now;

  const d: Record<string, string | number | boolean | null> = {};
  const roomName = event.room?.name?.trim();
  if (roomName) d.room = roomName;
  if (viewer) d.viewer = true;

  let reason: string | undefined;
  if (ev === 'participant_left') {
    reason = disconnectReasonName(event.participant?.disconnectReason);
    if (reason) d.reason = reason;
    const joinedAtSec = toEpochSec(event.participant?.joinedAt);
    if (createdAtSec !== null && joinedAtSec !== null) {
      d.secs = Math.max(0, Math.round(createdAtSec - joinedAtSec));
    }
  } else if (ev === 'track_published' || ev === 'track_unpublished') {
    const track = event.track;
    if (track) {
      const source = trackSourceName(track.source);
      if (source) d.source = source;
      const type = trackTypeName(track.type);
      if (type) d.type = type;
      const mime = track.mimeType?.trim();
      if (mime) d.mime = mime;
      if (typeof track.simulcast === 'boolean') d.simulcast = track.simulcast;
      if (typeof track.width === 'number' && Number.isFinite(track.width) && track.width > 0) {
        d.width = Math.round(track.width);
      }
      if (typeof track.height === 'number' && Number.isFinite(track.height) && track.height > 0) {
        d.height = Math.round(track.height);
      }
    }
  } else if (ev === 'room_finished') {
    const roomCreatedSec =
      toEpochSec(event.room?.creationTime) ??
      toEpochSec((event.room as { creationTimeMs?: bigint | number } | undefined)?.creationTimeMs);
    if (createdAtSec !== null && roomCreatedSec !== null) {
      d.secs = Math.max(0, Math.round(createdAtSec - roomCreatedSec));
    }
  }

  const lvl: Level =
    ev === 'participant_connection_aborted' || (ev === 'participant_left' && reason !== 'CLIENT_INITIATED')
      ? 'warn'
      : 'info';

  return {
    userId,
    event: Object.keys(d).length > 0 ? { area: 'servidor', ev, lvl, t, d } : { area: 'servidor', ev, lvl, t },
  };
}

/**
 * Receives signed LiveKit SFU webhooks (`POST /api/livekit/webhook`, `application/webhook+json`)
 * and appends one server-side diagnostic entry per room/participant/track event into `ClientLogStore`.
 */
export function registerLiveKitWebhookRoutes(
  app: FastifyInstance,
  config: AppConfig,
  store: ClientLogStore,
): void {
  const receiver = new WebhookReceiver(config.livekitApiKey, config.livekitApiSecret);

  app.register(async (scope) => {
    scope.addContentTypeParser(
      /^application\/webhook\+json\b/i,
      { parseAs: 'string', bodyLimit: MAX_BATCH_BYTES },
      (_request, body, done) => {
        done(null, body);
      },
    );

    scope.post('/api/livekit/webhook', { bodyLimit: MAX_BATCH_BYTES }, async (request, reply) => {
      if (!config.clientLogs.enabled) {
        return reply.code(404).send({ error: 'Los registros de diagnóstico están desactivados' });
      }
      const rawBody = typeof request.body === 'string' ? request.body : null;
      const authHeader = request.headers.authorization;
      if (rawBody === null || typeof authHeader !== 'string' || !authHeader.trim()) {
        return reply.code(401).send({ error: 'Invalid webhook signature' });
      }

      let event: WebhookEvent;
      try {
        event = await receiver.receive(rawBody, authHeader);
      } catch {
        return reply.code(401).send({ error: 'Invalid webhook signature' });
      }

      const line = webhookEventToLine(event);
      if (line) {
        try {
          await store.add(line.userId, {
            client: { platform: 'servidor' },
            events: [line.event],
          });
        } catch (err) {
          request.log.warn({ err }, 'livekit webhook: could not store event');
        }
      }
      return reply.code(204).send();
    });
  });
}
