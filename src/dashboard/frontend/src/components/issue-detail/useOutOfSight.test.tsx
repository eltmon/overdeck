import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useOutOfSight } from './useOutOfSight';

let report: (isIntersecting: boolean, top: number) => void;
let root: Element | Document | null | undefined;
let disconnected: boolean;

class Observer {
  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    root = options?.root;
    report = (isIntersecting, top) => act(() => {
      callback([{ isIntersecting, boundingClientRect: { top } } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    });
  }

  observe() {}

  disconnect() {
    disconnected = true;
  }
}

/** A shell whose top edge is at 100px, with the target and the element that asks in it. */
function issueShell() {
  const shell = document.createElement('div');
  shell.setAttribute('data-issue-scroller', '');
  shell.innerHTML = '<button data-target></button><span></span>';
  shell.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
  document.body.append(shell);
  return { shell, from: shell.querySelector('span')! };
}

describe('useOutOfSight (PAN-8234)', () => {
  beforeEach(() => {
    disconnected = false;
    vi.stubGlobal('IntersectionObserver', Observer);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it('is true only while the target is out of sight above the shell', () => {
    const { shell, from } = issueShell();
    const { result, unmount } = renderHook(() => useOutOfSight(from, '[data-target]'));
    expect(result.current).toBe(false);
    expect(root).toBe(shell);

    report(false, 40);
    expect(result.current).toBe(true);
    report(true, 110);
    expect(result.current).toBe(false);
    report(false, 900);
    expect(result.current).toBe(false);

    unmount();
    expect(disconnected).toBe(true);
  });

  it('is false where the browser has no IntersectionObserver', () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const { from } = issueShell();
    const { result } = renderHook(() => useOutOfSight(from, '[data-target]'));
    expect(result.current).toBe(false);
  });
});
