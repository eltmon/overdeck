import { describe, expect, it } from 'vitest';

import { canGoBack, canGoForward, stepHistory, truncateOnNavigation } from '../restored-history.js';

const restored = (index: number) => ({ entries: ['a', 'b', 'c'], index });

describe('restored history (PAN-6037)', () => {
  it('walks back through saved entries with replace when Chromium has one entry', () => {
    const live = { navIndex: 0, navLength: 1 };
    expect(canGoBack(restored(2), live)).toBe(true);
    expect(canGoForward(restored(2), live)).toBe(false);
    const step = stepHistory(restored(2), live, -1);
    expect(step.action).toEqual({ kind: 'replace', url: 'b' });
    expect(step.restored).toEqual(restored(1));
    expect(canGoForward(step.restored, live)).toBe(true);
  });

  it('uses Chromium history first and leaves the restored index alone', () => {
    const live = { navIndex: 1, navLength: 2 };
    const step = stepHistory(restored(2), live, -1);
    expect(step.action).toEqual({ kind: 'real-back' });
    expect(step.restored).toEqual(restored(2));
  });

  it('walks forward with replace, and with real forward when Chromium has a forward entry', () => {
    const forward = stepHistory(restored(0), { navIndex: 0, navLength: 1 }, 1);
    expect(forward.action).toEqual({ kind: 'replace', url: 'b' });
    expect(forward.restored).toEqual(restored(1));
    expect(stepHistory(restored(0), { navIndex: 0, navLength: 2 }, 1).action).toEqual({ kind: 'real-forward' });
  });

  it('does nothing at either end', () => {
    expect(stepHistory(restored(0), { navIndex: 0, navLength: 1 }, -1).action).toEqual({ kind: 'none' });
    expect(stepHistory(restored(2), { navIndex: 0, navLength: 1 }, 1).action).toEqual({ kind: 'none' });
    expect(stepHistory(null, { navIndex: 0, navLength: 1 }, -1).action).toEqual({ kind: 'none' });
    expect(canGoBack(null, { navIndex: 0, navLength: 1 })).toBe(false);
    expect(canGoForward(null, { navIndex: 0, navLength: 1 })).toBe(false);
  });

  it('does not walk saved forward entries once Chromium history has grown', () => {
    expect(canGoForward(restored(0), { navIndex: 1, navLength: 2 })).toBe(false);
  });

  it('truncates saved forward entries on a new real navigation', () => {
    expect(truncateOnNavigation(restored(1))).toEqual({ entries: ['a', 'b'], index: 1 });
  });
});
