import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from './config.js';
import { createLimiter, type Limiter } from './limiter.js';
import { killGroup, spawnGroup } from './processGroup.js';
import { sniffAudio, sniffImage, webpSize } from './stickerMedia.js';
import { cookieArgs, NO_GENERIC_EXTRACTOR } from './ytdlp.js';

/** Largest side of the animated WebP, as the stickers made from images. */
export const VIDEO_STICKER_SIZE = 512;

/**
 * Encodings tried in order until the WebP fits in the sticker byte limit: first the full
 * 512 px at ~15 fps, then smaller and choppier. Only the image is redone on a retry.
 */
export const VIDEO_LADDER = [
  { size: 512, fps: 15, quality: 55 },
  { size: 384, fps: 12, quality: 40 },
  { size: 320, fps: 10, quality: 30 },
  { size: 256, fps: 8, quality: 25 },
] as const;

export class VideoStickerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface VideoClip {
  /** Animated WebP, at most 512×512 and `stickerMaxImageBytes`. */
  image: Buffer;
  /** Ogg/Opus with the clip's audio, as long as the image; null when the video has none. */
  sound: Buffer | null;
  durationMs: number;
  width: number;
  height: number;
}

interface RunResult {
  ok: boolean;
  reason: 'exit' | 'timeout' | 'size' | 'spawn' | null;
  stdout: string;
}

/**
 * Runs a program with a deadline (SIGKILL), at a lower CPU priority with `nice` when set, and,
 * with `watch`, kills it as soon as the files in that folder go over `maxBytes`.
 */
export function runProcess(
  cmd: string,
  args: string[],
  opts: { timeoutMs: number; nice: number; watch?: { dir: string; maxBytes: number } },
): Promise<RunResult> {
  return new Promise((resolve) => {
    const [bin, argv] = opts.nice > 0 ? ['nice', ['-n', String(opts.nice), cmd, ...args]] : [cmd, args];
    let child;
    try {
      child = spawnGroup(bin, argv, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve({ ok: false, reason: 'spawn', stdout: '' });
      return;
    }
    let out = '';
    let settled = false;
    let poll: NodeJS.Timeout | undefined;
    const finish = (ok: boolean, reason: RunResult['reason']) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      // The whole group: yt-dlp's ffmpeg must not outlive a timeout or a size cut.
      if (!ok || (child.exitCode === null && child.signalCode === null)) killGroup(child);
      resolve({ ok, reason, stdout: out });
    };
    const timer = setTimeout(() => finish(false, 'timeout'), opts.timeoutMs);
    if (opts.watch) {
      const { dir, maxBytes } = opts.watch;
      poll = setInterval(() => {
        void folderBytes(dir).then((n) => n > maxBytes && finish(false, 'size'));
      }, 250);
    }
    child.stdout!.on('data', (chunk: Buffer) => {
      if (out.length < 64 * 1024) out += chunk.toString('utf8');
    });
    child.once('error', () => finish(false, 'spawn'));
    child.once('close', (code) => finish(code === 0, code === 0 ? null : 'exit'));
  });
}

async function folderBytes(dir: string): Promise<number> {
  let total = 0;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    total += (await stat(join(dir, name)).catch(() => ({ size: 0 }))).size;
  }
  return total;
}

/**
 * Input options for ffmpeg/ffprobe on files that come from users (uploads, downloaded clips, chat
 * files). ffmpeg picks the demuxer from the content, so an "mp4" that really is an HLS playlist or
 * an `ffconcat` list could make it open other local files or URLs. Only plain local files are
 * read (`file` protocol: no http, concat, subfile, data…), and only through the demuxers of real
 * video containers and GIF/APNG (names as ffmpeg lists them: `mov` covers mp4/m4a/3gp, `matroska`
 * covers webm). Put them before `-i` (ffmpeg) or the file name (ffprobe).
 */
