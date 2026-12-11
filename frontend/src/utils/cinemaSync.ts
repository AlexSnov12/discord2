/**
 * Keeps a viewer of the Jellyfin cinema aligned with the shared clock without fighting the
 * network. Hard seeks are what made playback stutter: each one throws the buffer away and opens a
 * new request over a ~170 ms VPN round trip, so a viewer that fell 2 s behind while buffering
 * seeked, re-buffered, fell behind again… Now small drifts are absorbed by nudging the playback
 * rate, nothing is corrected while the player is still loading, and hard seeks are rare.
 */
export interface CinemaSyncInput {
  /** Where the local player is (s). */
  actualSec: number;
  /** Where the shared clock says everyone is (s). */
  expectedSec: number;
  /** The player is waiting for data (stalled or still loading). */
  buffering: boolean;
  /** Time since this player last did a hard seek (ms). */
  sinceLastSeekMs: number;
  /** Someone just played/paused/seeked: align now unless already close. */
  force: boolean;
}

export interface CinemaSyncPlan {
  /** Hard seek to this position, if set. */
  seekTo: number | null;
  /** Playback rate to apply (1 = normal). */
  rate: number;
}

/** Drift (s) tolerated after an explicit change before seeking. */
export const FORCE_SEEK_SEC = 0.75;
/** Drift (s) beyond which a hard seek is worth its re-buffering. */
export const HARD_SEEK_SEC = 6;
/** Drift (s) under which nothing is corrected. */
export const DEAD_ZONE_SEC = 0.4;
/** Minimum time between two automatic hard seeks (ms). */
export const SEEK_COOLDOWN_MS = 8000;
const MAX_RATE_DELTA = 0.08;

export function planCinemaSync(input: CinemaSyncInput): CinemaSyncPlan {
  const drift = input.expectedSec - input.actualSec; // > 0: this viewer is behind
  const abs = Math.abs(drift);
  if (input.force) {
    return abs > FORCE_SEEK_SEC ? { seekTo: input.expectedSec, rate: 1 } : { seekTo: null, rate: 1 };
  }
  // Still loading: correcting now only restarts the download.
  if (input.buffering) return { seekTo: null, rate: 1 };
  if (abs > HARD_SEEK_SEC && input.sinceLastSeekMs >= SEEK_COOLDOWN_MS) {
    return { seekTo: input.expectedSec, rate: 1 };
  }
  if (abs <= DEAD_ZONE_SEC) return { seekTo: null, rate: 1 };
  const delta = Math.max(-MAX_RATE_DELTA, Math.min(MAX_RATE_DELTA, drift * 0.03));
  return { seekTo: null, rate: Math.round((1 + delta) * 100) / 100 };
}
