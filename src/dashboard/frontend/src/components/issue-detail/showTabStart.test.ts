/**
 * PAN-8083: a press that opens a tab shows its start in a narrow window. The boxes are stubbed: the shell is the window
 * from 0 to 800, the row of tabs is 60 high and stuck at its top, and the message box takes the last 100.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { showTabStart } from './showTabStart';

function box(element: HTMLElement, top: number, height: number) {
  element.getBoundingClientRect = () => ({ top, height, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON() {} });
}

/** `rowTop` is 0 once the row is stuck; before that the row stands where the content puts it. */
function issue({ bodyTop, rowTop = 0, sticky = true, dock = 100 }: { bodyTop: number; rowTop?: number; sticky?: boolean; dock?: number }) {
  document.body.innerHTML = `
    <div data-issue-scroller>
      <div data-section="DrawerTabs" style="position: ${sticky ? 'sticky' : 'static'}"></div>
      <div id="body"></div>
      <div data-message-dock></div>
    </div>`;
  const shell = document.querySelector<HTMLElement>('[data-issue-scroller]')!;
  const body = document.getElementById('body')!;
  box(shell, 0, 800);
  box(document.querySelector<HTMLElement>('[data-section="DrawerTabs"]')!, rowTop, 60);
  box(body, bodyTop, 2000);
  box(document.querySelector<HTMLElement>('[data-message-dock]')!, 800 - dock, dock);
  shell.scrollTop = 1000;
  return { shell, body };
}

let grow: () => void;
let observing: boolean;

beforeEach(() => {
  vi.useFakeTimers();
  observing = false;
  grow = () => {};
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { grow = () => { if (observing) callback(); }; }
    observe() { observing = true; }
    disconnect() { observing = false; }
  });
});

afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('showTabStart', () => {
  it('brings a tab that starts above the row of tabs down to the row', () => {
    const { shell, body } = issue({ bodyTop: -190 });
    showTabStart(body);
    expect(shell.scrollTop).toBe(750);
  });

  it('scrolls when less than 200 px of the tab show above the message box', () => {
    const { shell, body } = issue({ bodyTop: 520, rowTop: 460 });
    showTabStart(body);
    expect(shell.scrollTop).toBe(1460);
  });

  it('stays when 200 px of the tab show', () => {
    const { shell, body } = issue({ bodyTop: 500, rowTop: 440 });
    showTabStart(body);
    expect(shell.scrollTop).toBe(1000);
  });

  it('measures to the lower edge of the shell when the tab has no message box', () => {
    const { shell, body } = issue({ bodyTop: 590, rowTop: 530, dock: 0 });
    showTabStart(body);
    expect(shell.scrollTop).toBe(1000);
  });

  it('never moves a window in which the row of tabs is not sticky', () => {
    const { shell, body } = issue({ bodyTop: -190, sticky: false });
    showTabStart(body);
    expect(shell.scrollTop).toBe(1000);
  });

  /** The shell scrolls no further than `max`, and the body moves with what it scrolls, as in a browser. */
  function loading() {
    const { shell, body } = issue({ bodyTop: 0 });
    let top = 0;
    let max = 300;
    Object.defineProperty(shell, 'scrollTop', { get: () => top, set: (value: number) => { top = Math.min(value, max); } });
    body.getBoundingClientRect = () => ({ top: 600 - top, height: 100, bottom: 700 - top, left: 0, right: 0, width: 0, x: 0, y: 600 - top, toJSON() {} });
    return { shell, body, loaded: () => { max = 2000; grow(); } };
  }

  it('goes on to the row when the tab was too short to stand there and then loads', () => {
    const { shell, body, loaded } = loading();
    showTabStart(body);
    expect(shell.scrollTop).toBe(300);
    loaded();
    expect(shell.scrollTop).toBe(540);
    expect(observing, 'it stops once the tab stands at the row').toBe(false);
  });

  it.each(['wheel', 'touchstart', 'pointerdown', 'keydown'])('leaves the page to a person who moved while the tab loaded (%s)', (event) => {
    const { shell, body, loaded } = loading();
    showTabStart(body);
    shell.dispatchEvent(new Event(event));
    loaded();
    expect(shell.scrollTop).toBe(300);
  });

  it('stops waiting for a tab that does not load', () => {
    const { shell, body, loaded } = loading();
    showTabStart(body);
    vi.advanceTimersByTime(5_000);
    loaded();
    expect(shell.scrollTop).toBe(300);
  });

  it('does nothing without a body', () => {
    expect(() => showTabStart(null)).not.toThrow();
  });
});
