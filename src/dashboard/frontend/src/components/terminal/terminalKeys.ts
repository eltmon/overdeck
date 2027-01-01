/**
 * The keys a terminal keeps for itself before xterm turns them into input for the program (PAN-8431).
 * Each handler result follows xterm's rule: false means "xterm must not use this key".
 */
import type { Terminal } from '@xterm/xterm';

export const TERMINAL_EXIT_HINT = 'Shift+Esc leaves the terminal';
export const TERMINAL_EXIT_DESCRIPTION = 'Press Shift+Escape to leave the terminal.';

export const isMac = navigator.platform.toLowerCase().includes('mac');

export interface TerminalKeyOptions {
  copySelection(): void;
  /** Ctrl+V pastes the clipboard; false sends it to the program. */
  ctrlVPaste: boolean;
}

export function handleTerminalKey(
  event: KeyboardEvent,
  term: Pick<Terminal, 'blur' | 'hasSelection'>,
  options: TerminalKeyOptions,
): boolean {
  // Shift+Escape leaves the terminal, as it leaves the browser page. xterm turns
  // every other key into input, Tab too, so this is the only way out by keyboard.
  // stopPropagation: an issue window or a dialog around the terminal closes on
  // any Escape that reaches it.
  if (event.type === 'keydown' && event.key === 'Escape'
    && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
    event.preventDefault();
    event.stopPropagation();
    term.blur();
    return false;
  }

  const isCmdOrCtrl = isMac ? event.metaKey : event.ctrlKey;

  // Ctrl+C / Cmd+C: copy an active selection and tell xterm not to send ^C.
  // Without a selection, return true so Ctrl+C keeps its terminal interrupt
  // meaning.
  if (event.type === 'keydown' && isCmdOrCtrl && event.key.toLowerCase() === 'c' && term.hasSelection()) {
    event.preventDefault();
    options.copySelection();
    return false;
  }

  // Ctrl+V / Cmd+V: do NOT intercept here. xterm.js handles paste natively
  // via a `paste` listener on its helper textarea, which works cross-browser
  // (including Firefox) and needs no clipboard-read permission because it
  // rides the browser's trusted paste gesture. Calling preventDefault() +
  // navigator.clipboard.readText() here suppressed that native path and broke
  // paste wherever readText() is blocked or unfocused. (PAN-2529)
  // Plain Ctrl+V on Linux/Windows reaches that native path only because
  // returning false tells xterm to skip the keystroke instead of swallowing
  // it as a literal ^V.
  if (!isMac && options.ctrlVPaste
    && event.type === 'keydown' && event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey
    && event.key.toLowerCase() === 'v') {
    return false;
  }

  return true;
}