export const SAFE_INPUT_FORMATS = 'mov,matroska,webm,gif,apng,avi,flv,mpegts,mpeg,ogg,asf';
export const SAFE_INPUT_ARGS: readonly string[] = ['-protocol_whitelist', 'file', '-format_whitelist', SAFE_INPUT_FORMATS];

const remaining = (deadline: number) => Math.max(1, deadline - Date.now());
const sec = (n: number) => n.toFixed(3);

/** Duration (s) and streams of a media file, or null when ffprobe cannot read it. */
export async function probeMedia(
  config: AppConfig,
  file: string,
  deadline: number,
): Promise<{ duration: number; hasVideo: boolean; hasAudio: boolean } | null> {
  const res = await runProcess(
    config.ffprobePath,
    ['-v', 'error', ...SAFE_INPUT_ARGS, '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', file],
    { timeoutMs: Math.min(15_000, remaining(deadline)), nice: config.stickerVideoNice },
  );
  if (!res.ok) return null;
  try {
    const data = JSON.parse(res.stdout) as { format?: { duration?: string }; streams?: Array<{ codec_type?: string }> };
    const duration = Number(data.format?.duration);
    const types = (data.streams ?? []).map((s) => s.codec_type);
    return {
      duration: Number.isFinite(duration) ? duration : 0,
      hasVideo: types.includes('video'),
      hasAudio: types.includes('audio'),
    };
  } catch {
    return null;
  }
}

/**
 * Converts `duration` seconds from `start` of a video into an animated WebP and, if it has
 * sound, an Ogg/Opus of exactly the same stretch (both outputs come from one `-ss/-t` cut).
 */
export async function convertClip(
  config: AppConfig,
  input: string,
  start: number,
  duration: number,
  hasAudio: boolean,
  deadline: number,
  crop: VideoCrop | null = null,
): Promise<VideoClip> {
  const dir = join(input, '..');
  const imageOut = join(dir, 'out.webp');
  const soundOut = join(dir, 'out.ogg');
  let sound: Buffer | null = null;
  for (let i = 0; i < VIDEO_LADDER.length; i++) {
    const step = VIDEO_LADDER[i]!;
    const withSound = hasAudio && i === 0;
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-ss', sec(start), '-t', sec(duration), ...SAFE_INPUT_ARGS, '-i', input,
      '-map', '0:v:0', '-an', '-sn',
      // Never upscales: a small video keeps its size.
      '-vf', `${cropFilter(crop)}fps=${step.fps},scale=w='min(${step.size},iw)':h='min(${step.size},ih)':force_original_aspect_ratio=decrease:flags=lanczos`,
      '-c:v', 'libwebp_anim', '-lossless', '0', '-quality', String(step.quality), '-compression_level', '4', '-loop', '0',
      imageOut,
      ...(withSound ? ['-map', '0:a:0', '-vn', '-sn', '-c:a', 'libopus', '-b:a', '48k', '-ac', '1', '-t', sec(duration), soundOut] : []),
    ];
    const res = await runProcess(config.ffmpegPath, args, { timeoutMs: remaining(deadline), nice: config.stickerVideoNice });
    if (!res.ok) {
      if (res.reason === 'timeout') throw new VideoStickerError(504, 'The conversion took too long');
      throw new VideoStickerError(422, 'The video could not be converted');
    }
    if (withSound) {
      const data = await readFile(soundOut).catch(() => null);
      const info = data ? sniffAudio(data) : null;
      // A clip whose audio is unreadable or too big still makes a (silent) sticker.
      sound = info && data!.length <= config.stickerMaxSoundBytes && info.durationMs <= config.stickerMaxSoundSec * 1000 ? data : null;
    }
    const image = await readFile(imageOut).catch(() => null);
    const kind = image ? sniffImage(image) : null;
    const size = image && kind?.ext === 'webp' ? webpSize(image) : null;
    if (!image || !size || size.width > VIDEO_STICKER_SIZE || size.height > VIDEO_STICKER_SIZE) {
      throw new VideoStickerError(422, 'The video could not be converted');
    }
    if (image.length <= config.stickerMaxImageBytes) {
      return { image, sound, durationMs: Math.round(duration * 1000), width: size.width, height: size.height };
    }
  }
  throw new VideoStickerError(422, 'The clip is too detailed to fit in a sticker; try a shorter one');
}

