import { describe, expect, it } from 'vitest';
import { fileTitle, fetchMediaTitle } from '../src/mediaTitle.js';
import { testConfig } from './helpers.js';
import { createFakeYtDlp } from './fakeYtDlp.js';

describe('media titles for links added without one', () => {
  it('uses the file name of direct media links', () => {
    expect(fileTitle(new URL('https://example.com/musica/Mi%20canci%C3%B3n_final.mp3'))).toBe('Mi canción final');
    expect(fileTitle(new URL('https://example.com/watch?v=1'))).toBeNull();
  });

  it('returns null when yt-dlp cannot tell', async () => {
    const fake = createFakeYtDlp(); // nothing set: the fake exits with an error
    expect(await fetchMediaTitle(testConfig({ ytDlpPath: fake.bin }), new URL('https://youtu.be/dQw4w9WgXcQ'))).toBeNull();
  });
});
