/**
 * PAN-7480 WI-2: the saved place of a list, and what must not overwrite it.
 * happy-dom lays nothing out, so the scroller clamps like a browser by hand.
 */
import { useRef } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIST_SCROLL_GIVE_UP_MS, LIST_SCROLL_KEY, useListScroll } from '../useListScroll';

let contentHeight = 0;
const VIEW = 100;
const observers = new Set<() => void>();

/** The content got this high; the browser clamps the place and says so. */
function grow(height: number) {
  contentHeight = height;
  const scroller = screen.queryByTestId('scroller');
  if (scroller && scroller.scrollTop > Math.max(0, height - VIEW)) scroller.scrollTop = height;
  act(() => { for (const notify of [...observers]) notify(); });
}

let giveUp: () => void = () => {};
function List({ deck }: { deck: string | null }) {
  const ref = useRef<HTMLDivElement>(null);
  giveUp = useListScroll(ref, deck, 'issues');
  return <div ref={ref} data-testid="scroller"><div /></div>;
}

const top = () => screen.getByTestId('scroller').scrollTop;
/** The person scrolls: a wheel event, then the browser moves the list. */
const scrollTo = (place: number) => {
  fireEvent.wheel(screen.getByTestId('scroller'));
  screen.getByTestId('scroller').scrollTop = place;
};
const saved = () => JSON.parse(sessionStorage.getItem(LIST_SCROLL_KEY) ?? '{}') as Record<string, number>;

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
  contentHeight = 1000;
  const places = new WeakMap<Element, number>();
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return places.get(this) ?? 0; });
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, place: number) {
    const next = Math.max(0, Math.min(place, contentHeight - VIEW));
    if (next === (places.get(this) ?? 0)) return;
    places.set(this, next);
    this.dispatchEvent(new Event('scroll'));
  });
  vi.stubGlobal('ResizeObserver', class {
    private readonly notify: () => void;
    constructor(callback: () => void) { this.notify = callback; }
    observe() { observers.add(this.notify); }
    disconnect() { observers.delete(this.notify); }
  });
});

afterEach(() => {
  cleanup();
  observers.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('useListScroll', () => {
  it('keeps a place per project and brings it back', () => {
    const { rerender } = render(<List deck="alpha" />);
    scrollTo(300);
    rerender(<List deck="beta" />);
    expect(top()).toBe(0);
    scrollTo(120);
    rerender(<List deck="alpha" />);
    expect(top()).toBe(300);
    expect(saved()).toEqual({ 'issues:alpha': 300, 'issues:beta': 120 });
  });

  it('after a reload waits for the rows, and the clamp to a short list never overwrites the place', () => {
    sessionStorage.setItem(LIST_SCROLL_KEY, JSON.stringify({ 'issues:alpha': 300 }));
    contentHeight = 0;
    render(<List deck="alpha" />);
    expect(top()).toBe(0);
    grow(250);
    expect(top()).toBe(150);
    expect(saved()).toEqual({ 'issues:alpha': 300 });
    grow(1000);
    expect(top()).toBe(300);
    // From the first scroll on the place follows the list again.
    scrollTo(320);
    expect(saved()).toEqual({ 'issues:alpha': 320 });
  });

  it('stays when a line above the rows goes away after the place was reached', () => {
    sessionStorage.setItem(LIST_SCROLL_KEY, JSON.stringify({ 'issues:alpha': 300 }));
    render(<List deck="alpha" />);
    // The browser keeps the rows where they are, so it moves the place by the line's height.
    screen.getByTestId('scroller').scrollTop = 276;
    grow(976);
    expect(top()).toBe(300);
    expect(saved()).toEqual({ 'issues:alpha': 300 });
  });

  it.each(['wheel', 'keyDown', 'pointerDown'] as const)('a %s in the list ends the wait', (event) => {
    sessionStorage.setItem(LIST_SCROLL_KEY, JSON.stringify({ 'issues:alpha': 300 }));
    contentHeight = 150;
    render(<List deck="alpha" />);
    fireEvent[event](screen.getByTestId('scroller'));
    grow(1000);
    expect(top()).toBe(50);
    scrollTo(70);
    expect(saved()).toEqual({ 'issues:alpha': 70 });
  });

  it('gives up after 5 seconds, or when its caller scrolls by itself', () => {
    sessionStorage.setItem(LIST_SCROLL_KEY, JSON.stringify({ 'issues:alpha': 300 }));
    contentHeight = 150;
    render(<List deck="alpha" />);
    act(() => { vi.advanceTimersByTime(LIST_SCROLL_GIVE_UP_MS); });
    grow(1000);
    expect(top()).toBe(50);
    cleanup();

    contentHeight = 150;
    render(<List deck="alpha" />);
    giveUp();
    grow(1000);
    expect(top()).toBe(50);
  });

  it('reads anything but a saved number as the top', () => {
    sessionStorage.setItem(LIST_SCROLL_KEY, '{"issues:alpha":"far"');
    render(<List deck="alpha" />);
    expect(top()).toBe(0);
  });
});
