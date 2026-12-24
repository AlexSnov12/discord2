import { RoomServiceClient } from 'livekit-server-sdk';
import type { AppConfig } from './config.js';
import type { DB } from './db.js';
import { livekitRoomName } from './routes/media.js';

const API_TIMEOUT_MS = 4000;

/**
 * Renames a user's LiveKit participants (`user-<id>` and its `-viewer` twin) in every voice room,
 * so a call in progress shows the new display name without reconnecting (new tokens already carry
 * it). Best effort: a user who is not in a room, or an unreachable LiveKit, is simply skipped.
 * Returns how many participants were renamed.
 */
export async function renameLivekitParticipant(
  config: AppConfig,
  db: DB,
  userId: number,
  name: string,
  client: Pick<RoomServiceClient, 'listRooms' | 'updateParticipant'> = new RoomServiceClient(
    config.livekitInternalUrl,
    config.livekitApiKey,
    config.livekitApiSecret,
  ),
): Promise<number> {
  const withTimeout = <T>(promise: Promise<T>): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('LiveKit API timeout')), API_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
  };
  const voiceRooms = new Set(
    (db.prepare("SELECT id FROM channels WHERE type = 'voice'").all() as Array<{ id: number }>).map((c) =>
      livekitRoomName(c.id),
    ),
  );
  // Only rooms that exist right now (listRooms is one call; empty rooms are not listed).
  const rooms = (await withTimeout(client.listRooms())).map((r) => r.name).filter((n) => voiceRooms.has(n));
  const identity = `user-${userId}`;
  const results = await Promise.all(
    rooms.flatMap((room) =>
      [identity, `${identity}-viewer`].map((who) =>
        withTimeout(client.updateParticipant(room, who, { name })).then(
          () => 1,
          () => 0, // not in this room
        ),
      ),
    ),
  );
  return results.reduce<number>((n, r) => n + r, 0);
}

/**
 * Saca a un usuario (`user-<id>` y su gemelo `-viewer`) de las salas de voz de LiveKit al momento, sin esperar
 * a que LiveKit note que su conexión se cortó (unos 30 s). Lo usa `POST /api/voice/leave`, que manda la app
 * Android al quitarla de recientes en plena llamada. `keepRooms`: salas donde sigue desde otra sesión (otro
 * dispositivo), que no se tocan. Best effort, como renameLivekitParticipant. Devuelve cuántos sacó.
 */
export async function removeLivekitParticipant(
  config: AppConfig,
  db: DB,
  userId: number,
  keepRooms: ReadonlySet<string> = new Set(),
  client: Pick<RoomServiceClient, 'listRooms' | 'removeParticipant'> = new RoomServiceClient(
    config.livekitInternalUrl,
    config.livekitApiKey,
    config.livekitApiSecret,
  ),
): Promise<number> {
  const withTimeout = <T>(promise: Promise<T>): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('LiveKit API timeout')), API_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
  };
  const voiceRooms = new Set(
    (db.prepare("SELECT id FROM channels WHERE type = 'voice'").all() as Array<{ id: number }>).map((c) =>
      livekitRoomName(c.id),
    ),
  );
  const rooms = (await withTimeout(client.listRooms()))
    .map((r) => r.name)
    .filter((n) => voiceRooms.has(n) && !keepRooms.has(n));
  const identity = `user-${userId}`;
  const results = await Promise.all(
    rooms.flatMap((room) =>
      [identity, `${identity}-viewer`].map((who) =>
        withTimeout(client.removeParticipant(room, who)).then(
          () => 1,
          () => 0, // not in this room
        ),
      ),
    ),
  );
  return results.reduce<number>((n, r) => n + r, 0);
}
