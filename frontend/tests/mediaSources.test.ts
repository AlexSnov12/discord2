import { describe, it, expect } from 'vitest';
import {
  classifyMediaUrl,
  extractYouTubeId,
  extractYouTubePlaylistId,
  isTikTokUrl,
} from '../src/utils/playlistSync.js';

describe('YouTube Shorts', () => {
  it('plays Shorts with the YouTube iframe, with or without tracking params', () => {
    expect(classifyMediaUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toEqual({ kind: 'youtube', youtubeId: 'dQw4w9WgXcQ' });
    expect(classifyMediaUrl('https://youtube.com/shorts/dQw4w9WgXcQ?feature=share')).toEqual({ kind: 'youtube', youtubeId: 'dQw4w9WgXcQ' });
    expect(classifyMediaUrl('https://m.youtube.com/shorts/dQw4w9WgXcQ').kind).toBe('youtube');
    expect(extractYouTubeId('https://youtu.be/dQw4w9WgXcQ?si=abc')).toBe('dQw4w9WgXcQ');
  });

  it('rejects malformed Shorts ids', () => {
    expect(extractYouTubeId('https://www.youtube.com/shorts/short')).toBeNull();
  });
});

describe('TikTok', () => {
  it('classifies full and short TikTok links as tiktok (resolved by the backend relay)', () => {
    for (const url of [
      'https://www.tiktok.com/@alguien/video/7234567890123456789',
      'https://tiktok.com/@alguien/video/7234567890123456789?lang=es',
      'https://vm.tiktok.com/ZMabc123/',
      'https://vt.tiktok.com/ZSabc123/',
      'https://m.tiktok.com/v/7234567890123456789.html',
    ]) {
      expect(classifyMediaUrl(url)).toEqual({ kind: 'tiktok', youtubeId: null });
    }
  });

  it('does not treat look-alike hosts or other schemes as TikTok', () => {
    expect(isTikTokUrl('https://nottiktok.com/@a/video/1')).toBe(false);
    expect(isTikTokUrl('https://tiktok.com.evil.example/@a/video/1')).toBe(false);
    expect(isTikTokUrl('ftp://tiktok.com/x')).toBe(false);
    expect(classifyMediaUrl('javascript:alert(1)').kind).toBe('unsupported');
  });
});

describe('YouTube playlist links', () => {
  it('extracts the list id from playlist and watch links', () => {
    expect(extractYouTubePlaylistId('https://www.youtube.com/playlist?list=PLabcdefghijk123')).toBe('PLabcdefghijk123');
    expect(extractYouTubePlaylistId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLabcdefghijk123')).toBe('PLabcdefghijk123');
    expect(extractYouTubePlaylistId('https://music.youtube.com/playlist?list=OLAK5uy_abcdefghijk')).toBe('OLAK5uy_abcdefghijk');
  });

  it('ignores auto mixes, non-YouTube hosts and bad ids', () => {
    expect(extractYouTubePlaylistId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ')).toBeNull();
    expect(extractYouTubePlaylistId('https://example.com/playlist?list=PLabcdefghijk123')).toBeNull();
    expect(extractYouTubePlaylistId('https://www.youtube.com/playlist?list=x')).toBeNull();
    expect(extractYouTubePlaylistId('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBeNull();
  });
});
