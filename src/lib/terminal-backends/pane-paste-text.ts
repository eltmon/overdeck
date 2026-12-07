/**
 * PAN-6231: message text that Overdeck pastes or types into an agent's terminal
 * pane passes through `sanitizePanePasteText` first. A terminal reads control
 * characters as keys and escape sequences, so a message keeps only tab and
 * newline. Single keys (Enter, Escape, the steer chord) have their own send
 * paths and never go through this function.
 *
 * This module imports nothing: the PTY supervisor entry loads it.
 */

// eslint-disable-next-line no-control-regex
const PANE_CONTROL_CHARACTERS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

/** `\r\n` and a lone `\r` → `\n`, then every other C0 control, DEL and every C1 control → U+FFFD. Tab and newline stay. */
export function sanitizePanePasteText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(PANE_CONTROL_CHARACTERS, '�');
}
