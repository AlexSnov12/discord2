import { describe, it, expect } from 'vitest';
// @ts-expect-error -- Node built-in; the frontend has no @types/node (CSS `?raw` imports are empty in Vitest).
import { readFileSync } from 'node:fs';

// jsdom has no layout engine, so this guards the CSS rule itself: a percentage max-width on
// the image is cyclic inside the shrink-to-fit frame (the button), which then takes the photo's
// natural width and leaves an empty bordered strip to the right of the picture.
// Tests run from frontend/ (`npm --prefix frontend test`).
const css: string = readFileSync('src/styles.css', 'utf8');

/** Declarations of every rule whose selector list is exactly `selector`. */
function rules(selector: string): string[] {
  const out: string[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(css); m; m = re.exec(css)) {
    if (m[1]!.replace(/\/\*[\s\S]*?\*\//g, '').trim() === selector) out.push(m[2]!);
  }
  return out;
}

describe('chat image frame', () => {
  it('caps the frame, not the picture, so the frame hugs the photo', () => {
    const wrap = rules('.chat-image-wrap').join('\n');
    expect(wrap).toMatch(/max-width:\s*min\(420px,\s*100%\)/);
    expect(wrap).toMatch(/display:\s*inline-block/);

    const image = rules('.chat-image').join('\n');
    expect(image).toMatch(/max-width:\s*100%/);
    expect(image).toMatch(/max-height:\s*320px/);
    expect(image).not.toMatch(/max-width:\s*min\(/);
  });

  it('applies the chat zoom to the frame width and the picture height', () => {
    expect(rules('.chat-layout .chat-image-wrap').join('\n')).toMatch(/max-width:\s*min\(calc\(420px \* var\(--chat-scale\)\), 100%\)/);
    const scaledImage = rules('.chat-layout .chat-image').join('\n');
    expect(scaledImage).toMatch(/max-height:\s*calc\(320px \* var\(--chat-scale\)\)/);
    expect(scaledImage).not.toMatch(/max-width/);
  });
});
