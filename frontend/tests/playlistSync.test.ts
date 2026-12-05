import { describe, it, expect } from 'vitest';
import {
  computeExpectedPosition,
  extractYouTubeId,
  shouldCorrectDrift,
  classifyMediaUrl,
} from '../src/utils/playlistSync.js';

describe('playlistSync', () => {
  it('extracts YouTube video IDs from standard and short URLs', () => {
    expect(extractYouTubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(extractYouTubeId('https://youtu.be/dQw4w9WgXcQ?t=10')).toBe('dQw4w9WgXcQ');
    expect(extractYouTubeId('https://example.com/song.mp3')).toBeNull();
  });

  it('extracts YouTube IDs from music, embed, and shorts URLs while rejecting non-HTTP URLs', () => {
    expect(extractYouTubeId('https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RD123')).toBe('dQw4w9WgXcQ');
    expect(extractYouTubeId('https://www.youtube.com/embed/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(extractYouTubeId('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(extractYouTubeId('javascript:alert(1)')).toBeNull();
    expect(extractYouTubeId('not a url')).toBeNull();
  });

  it('computes latency-compensated playback position only when playing', () => {
    expect(computeExpectedPosition(10, true, 1000, 3500)).toBeCloseTo(12.5);
    expect(computeExpectedPosition(10, false, 1000, 3500)).toBe(10);
  });

  it('clamps elapsed time at zero when client clock lags behind server updatedAtMs', () => {
    expect(computeExpectedPosition(25, true, 5000, 4200)).toBe(25);
    expect(computeExpectedPosition(-3, false, 1000, 2000)).toBe(0);
  });

  it('flags drift correction only when difference exceeds 1.5s threshold', () => {
    expect(shouldCorrectDrift(10.0, 11.4)).toBe(false);
    expect(shouldCorrectDrift(10.0, 11.5)).toBe(false);
    expect(shouldCorrectDrift(10.0, 11.6)).toBe(true);
    expect(shouldCorrectDrift(14.0, 12.0)).toBe(true);
  });

  it('classifies YouTube, direct audio, direct video, and invalid URLs', () => {
    expect(classifyMediaUrl('https://youtu.be/dQw4w9WgXcQ')).toEqual({
      kind: 'youtube',
      youtubeId: 'dQw4w9WgXcQ',
    });
    expect(classifyMediaUrl('https://cdn.example.com/track.mp3?token=abc')).toEqual({
      kind: 'audio',
      youtubeId: null,
    });
    expect(classifyMediaUrl('https://cdn.example.com/clip.mp4')).toEqual({
      kind: 'video',
      youtubeId: null,
    });
    expect(classifyMediaUrl('ftp://example.com/file.mp3')).toEqual({
      kind: 'unsupported',
      youtubeId: null,
    });
  });
});
