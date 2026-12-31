import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { followTabRoom } from './followTabRoom';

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

function sized(element: HTMLElement, property: 'clientHeight' | 'offsetHeight', value: number) {
  Object.defineProperty(element, property, { configurable: true, value });
}

/** A shell of 800px with a row of tabs, the body of the tab and the message box. */
function issueShell() {
  const shell = document.createElement('div');
  shell.setAttribute('data-issue-scroller', '');
  shell.innerHTML = '<div data-section="DrawerTabs"></div><div data-body></div><div data-message-dock></div>';
  document.body.append(shell);
  const row = shell.querySelector<HTMLElement>('[data-section="DrawerTabs"]')!;
  const body = shell.querySelector<HTMLElement>('[data-body]')!;
  const dock = shell.querySelector<HTMLElement>('[data-message-dock]')!;
  sized(shell, 'clientHeight', 800);
  sized(row, 'offsetHeight', 113);
  sized(dock, 'offsetHeight', 0);
  return { shell, row, body, dock };
}

const room = (body: HTMLElement) => body.style.getPropertyValue('--tab-room');

describe('followTabRoom (PAN-8234)', () => {
  beforeEach(() => {
    observed = [];
    vi.stubGlobal('ResizeObserver', Observer);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it('gives the body the height of the shell without the row and the message box, and takes it back', () => {
    const { shell, row, body, dock } = issueShell();

    const stop = followTabRoom(body);
    expect(room(body)).toBe('687px');
    expect(observed).toEqual([shell, row, dock]);

    sized(row, 'offsetHeight', 147);
    resize();
    expect(room(body)).toBe('653px');

    // The view Short has a message box below.
    sized(dock, 'offsetHeight', 90);
    resize();
    expect(room(body)).toBe('563px');

    stop();
    expect(room(body)).toBe('');
    expect(observed).toEqual([]);
  });

  it('does nothing without a shell', () => {
    const body = document.createElement('div');
    followTabRoom(body)();
    expect(room(body)).toBe('');
  });
});
