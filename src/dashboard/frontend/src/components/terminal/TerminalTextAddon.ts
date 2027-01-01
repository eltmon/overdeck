/**
 * PAN-8432 — the visible rows of a terminal as text, for a screen reader. xterm draws them on a canvas.
 *
 * It is a hidden copy that a person reads when they want to, row by row with the Down key. It is not a live
 * region, so output is never spoken by itself.
 *
 * xterm's own `screenReaderMode` stays off, because of three faults measured with Orca 46.1 on 2027-01-01:
 *  - Shift+Tab moves the focus out of the terminal and also reaches the program;
 *  - text that comes without a key press (emoji, input method, dictation) is lost;
 *  - a line that redraws itself is spoken again and again.
 */
import type { IDisposable, ITerminalAddon, Terminal } from '@xterm/xterm';

const UPDATE_EVERY_MS = 500;

/** Load it after `terminal.open()`. */
export class TerminalTextAddon implements ITerminalAddon {
  private terminal: Terminal | null = null;
  private group: HTMLElement | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private listeners: IDisposable[] = [];

  activate(terminal: Terminal): void {
    const host = terminal.element?.parentElement;
    if (!host) return;
    this.terminal = terminal;
    this.group = document.createElement('div');
    this.group.setAttribute('role', 'group');
    this.group.setAttribute('aria-label', 'Terminal text');
    this.group.className = 'sr-only';
    host.append(this.group);
    const changed = () => this.changed();
    this.listeners = [terminal.onWriteParsed(changed), terminal.onScroll(changed), terminal.onResize(changed)];
    this.update();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const listener of this.listeners) listener.dispose();
    this.listeners = [];
    this.group?.remove();
    this.group = null;
    this.terminal = null;
  }

  private changed(): void {
    this.timer ??= setTimeout(() => {
      this.timer = null;
      this.update();
    }, UPDATE_EVERY_MS);
  }

  private update(): void {
    const { terminal, group } = this;
    if (!terminal || !group) return;
    while (group.childElementCount > terminal.rows) group.lastElementChild!.remove();
    while (group.childElementCount < terminal.rows) group.append(document.createElement('div'));
    const buffer = terminal.buffer.active;
    for (let row = 0; row < terminal.rows; row += 1) {
      const text = buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? '';
      const line = group.children[row]!;
      // A row that stays as it is keeps its node, and with it the place of the person who reads it.
      if (line.textContent !== text) line.textContent = text;
    }
  }
}
