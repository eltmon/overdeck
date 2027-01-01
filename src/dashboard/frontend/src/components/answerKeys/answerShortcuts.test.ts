/** PAN-8037 (WI-1) — the keys that Home and the drawer register. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installShortcutListener, registerShortcut, resetShortcutsForTests } from '../../lib/shortcuts/registry';
import { answerShortcutDefs, type AnswerKeyHandlers } from './answerShortcuts';

function handlers(over: Partial<AnswerKeyHandlers> = {}) {
  return {
    disabled: false, rowDown: vi.fn(), rowUp: vi.fn(), open: vi.fn(), start: vi.fn(), approve: vi.fn(), reply: vi.fn(), pick: vi.fn(),
    canStart: () => true, canApprove: () => true, canReply: () => true, canPick: () => true, keepsEnter: () => false, ...over,
  };
}

function press(key: string, init: KeyboardEventInit = {}, target: Element = document.body): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

const register = (place: 'home' | 'drawer', given: AnswerKeyHandlers) => answerShortcutDefs(place, () => given).forEach(registerShortcut);

beforeEach(() => {
  installShortcutListener();
});
afterEach(() => {
  resetShortcutsForTests();
  document.body.innerHTML = '';
});

describe('answerShortcutDefs', () => {
  it('runs the handler of each key', () => {
    const given = handlers();
    register('home', given);
    for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 's', 'a', 'r', '3']) press(key);
    for (const run of [given.rowDown, given.rowUp, given.open, given.start, given.approve, given.reply]) expect(run).toHaveBeenCalledTimes(1);
    expect(given.pick).toHaveBeenCalledExactlyOnceWith(2);
  });

  it('J and K move from a selected row only, else they stay for typing', () => {
    const given = handlers();
    register('home', given);
    expect(press('j').defaultPrevented).toBe(false);
    document.body.innerHTML = '<div data-selected=""></div>';
    press('j', {}, document.querySelector('[data-selected]')!);
    press('k', {}, document.querySelector('[data-selected]')!);
    expect(given.rowDown).toHaveBeenCalledTimes(1);
    expect(given.rowUp).toHaveBeenCalledTimes(1);
  });

  it('a held key only moves', () => {
    const given = handlers();
    register('home', given);
    press('ArrowDown', { repeat: true });
    expect(press('Enter', { repeat: true }).defaultPrevented).toBe(true);
    press('a', { repeat: true });
    expect(given.rowDown).toHaveBeenCalledTimes(1);
    expect(given.open).not.toHaveBeenCalled();
    expect(given.approve).not.toHaveBeenCalled();
  });

  it('leaves a key alone that has nothing to do, and every key while the place is off', () => {
    const given = handlers({ canApprove: () => false, keepsEnter: () => true });
    register('home', given);
    expect(press('a').defaultPrevented).toBe(false);
    expect(press('Enter').defaultPrevented).toBe(false);
    resetShortcutsForTests();
    installShortcutListener();
    register('home', handlers({ disabled: true }));
    for (const key of ['ArrowDown', 'Enter', 's', '1']) expect(press(key).defaultPrevented).toBe(false);
  });

  it('the drawer has the same keys without the rows', () => {
    const labels = (place: 'home' | 'drawer') => answerShortcutDefs(place, handlers).filter((def) => !def.hidden).map((def) => def.label);
    expect(labels('home')).toEqual([
      'Home: next item', 'Home: previous item', 'Home: send the answer, or open', 'Home: start the issue',
      'Home: approve plan, allow once or confirm', 'Home: type a reply', 'Home: pick answer 1–9',
    ]);
    expect(labels('drawer')).toEqual([
      'Issue drawer: send the answer', 'Issue drawer: start the issue',
      'Issue drawer: approve plan, allow once or confirm', 'Issue drawer: type a reply', 'Issue drawer: pick answer 1–9',
    ]);
  });
});
