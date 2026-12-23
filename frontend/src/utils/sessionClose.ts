/** WebSocket close codes that mean the session is no longer valid (see backend ws/roomHub.ts). */
export const CLOSE_UNAUTHORIZED = 4001;
export const CLOSE_SESSION_ENDED = 4002;
export const SESSION_CLOSE_CODES: ReadonlySet<number> = new Set([CLOSE_UNAUTHORIZED, CLOSE_SESSION_ENDED]);

/**
 * What the login screen says after the server ended the session over the WebSocket.
 * - `null` when this client signed out itself: going back to the login screen is the expected result.
 * - 4002 means the session was closed (logout here or on another device, password change).
 * - 4001 means it expired or is no longer valid.
 */
export function sessionCloseMessage(code: number, reason: string, signingOut: boolean): string | null {
  if (signingOut) return null;
  if (code === CLOSE_SESSION_ENDED || /revoc|revok|logout|cerr|ended/i.test(reason)) {
    return 'Tu sesión se cerró. Inicia sesión de nuevo.';
  }
  return 'Tu sesión expiró. Inicia sesión de nuevo.';
}
