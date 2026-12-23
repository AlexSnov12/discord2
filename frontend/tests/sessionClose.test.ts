import { describe, expect, it } from 'vitest';
import { SESSION_CLOSE_CODES, sessionCloseMessage } from '../src/utils/sessionClose.js';

describe('sessionCloseMessage', () => {
  it('says nothing when this client signed out itself', () => {
    expect(sessionCloseMessage(4002, 'Session ended', true)).toBeNull();
    expect(sessionCloseMessage(4001, 'Session expired', true)).toBeNull();
  });

  it('says the session was closed, not expired, for 4002', () => {
    expect(sessionCloseMessage(4002, 'Session ended', false)).toMatch(/se cerró/);
    expect(sessionCloseMessage(4002, '', false)).toMatch(/se cerró/);
  });

  it('says the session expired for 4001', () => {
    expect(sessionCloseMessage(4001, 'Session expired', false)).toMatch(/expiró/);
    expect(sessionCloseMessage(4001, 'Unauthorized', false)).toMatch(/expiró/);
  });

  it('only treats the session codes as session ends', () => {
    expect(SESSION_CLOSE_CODES.has(4001)).toBe(true);
    expect(SESSION_CLOSE_CODES.has(4002)).toBe(true);
    expect(SESSION_CLOSE_CODES.has(1006)).toBe(false);
  });
});
