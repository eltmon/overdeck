import { describe, expect, it, vi } from 'vitest';
import { handleTerminalKey } from './terminalKeys';

function press(init: KeyboardEventInit, { selection = false, ctrlVPaste = true, type = 'keydown' } = {}) {
  const term = { blur: vi.fn(), hasSelection: () => selection };
  const copySelection = vi.fn();
  const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  const stop = vi.spyOn(event, 'stopPropagation');
  const sent = handleTerminalKey(event, term, { copySelection, ctrlVPaste });
  return { sent, term, copySelection, event, stop };
}

describe('handleTerminalKey', () => {
  it('leaves the terminal on Shift+Escape and keeps the key from the program and the page', () => {
    const { sent, term, event, stop } = press({ key: 'Escape', shiftKey: true });
    expect(sent).toBe(false);
    expect(term.blur).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Escape', { key: 'Escape' }],
    ['Ctrl+Shift+Escape', { key: 'Escape', shiftKey: true, ctrlKey: true }],
    ['Alt+Shift+Escape', { key: 'Escape', shiftKey: true, altKey: true }],
    ['Meta+Shift+Escape', { key: 'Escape', shiftKey: true, metaKey: true }],
    ['Tab', { key: 'Tab' }],
  ])('sends %s to the program', (_name, init) => {
    const { sent, term, event, stop } = press(init);
    expect(sent).toBe(true);
    expect(term.blur).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    expect(stop).not.toHaveBeenCalled();
  });

  it('copies a selection on Ctrl+C, and sends Ctrl+C without one', () => {
    const copied = press({ key: 'c', ctrlKey: true }, { selection: true });
    expect(copied.sent).toBe(false);
    expect(copied.copySelection).toHaveBeenCalledTimes(1);
    expect(copied.event.defaultPrevented).toBe(true);

    const interrupt = press({ key: 'c', ctrlKey: true });
    expect(interrupt.sent).toBe(true);
    expect(interrupt.copySelection).not.toHaveBeenCalled();
  });

  it('leaves Ctrl+V to the browser only while it pastes the clipboard', () => {
    const paste = press({ key: 'v', ctrlKey: true });
    expect(paste.sent).toBe(false);
    expect(paste.event.defaultPrevented).toBe(false);
    expect(press({ key: 'v', ctrlKey: true }, { ctrlVPaste: false }).sent).toBe(true);
    expect(press({ key: 'v', ctrlKey: true }, { type: 'keyup' }).sent).toBe(true);
  });
});
