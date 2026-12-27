import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DisconnectReason } from '@livekit/protocol';
import { AccessToken, TrackSource, TrackType, type WebhookEvent } from 'livekit-server-sdk';
import { buildApp } from '../src/index.js';
import { webhookEventToLine } from '../src/routes/livekitWebhook.js';
import { testConfig } from './helpers.js';

const CREATED_AT_SEC = 1_766_750_400;
const CREATED_AT_MS = CREATED_AT_SEC * 1000;

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'd2-lkwebhook-'));
  dirs.push(dir);
  return dir;
};

const readStoredLines = (dir: string) => {
  const files = readdirSync(dir).filter((n) => n.endsWith('.jsonl'));
  return files.flatMap((f) =>
    readFileSync(join(dir, f), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l)),
  );
};

async function signWebhookBody(body: string, apiKey: string, apiSecret: string): Promise<string> {
  const token = new AccessToken(apiKey, apiSecret, { ttl: '5m' });
  token.sha256 = createHash('sha256').update(body).digest('base64');
  return token.toJwt();
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('webhookEventToLine', () => {
  it('maps participant_joined for main and -viewer identities without leaking display names', () => {
    const main = webhookEventToLine({
      event: 'participant_joined',
      createdAt: BigInt(CREATED_AT_SEC),
      room: { name: 'voice-3' },
      participant: { identity: 'user-12', name: 'Nombre Visible', metadata: '{"ip":"1.2.3.4"}' },
    } as unknown as WebhookEvent);

    expect(main).toEqual({
      userId: 12,
      event: {
        area: 'servidor',
        ev: 'participant_joined',
        lvl: 'info',
        t: CREATED_AT_MS,
        d: { room: 'voice-3' },
      },
    });

    const viewer = webhookEventToLine({
      event: 'participant_joined',
      createdAt: BigInt(CREATED_AT_SEC),
      room: { name: 'voice-3' },
      participant: { identity: 'user-12-viewer', name: 'Nombre Visible' },
    } as unknown as WebhookEvent);

    expect(viewer).toEqual({
      userId: 12,
      event: {
        area: 'servidor',
        ev: 'participant_joined',
        lvl: 'info',
        t: CREATED_AT_MS,
        d: { room: 'voice-3', viewer: true },
      },
    });
  });

  it('maps participant_left reason, connected seconds and level (info on CLIENT_INITIATED, warn otherwise)', () => {
    const cleanExit = webhookEventToLine({
      event: 'participant_left',
      createdAt: BigInt(CREATED_AT_SEC),
      room: { name: 'voice-7' },
      participant: {
        identity: 'user-5',
        joinedAt: BigInt(CREATED_AT_SEC - 125),
        disconnectReason: DisconnectReason.CLIENT_INITIATED,
      },
    } as unknown as WebhookEvent);

    expect(cleanExit).toEqual({
      userId: 5,
      event: {
        area: 'servidor',
        ev: 'participant_left',
        lvl: 'info',
        t: CREATED_AT_MS,
        d: { room: 'voice-7', reason: 'CLIENT_INITIATED', secs: 125 },
      },
    });

    const dropped = webhookEventToLine({
      event: 'participant_left',
      createdAt: BigInt(CREATED_AT_SEC),
      room: { name: 'voice-7' },
      participant: {
        identity: 'user-5-viewer',
        joinedAt: BigInt(CREATED_AT_SEC - 42),
        disconnectReason: DisconnectReason.SIGNAL_CLOSE,
      },
    } as unknown as WebhookEvent);

    expect(dropped).toEqual({
      userId: 5,
      event: {
        area: 'servidor',
        ev: 'participant_left',
        lvl: 'warn',
        t: CREATED_AT_MS,
        d: { room: 'voice-7', viewer: true, reason: 'SIGNAL_CLOSE', secs: 42 },
      },
    });

    const unknownReason = webhookEventToLine({
      event: 'participant_left',
      createdAt: BigInt(CREATED_AT_SEC),
      room: { name: 'voice-7' },
      participant: {
        identity: 'user-5',
        joinedAt: 0n,
        disconnectReason: DisconnectReason.UNKNOWN_REASON,
      },
    } as unknown as WebhookEvent);

    expect(unknownReason).toEqual({
      userId: 5,
      event: {
        area: 'servidor',
        ev: 'participant_left',
        lvl: 'warn',
        t: CREATED_AT_MS,
        d: { room: 'voice-7' },
      },
    });
  });

  it('marks participant_connection_aborted as warn', () => {
    const aborted = webhookEventToLine({
      event: 'participant_connection_aborted',
      createdAt: BigInt(CREATED_AT_SEC),
      room: { name: 'voice-2' },
      participant: { identity: 'user-9' },
    } as unknown as WebhookEvent);

    expect(aborted).toEqual({
      userId: 9,
      event: {
        area: 'servidor',
        ev: 'participant_connection_aborted',
        lvl: 'warn',
        t: CREATED_AT_MS,
        d: { room: 'voice-2' },
      },
    });
  });

  it('maps track_published and track_unpublished fields for audio and video tracks', () => {
    const mic = webhookEventToLine({
      event: 'track_published',
      createdAt: BigInt(CREATED_AT_SEC),
      room: { name: 'voice-4' },
      participant: { identity: 'user-3' },
      track: {
        source: TrackSource.MICROPHONE,
        type: TrackType.AUDIO,
        mimeType: 'audio/opus',
        simulcast: false,
        width: 0,
        height: 0,
      },
    } as unknown as WebhookEvent);

    expect(mic).toEqual({
      userId: 3,
      event: {
        area: 'servidor',
        ev: 'track_published',
        lvl: 'info',
        t: CREATED_AT_MS,
        d: {
          room: 'voice-4',
          source: 'MICROPHONE',
          type: 'AUDIO',
          mime: 'audio/opus',
          simulcast: false,
        },
      },
    });

    const screen = webhookEventToLine({
      event: 'track_unpublished',
      createdAt: BigInt(CREATED_AT_SEC),
      room: { name: 'voice-4' },
      participant: { identity: 'user-3' },
      track: {
        source: TrackSource.SCREEN_SHARE,
        type: TrackType.VIDEO,
        mimeType: 'video/VP8',
        simulcast: true,
        width: 1920,
        height: 1080,
      },
    } as unknown as WebhookEvent);

    expect(screen).toEqual({
      userId: 3,
      event: {
        area: 'servidor',
        ev: 'track_unpublished',
        lvl: 'info',
        t: CREATED_AT_MS,
        d: {
          room: 'voice-4',
          source: 'SCREEN_SHARE',
          type: 'VIDEO',
          mime: 'video/VP8',
          simulcast: true,
          width: 1920,
          height: 1080,
        },
      },
    });
  });

  it('maps room_started and room_finished with userId 0 and duration when available', () => {
    const started = webhookEventToLine({
      event: 'room_started',
      createdAt: BigInt(CREATED_AT_SEC),
      room: { name: 'voice-1', creationTime: BigInt(CREATED_AT_SEC) },
    } as unknown as WebhookEvent);

    expect(started).toEqual({
      userId: 0,
      event: {
        area: 'servidor',
        ev: 'room_started',
        lvl: 'info',
        t: CREATED_AT_MS,
        d: { room: 'voice-1' },
      },
    });

    const finished = webhookEventToLine({
      event: 'room_finished',
      createdAt: BigInt(CREATED_AT_SEC),
      room: { name: 'voice-1', creationTime: BigInt(CREATED_AT_SEC - 600) },
    } as unknown as WebhookEvent);

    expect(finished).toEqual({
      userId: 0,
      event: {
        area: 'servidor',
        ev: 'room_finished',
        lvl: 'info',
        t: CREATED_AT_MS,
        d: { room: 'voice-1', secs: 600 },
      },
    });
  });

  it('ignores non-call events such as egress or ingress', () => {
    expect(
      webhookEventToLine({
        event: 'egress_started',
        createdAt: BigInt(CREATED_AT_SEC),
        room: { name: 'voice-1' },
      } as unknown as WebhookEvent),
    ).toBeNull();
    expect(
      webhookEventToLine({
        event: 'ingress_ended',
        createdAt: BigInt(CREATED_AT_SEC),
      } as unknown as WebhookEvent),
    ).toBeNull();
  });
});

describe('POST /api/livekit/webhook', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()?.close();
  });

  const makeApp = async (enabled = true) => {
    const dir = tempDir();
    const base = testConfig();
    const config = testConfig({ clientLogs: { ...base.clientLogs, enabled, dir } });
    const app = buildApp(config);
    await app.ready();
    apps.push(app);
    return { app, config, dir };
  };

  it('verifies a signed LiveKit webhook without user session and stores the diagnostic line', async () => {
    const { app, config, dir } = await makeApp(true);
    const nowSec = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      event: 'participant_left',
      id: 'EV_test_1',
      createdAt: String(nowSec),
      room: { sid: 'RM_1', name: 'voice-7', creationTime: String(nowSec - 500) },
      participant: {
        sid: 'PA_1',
        identity: 'user-42',
        name: 'Ana Secreta',
        joinedAt: String(nowSec - 300),
        disconnectReason: 'CONNECTION_TIMEOUT',
      },
    });
    const jwt = await signWebhookBody(rawBody, config.livekitApiKey, config.livekitApiSecret);

    const res = await app.inject({
      method: 'POST',
      url: '/api/livekit/webhook',
      headers: {
        'content-type': 'application/webhook+json',
        authorization: jwt,
      },
      payload: rawBody,
    });

    expect(res.statusCode).toBe(204);
    const lines = readStoredLines(dir);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      u: 42,
      area: 'servidor',
      ev: 'participant_left',
      lvl: 'warn',
      t: nowSec * 1000,
      d: { room: 'voice-7', reason: 'CONNECTION_TIMEOUT', secs: 300 },
      cli: { platform: 'servidor', version: null, os: null },
    });
    expect(JSON.stringify(lines[0])).not.toContain('Ana Secreta');

    // Signed track_published from a -viewer participant + ignored egress event
    const trackBody = JSON.stringify({
      event: 'track_published',
      id: 'EV_test_track',
      createdAt: String(nowSec),
      room: { name: 'voice-7' },
      participant: { identity: 'user-8-viewer', name: 'Luis' },
      track: {
        sid: 'TR_1',
        type: 'VIDEO',
        source: 'SCREEN_SHARE',
        mimeType: 'video/VP8',
        simulcast: true,
        width: 1920,
        height: 1080,
      },
    });
    const trackRes = await app.inject({
      method: 'POST',
      url: '/api/livekit/webhook',
      headers: {
        'content-type': 'application/webhook+json; charset=utf-8',
        authorization: await signWebhookBody(trackBody, config.livekitApiKey, config.livekitApiSecret),
      },
      payload: trackBody,
    });
    expect(trackRes.statusCode).toBe(204);

    const egressBody = JSON.stringify({
      event: 'egress_started',
      id: 'EV_test_egress',
      createdAt: String(nowSec),
    });
    const egressRes = await app.inject({
      method: 'POST',
      url: '/api/livekit/webhook',
      headers: {
        'content-type': 'application/webhook+json',
        authorization: await signWebhookBody(egressBody, config.livekitApiKey, config.livekitApiSecret),
      },
      payload: egressBody,
    });
    expect(egressRes.statusCode).toBe(204);

    const allLines = readStoredLines(dir);
    expect(allLines).toHaveLength(2);
    expect(allLines[1]).toMatchObject({
      u: 8,
      area: 'servidor',
      ev: 'track_published',
      lvl: 'info',
      d: {
        room: 'voice-7',
        viewer: true,
        source: 'SCREEN_SHARE',
        type: 'VIDEO',
        mime: 'video/VP8',
        simulcast: true,
        width: 1920,
        height: 1080,
      },
    });
  });

  it('returns 401 and stores nothing when signature or body hash is invalid or missing', async () => {
    const { app, config, dir } = await makeApp(true);
    const nowSec = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      event: 'room_started',
      id: 'EV_test_2',
      createdAt: String(nowSec),
      room: { name: 'voice-1' },
    });

    // Missing Authorization header
    const noAuth = await app.inject({
      method: 'POST',
      url: '/api/livekit/webhook',
      headers: { 'content-type': 'application/webhook+json' },
      payload: rawBody,
    });
    expect(noAuth.statusCode).toBe(401);

    // Wrong secret
    const badSecretJwt = await signWebhookBody(rawBody, config.livekitApiKey, 'wrong-secret-wrong-secret-wrong-0001');
    const badSecret = await app.inject({
      method: 'POST',
      url: '/api/livekit/webhook',
      headers: { 'content-type': 'application/webhook+json', authorization: badSecretJwt },
      payload: rawBody,
    });
    expect(badSecret.statusCode).toBe(401);

    // Tampered body (sha256 mismatch)
    const validJwt = await signWebhookBody(rawBody, config.livekitApiKey, config.livekitApiSecret);
    const tampered = await app.inject({
      method: 'POST',
      url: '/api/livekit/webhook',
      headers: { 'content-type': 'application/webhook+json', authorization: validJwt },
      payload: `${rawBody} `,
    });
    expect(tampered.statusCode).toBe(401);

    expect(readdirSync(dir)).toEqual([]);
  });

  it('returns 404 and stores nothing when client logs are disabled', async () => {
    const { app, config, dir } = await makeApp(false);
    const nowSec = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      event: 'room_started',
      id: 'EV_test_3',
      createdAt: String(nowSec),
      room: { name: 'voice-1' },
    });
    const jwt = await signWebhookBody(rawBody, config.livekitApiKey, config.livekitApiSecret);

    const res = await app.inject({
      method: 'POST',
      url: '/api/livekit/webhook',
      headers: { 'content-type': 'application/webhook+json', authorization: jwt },
      payload: rawBody,
    });

    expect(res.statusCode).toBe(404);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('rejects payloads larger than 64 KB', async () => {
    const { app, config, dir } = await makeApp(true);
    const rawBody = JSON.stringify({
      event: 'room_started',
      room: { name: 'voice-1', metadata: 'x'.repeat(70 * 1024) },
    });
    const jwt = await signWebhookBody(rawBody, config.livekitApiKey, config.livekitApiSecret);

    const res = await app.inject({
      method: 'POST',
      url: '/api/livekit/webhook',
      headers: { 'content-type': 'application/webhook+json', authorization: jwt },
      payload: rawBody,
    });

    expect(res.statusCode).toBe(413);
    expect(readdirSync(dir)).toEqual([]);
  });
});
