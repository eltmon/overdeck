import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { followQuestionRoom } from './followQuestionRoom';

let resize: () => void;
let observed: Element[];

class Observer {
  constructor(callback: () => void) {
    resize = callback;
  }

  observe(element: Element) {
    observed.push(element);
  }

  disconnect() {
    observed = [];
  }
}

/** The parts above the row of tabs without the card, and the row with one line of tabs and the line below it. */
const ABOVE = 200;
const ROW = 35;
/** A place at the end of the row that takes a line of its own. */
const WRAPPED = 34;
const SHELL_TOP = 40;

/**
 * An issue in a shell, in a window of 900 px. As the styles do, the card ends at half of the window without the
 * attribute and is whole with it, and the row can wrap with it.
 */
function issue({ card, shellHeight = 900, scale = 1, wraps = false }: { card: number; shellHeight?: number; scale?: number; wraps?: boolean }) {
  const shell = document.createElement('div');
  shell.setAttribute('data-issue-scroller', '');
  shell.innerHTML = `
    <div data-section="Header bar"></div><div data-section="PhaseTimeline"></div>
    <section data-testid="issue-top-band"><div data-section="NeedsYouSlot"><div data-card></div></div></section>
    <div data-section="DrawerTabs"><button role="tab"></button><button role="tab" data-last></button></div><div data-body></div>`;
  document.body.append(shell);
  const find = (selector: string) => shell.querySelector<HTMLElement>(selector)!;
  const size = { card };
  const whole = () => shell.hasAttribute('data-whole-scroll');
  const cardHeight = () => (whole() ? size.card : Math.min(size.card, 450));
  const rowHeight = () => ROW + (whole() && wraps ? WRAPPED : 0);
  const rowTop = () => ABOVE + cardHeight();
  const place = (element: HTMLElement, top: () => number, height: () => number) => {
    Object.defineProperty(element, 'offsetHeight', { configurable: true, get: height });
    element.getBoundingClientRect = () => {
      const y = SHELL_TOP + (element === shell ? 0 : (top() - shell.scrollTop) * scale);
      return { top: y, bottom: y + height() * scale, height: height() * scale } as DOMRect;
    };
  };
  place(shell, () => 0, () => shellHeight);
  Object.defineProperty(shell, 'clientHeight', { value: shellHeight });
  place(find('[data-card]'), () => ABOVE, cardHeight);
  Object.defineProperty(find('[data-card]'), 'scrollHeight', { get: () => size.card });
  place(find('[data-section="DrawerTabs"]'), rowTop, rowHeight);
  place(find('[data-last]'), rowTop, () => ROW - 1);
  place(find('[data-body]'), () => rowTop() + rowHeight(), () => 100);
  return { shell, size, body: find('[data-body]'), find, whole };
}

/** The highest card that still leaves 360 px in a window of 900 px. */
const FITS = 900 - ABOVE - ROW - 360;

describe('followQuestionRoom (PAN-8265)', () => {
  beforeEach(() => {
    observed = [];
    vi.stubGlobal('ResizeObserver', Observer);
    vi.stubGlobal('innerHeight', 900);
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it('makes the issue scroll with 359 px for the tab, and not with 360 px', () => {
    const { body, size, whole, shell, find } = issue({ card: FITS });
    followQuestionRoom(body);
    expect(whole()).toBe(false);
    expect(observed).toEqual([shell, find('[data-section="DrawerTabs"]'), find('[data-section="Header bar"]'), find('[data-section="PhaseTimeline"]'), find('[data-testid="issue-top-band"]')]);

    size.card = FITS + 1;
    resize();
    expect(whole()).toBe(true);

    size.card = FITS;
    resize();
    expect(whole()).toBe(false);
  });

  it.each([
    ['a card higher than half of the window', { card: 1_400 }],
    ['a row that wraps', { card: FITS + 1, wraps: true }],
    ['a low window', { card: 200, shellHeight: 700 }],
  ])('keeps its answer in the layout that it made: %s', (_, options) => {
    const { body, whole, shell } = issue(options);
    followQuestionRoom(body);
    expect(whole()).toBe(true);
    for (const top of [0, 300]) {
      shell.scrollTop = top;
      resize();
      expect(whole(), `scrolled to ${top}`).toBe(true);
    }
  });

  it('takes a high card for half of the window, so that a higher shell has the room', () => {
    // 450 px of the card, 200 px above, 35 px of tabs and 360 px for the tab.
    const enough = issue({ card: 1_400, shellHeight: 1_045 });
    enough.shell.setAttribute('data-whole-scroll', '');
    followQuestionRoom(enough.body);
    expect(enough.whole()).toBe(false);

    const less = issue({ card: 1_400, shellHeight: 1_044 });
    less.shell.setAttribute('data-whole-scroll', '');
    followQuestionRoom(less.body);
    expect(less.whole()).toBe(true);
  });

  it('measures the drawer in its own size while it opens with a scale', () => {
    const fits = issue({ card: FITS, scale: 0.98 });
    followQuestionRoom(fits.body);
    expect(fits.whole()).toBe(false);

    const long = issue({ card: FITS + 1, scale: 0.98 });
    followQuestionRoom(long.body);
    expect(long.whole()).toBe(true);
  });

  it('ends at the top of the issue', () => {
    const { body, shell, whole } = issue({ card: 1_400 });
    const stop = followQuestionRoom(body);
    shell.scrollTop = 500;
    stop();
    expect(whole()).toBe(false);
    expect(shell.scrollTop).toBe(0);
    expect(observed).toEqual([]);
  });

  it('leaves the scroll alone in a narrow window, which scrolls as a whole anyway', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    const { body, shell, whole } = issue({ card: 1_400 });
    const stop = followQuestionRoom(body);
    shell.scrollTop = 500;
    stop();
    expect(whole()).toBe(false);
    expect(shell.scrollTop).toBe(500);
  });

  it('does nothing without a shell', () => {
    followQuestionRoom(document.createElement('div'))();
    expect(observed).toEqual([]);
  });
});
