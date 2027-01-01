import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { connect } from 'node:net';
import WebSocket from 'ws';
import { buildApp } from '../src/index.js';
import { registerAndGetCookie, testConfig } from './helpers.js';

/** Masked, empty text frame with the reserved bits RSV2 and RSV3 set: always a protocol error. */
const BAD_FRAME = Buffer.from([0xb1, 0x80, 0, 0, 0, 0]);
const ORIGIN = 'https://chat.example.com';

/**
 * An error event nobody listens to ends the process in production; here Vitest would only report it at
 * the end, so each test collects them and checks there were none.
 */
describe('WebSocket connections that are refused', () => {
  let app: FastifyInstance;
  let port: number;
  let uncaught: unknown[];
  let previous: NodeJS.UncaughtExceptionListener[];
  const onUncaught = (err: unknown) => void uncaught.push(err);

  beforeEach(async () => {
    uncaught = [];
    previous = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', onUncaught);
    app = buildApp(testConfig({ allowedOrigins: [ORIGIN], wsMaxConnectionsPerUser: 1 }), ':memory:');
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    port = address.port;
  });

  afterEach(async () => {
    await app.close();
    process.removeListener('uncaughtException', onUncaught);
    for (const listener of previous) process.on('uncaughtException', listener);
  });

  /** Sends the handshake and the bad frame in one write, and resolves with the reply once the server hangs up. */
  const upgradeWithBadFrame = (path: string, headers: string[] = []) =>
    new Promise<string>((resolve) => {
      let reply = '';
      const socket = connect(port, '127.0.0.1', () => {
        const handshake = [
          `GET ${path} HTTP/1.1`,
          'Host: localhost',
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          ...headers,
        ];
        socket.write(Buffer.concat([Buffer.from(`${handshake.join('\r\n')}\r\n\r\n`), BAD_FRAME]));
      });
      socket.on('data', (chunk) => (reply += chunk.toString('latin1')));
      socket.on('error', () => {});
      socket.on('end', () => socket.end());
      socket.on('close', () => resolve(reply));
    });

  const expectServerAlive = async () => {
    expect(uncaught).toEqual([]);
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    expect(res.status).toBe(200);
  };

  it('survives a bad frame without a session', async () => {
    expect(await upgradeWithBadFrame('/ws')).toContain('101 Switching Protocols');
    await expectServerAlive();
  });

  it('survives a bad frame from a forbidden origin', async () => {
    expect(await upgradeWithBadFrame('/ws', ['Origin: https://evil.example.com'])).toContain('101 Switching Protocols');
    await expectServerAlive();
  });

  it('survives a bad frame over the connection limit', async () => {
    const cookie = await registerAndGetCookie(app, 'ana');
    const first = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } });
    await new Promise((resolve, reject) => first.once('message', resolve).once('error', reject));
    expect(await upgradeWithBadFrame('/ws', [`Cookie: ${cookie}`])).toContain('101 Switching Protocols');
    await expectServerAlive();
    first.terminate();
  });

  it('survives a bad frame on an accepted connection', async () => {
    const cookie = await registerAndGetCookie(app, 'ana');
    expect(await upgradeWithBadFrame('/ws', [`Cookie: ${cookie}`])).toContain('101 Switching Protocols');
    await expectServerAlive();
  });

  it.each(['//', '/other', '/wsx'])('drops an upgrade to %s without a reply', async (path) => {
    expect(await upgradeWithBadFrame(path)).toBe('');
    await expectServerAlive();
  });

  it('still accepts /ws with a query string', async () => {
    expect(await upgradeWithBadFrame('/ws?v=1')).toContain('101 Switching Protocols');
    await expectServerAlive();
  });
});
