import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usePlaceInSight } from './usePlaceInSight';

let report: (ratio: number) => void;
let options: IntersectionObserverInit;
let resizeDock: () => void;
let running: number;

/** A shell with a place in the row and a message box of 90 px. */
function issueShell() {
  const shell = document.createElement('div');
  shell.setAttribute('data-issue-scroller', '');
  shell.innerHTML = '<span></span><div data-message-dock></div>';
  document.body.append(shell);
  const dock = shell.querySelector<HTMLElement>('[data-message-dock]')!;
  const size = { dock: 90 };
  Object.defineProperty(dock, 'offsetHeight', { get: () => size.dock });
  return { shell, size, place: shell.querySelector('span')! };
}

describe('usePlaceInSight (PAN-8265)', () => {
  beforeEach(() => {
    running = 0;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: (entries: object[]) => void, init: IntersectionObserverInit) {
        options = init;
        running += 1;
        report = (intersectionRatio) => act(() => callback([{ intersectionRatio }]));
      }

      observe() {}

      disconnect() { running -= 1; }
    });
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resizeDock = callback; }

      observe() {}

      disconnect() {}
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it('is true while nine tenths of the place are in sight', () => {
    const { shell, place } = issueShell();
    const { result } = renderHook(() => usePlaceInSight(place));
    expect(options.root).toBe(shell);
    expect(result.current).toBe(false);
    report(0.9);
    expect(result.current).toBe(true);
    report(0.89);
    expect(result.current).toBe(false);
  });

  it('leaves out what the message box covers, also when that gets another height', () => {
    const { place, size } = issueShell();
    const { unmount } = renderHook(() => usePlaceInSight(place));
    expect(options.rootMargin).toBe('0px 0px -90px 0px');
    size.dock = 240;
    resizeDock();
    expect(options.rootMargin).toBe('0px 0px -240px 0px');
    expect(running).toBe(1);
    unmount();
    expect(running).toBe(0);
  });

  it('is false without a place or a shell', () => {
    expect(renderHook(() => usePlaceInSight(null)).result.current).toBe(false);
    expect(renderHook(() => usePlaceInSight(document.createElement('span'))).result.current).toBe(false);
    expect(running).toBe(0);
  });
});
