import { describe, expect, it } from 'vitest';
import { CAPTION_LINES, CAPTION_MS, captionView, pushCaptions, type CaptionLine } from '../core/caption-stack.js';

describe('pushCaptions (PAN-6688 D36)', () => {
  it('appends in order and keeps the newest CAPTION_LINES', () => {
    let lines: CaptionLine[] = [];
    lines = pushCaptions(lines, ['a', 'b'], 0);
    lines = pushCaptions(lines, ['c', 'd', 'e'], 100);
    expect(CAPTION_LINES).toBe(4);
    expect(lines).toEqual([
      { text: 'b', start: 0 },
      { text: 'c', start: 100 },
      { text: 'd', start: 100 },
      { text: 'e', start: 100 },
    ]);
  });
});

describe('captionView (PAN-6688 D36)', () => {
  const lines: CaptionLine[] = [
    { text: 'old', start: 0 },
    { text: 'new', start: 0 },
  ];

  it('shows the newest line at 1 and older lines at 0.6 for the first 3.5 s', () => {
    for (const now of [0, 1000, 3500]) {
      expect(captionView(lines, now, false)).toEqual([
        { text: 'old', opacity: 0.6 },
        { text: 'new', opacity: 1 },
      ]);
    }
  });

  it('fades linearly to 0 over the last 0.5 s and drops the line at 4 s', () => {
    const view = captionView(lines, 3750, false);
    expect(view[0].opacity).toBeCloseTo(0.3, 6);
    expect(view[1].opacity).toBeCloseTo(0.5, 6);
    expect(captionView(lines, 3999, false)[1].opacity).toBeCloseTo(0.002, 6);
    expect(captionView(lines, CAPTION_MS, false)).toEqual([]);
  });

  it('keeps each line at its base opacity under reduced motion until 4 s', () => {
    expect(captionView(lines, 3900, true)).toEqual([
      { text: 'old', opacity: 0.6 },
      { text: 'new', opacity: 1 },
    ]);
    expect(captionView(lines, CAPTION_MS, true)).toEqual([]);
  });

  it('drops an expired older line while the newest still shows', () => {
    const mixed: CaptionLine[] = [
      { text: 'gone', start: 0 },
      { text: 'here', start: 2000 },
    ];
    expect(captionView(mixed, 4500, false)).toEqual([{ text: 'here', opacity: 1 }]);
  });
});