/** Part of the frame to keep, as fractions (0..1) of its width and height. */
export interface VideoCrop {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Reads a crop sent as "x,y,w,h" (fractions of the frame). Missing or empty means the whole frame;
 * anything malformed or outside the frame is refused.
 */
export function parseCrop(raw: unknown): VideoCrop | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const parts = typeof raw === 'string' ? raw.split(',') : Array.isArray(raw) ? raw : null;
  if (!parts || parts.length !== 4) throw new VideoStickerError(400, 'Invalid crop');
  const [x, y, w, h] = parts.map((p) => (typeof p === 'string' && p.trim() !== '' ? Number(p) : typeof p === 'number' ? p : NaN)) as [
    number,
    number,
    number,
    number,
  ];
  const ok =
    [x, y, w, h].every(Number.isFinite) && x >= 0 && y >= 0 && w >= 0.01 && h >= 0.01 && x + w <= 1.0001 && y + h <= 1.0001;
  if (!ok) throw new VideoStickerError(400, 'Invalid crop');
  return { x, y, w: Math.min(w, 1 - x), h: Math.min(h, 1 - y) };
}

const frac = (n: number) => n.toFixed(4);
/** ffmpeg filter (with its trailing comma) that keeps only the cropped part, or nothing. */
function cropFilter(crop: VideoCrop | null): string {
  if (!crop) return '';
  return `crop=w=iw*${frac(crop.w)}:h=ih*${frac(crop.h)}:x=iw*${frac(crop.x)}:y=ih*${frac(crop.y)},`;
}

/** Checks a requested stretch against the limits; `end` may be omitted for a whole short video. */
export function clipRange(
  maxSec: number,
  rawStart: unknown,
  rawEnd: unknown,
  videoDuration: number | null,
): { start: number; duration: number } {
  const start = rawStart === undefined || rawStart === '' ? 0 : Number(rawStart);
  let end = rawEnd === undefined || rawEnd === '' ? (videoDuration ?? NaN) : Number(rawEnd);
  if (!Number.isFinite(start) || start < 0) throw new VideoStickerError(400, 'Invalid start');
  if (videoDuration !== null && Number.isFinite(end)) end = Math.min(end, videoDuration);
  if (!Number.isFinite(end) || end <= start) throw new VideoStickerError(400, 'Choose a stretch of the video');
  const duration = end - start;
  if (duration > maxSec + 0.001) throw new VideoStickerError(400, `The stretch must last at most ${maxSec} s`);
  if (duration < 0.2) throw new VideoStickerError(400, 'The stretch is too short');
  return { start, duration: Math.min(duration, maxSec) };
}

export interface StickerVideoService {
  /** Whether ffmpeg and ffprobe answer (checked once). */
  available(): Promise<boolean>;
  fromUpload(userId: number, video: Buffer, start: unknown, end: unknown, crop?: unknown): Promise<VideoClip>;
  fromUrl(userId: number, url: string, start: unknown, end: unknown, crop?: unknown): Promise<VideoClip>;
}

/**
 * Stickers made from a video: one job at a time for the whole server (download + conversion),
 * a short queue, one job per person, and a temporary folder that is always removed.
 */
