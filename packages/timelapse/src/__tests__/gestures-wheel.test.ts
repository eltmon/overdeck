import { describe, expect, it } from 'vitest';
import { wheelAction, zoomHintText, type WheelZoomMode } from '../core/gestures.js';

describe('wheelAction (PAN-6688 D27)', () => {
  const modes: WheelZoomMode[] = ['modifier', 'always'];
  for (const mode of modes) {
    for (const ctrlKey of [false, true]) {
      for (const metaKey of [false, true]) {
        for (const engaged of [false, true]) {
          const expected = mode === 'always' || ctrlKey || metaKey || engaged ? 'zoom' : 'scroll';
          it(`mode=${mode} ctrl=${ctrlKey} meta=${metaKey} engaged=${engaged} -> ${expected}`, () => {
            expect(wheelAction({ ctrlKey, metaKey }, engaged, mode)).toBe(expected);
          });
        }
      }
    }
  }

  it('scrolls only for a plain wheel over an unengaged player in modifier mode', () => {
    expect(wheelAction({ ctrlKey: false, metaKey: false }, false, 'modifier')).toBe('scroll');
  });
});

describe('zoomHintText (PAN-6688 D29)', () => {
  it('uses ⌘ on Apple platforms', () => {
    expect(zoomHintText('MacIntel')).toBe('⌘ + scroll to zoom, or click the timelapse first');
    expect(zoomHintText('iPhone').startsWith('⌘')).toBe(true);
    expect(zoomHintText('iPad').startsWith('⌘')).toBe(true);
  });

  it('uses Ctrl elsewhere', () => {
    expect(zoomHintText('Linux x86_64')).toBe('Ctrl + scroll to zoom, or click the timelapse first');
    expect(zoomHintText('Win32').startsWith('Ctrl')).toBe(true);
    expect(zoomHintText('').startsWith('Ctrl')).toBe(true);
  });
});
