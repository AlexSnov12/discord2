/** Item of the Jellyfin library, as the backend normalises it (`backend/src/jellyfin.ts`). */
export interface JellyfinItem {
  id: string;
  name: string;
  type: string;
  isFolder: boolean;
  playable: boolean;
  collectionType: string | null;
  seriesName: string | null;
  seasonName: string | null;
  indexNumber: number | null;
  parentIndexNumber: number | null;
  productionYear: number | null;
  runtimeSec: number | null;
  overview: string | null;
  childCount: number | null;
  hasImage: boolean;
}

export type JellyfinNowPlaying = Pick<
  JellyfinItem,
  'id' | 'name' | 'type' | 'seriesName' | 'seasonName' | 'indexNumber' | 'parentIndexNumber' | 'productionYear' | 'runtimeSec' | 'hasImage'
>;

/** Shared state of the activity (`jellyfin:state`): same clock model as the playlist. */
export interface JellyfinState {
  item: JellyfinNowPlaying | null;
  isPlaying: boolean;
  positionSec: number;
  updatedAtMs: number;
  startedBy: string | null;
}

export interface JellyfinStatus {
  configured: boolean;
  reachable: boolean;
  serverName?: string | null;
  version?: string | null;
  maxBitrate?: number;
  error?: string;
  message?: string;
}

export interface JellyfinTrack {
  index: number;
  label: string;
  language: string | null;
  isDefault: boolean;
}

export interface JellyfinPlayback {
  kind: 'direct' | 'hls';
  url: string;
  playSessionId: string;
  mediaSourceId: string;
  runtimeSec: number | null;
  audioTracks: JellyfinTrack[];
  subtitles: Array<JellyfinTrack & { url: string | null }>;
}

export const INITIAL_JELLYFIN: JellyfinState = {
  item: null,
  isPlaying: false,
  positionSec: 0,
  updatedAtMs: 0,
  startedBy: null,
};

export function normalizeJellyfinState(data: unknown): JellyfinState {
  const raw = (data && typeof data === 'object' ? (data as { state?: unknown }).state : null) as Record<string, unknown> | null;
  if (!raw || typeof raw !== 'object') return INITIAL_JELLYFIN;
  const item = raw.item && typeof raw.item === 'object' ? (raw.item as JellyfinNowPlaying) : null;
  return {
    item: item && typeof item.id === 'string' ? item : null,
    isPlaying: raw.isPlaying === true,
    positionSec: typeof raw.positionSec === 'number' && raw.positionSec >= 0 ? raw.positionSec : 0,
    updatedAtMs: typeof raw.updatedAtMs === 'number' ? raw.updatedAtMs : Date.now(),
    startedBy: typeof raw.startedBy === 'string' ? raw.startedBy : null,
  };
}

/** «Serie · T1E3 · Nombre» or «Película (2019)». */
export function jellyfinTitle(item: Pick<JellyfinItem, 'name' | 'seriesName' | 'indexNumber' | 'parentIndexNumber' | 'productionYear'>): string {
  if (item.seriesName) {
    const ep =
      item.parentIndexNumber !== null && item.indexNumber !== null
        ? `T${item.parentIndexNumber}E${item.indexNumber}`
        : item.indexNumber !== null
          ? `E${item.indexNumber}`
          : null;
    return [item.seriesName, ep, item.name].filter(Boolean).join(' · ');
  }
  return item.productionYear ? `${item.name} (${item.productionYear})` : item.name;
}

export const jellyfinImageUrl = (id: string, width = 320) => `/api/jellyfin/image/${id}?w=${width}`;