export function createStickerVideoService(config: AppConfig): StickerVideoService {
  const queue: Limiter = createLimiter(1, config.stickerVideoMaxQueue);
  const running = new Set<number>();
  let availability: Promise<boolean> | null = null;

  const available = () => {
    availability ??= Promise.all([
      runProcess(config.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-version'], { timeoutMs: 10_000, nice: 0 }),
      runProcess(config.ffprobePath, ['-version'], { timeoutMs: 10_000, nice: 0 }),
    ]).then(([a, b]) => a.ok && b.ok);
    return availability;
  };

  const job = async (userId: number, work: (dir: string, deadline: number) => Promise<VideoClip>): Promise<VideoClip> => {
    if (!(await available())) throw new VideoStickerError(503, 'Video stickers are not available on this server');
    if (running.has(userId)) throw new VideoStickerError(409, 'You are already converting a video');
    running.add(userId);
    try {
      const FULL = Symbol('full');
      const result = await queue.tryRun(async () => {
        const dir = await mkdtemp(join(tmpdir(), 'd2-sticker-video-'));
        try {
          return await work(dir, Date.now() + config.stickerVideoTimeoutMs);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }, FULL);
      if (result === FULL) throw new VideoStickerError(429, 'The server is busy converting other videos; try again in a moment');
      return result;
    } finally {
      running.delete(userId);
    }
  };

  const fromUpload = (userId: number, video: Buffer, start: unknown, end: unknown, rawCrop?: unknown) =>
    job(userId, async (dir, deadline) => {
      const crop = parseCrop(rawCrop);
      if (video.length === 0) throw new VideoStickerError(400, 'Send the video as the request body');
      if (video.length > config.stickerVideoMaxUploadBytes) throw new VideoStickerError(413, 'The video is too large');
      const input = join(dir, 'in.video');
      await writeFile(input, video, { mode: 0o600 });
      const info = await probeMedia(config, input, deadline);
      if (!info?.hasVideo) throw new VideoStickerError(400, 'That file is not a video');
      const range = clipRange(config.stickerVideoMaxSec, start, end, info.duration || null);
      return convertClip(config, input, range.start, range.duration, info.hasAudio, deadline, crop);
    });

  const fromUrl = (userId: number, url: string, start: unknown, end: unknown, rawCrop?: unknown) =>
    job(userId, async (dir, deadline) => {
      const crop = parseCrop(rawCrop);
      const range = clipRange(config.stickerVideoMaxSec, start, end, null);
      const from = range.start;
      const to = range.start + range.duration;
      // Only the chosen stretch is downloaded (≤480p), through the same route as the playlist.
      const res = await runProcess(
        config.ytDlpPath,
        [
          '--no-playlist', '--no-warnings', '--quiet', '--no-progress', '--no-part',
          ...NO_GENERIC_EXTRACTOR,
          ...cookieArgs(config),
          '--match-filter', '!is_live',
          '-f', 'bv*[height<=480]+ba/b[height<=480]/wv*+ba/w',
          '--download-sections', `*${sec(from)}-${sec(to)}`,
          '--force-keyframes-at-cuts',
          '--max-filesize', String(config.stickerVideoMaxDownloadBytes),
          '--merge-output-format', 'mkv',
          '-o', join(dir, 'clip.%(ext)s'),
          '--', url,
        ],
        { timeoutMs: remaining(deadline), nice: config.stickerVideoNice, watch: { dir, maxBytes: config.stickerVideoMaxDownloadBytes } },
      );
      if (!res.ok) {
        if (res.reason === 'size') throw new VideoStickerError(413, 'That video is too heavy to download');
        if (res.reason === 'timeout') throw new VideoStickerError(504, 'The download took too long');
        throw new VideoStickerError(502, 'The video could not be downloaded');
      }
      const name = (await readdir(dir)).find((n) => n.startsWith('clip.'));
      if (!name) throw new VideoStickerError(502, 'The video could not be downloaded');
      const input = join(dir, name);
      const info = await probeMedia(config, input, deadline);
      if (!info?.hasVideo) throw new VideoStickerError(422, 'That link has no video');
      // The downloaded piece already starts at the chosen point.
      const duration = Math.min(range.duration, info.duration || range.duration);
      return convertClip(config, input, 0, duration, info.hasAudio, deadline, crop);
    });

  return { available, fromUpload, fromUrl };
}
