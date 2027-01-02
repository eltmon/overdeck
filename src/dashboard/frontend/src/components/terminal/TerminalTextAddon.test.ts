import type { Terminal } from '@xterm/xterm';
import { screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminalTextAddon } from './TerminalTextAddon';

function fakeTerminal(lines: string[]) {
  const host = document.createElement('div');
  const element = document.createElement('div');
  host.append(element);
  document.body.append(host);
  const handlers = new Set<() => void>();
  const on = (handler: () => void) => {
    handlers.add(handler);
    return { dispose: () => { handlers.delete(handler); } };
  };
  const terminal = {
    element,
    rows: lines.length,
    buffer: { active: { viewportY: 0, getLine: vi.fn((row: number) => (lines[row] === undefined ? undefined : { translateToString: () => lines[row] })) } },
    onWriteParsed: on,
    onScroll: on,
    onResize: on,
  };
  return { terminal, lines, handlers, host, event: () => { for (const handler of handlers) handler(); } };
}

const rows = () => [...screen.getByRole('group', { name: 'Terminal text' }).children].map((row) => row.textContent);

let fake: ReturnType<typeof fakeTerminal>;
let addon: TerminalTextAddon;

beforeEach(() => {
  vi.useFakeTimers();
  fake = fakeTerminal(['$ npm test', 'All tests passed.', '']);
  addon = new TerminalTextAddon();
  addon.activate(fake.terminal as unknown as Terminal);
});

afterEach(() => {
  addon.dispose();
  fake.host.remove();
  vi.useRealTimers();
});

describe('TerminalTextAddon (PAN-8432)', () => {
  it('offers the rows at once, in a group that is not a live region', () => {
    expect(rows()).toEqual(['$ npm test', 'All tests passed.', '']);
    expect(screen.getByRole('group', { name: 'Terminal text' }).closest('[aria-live]')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('follows the output at most every 500 ms and writes only the changed row', () => {
    const group = screen.getByRole('group', { name: 'Terminal text' });
    const kept = group.children[0]!.firstChild;
    const reads = fake.terminal.buffer.active.getLine;
    reads.mockClear();
    for (let write = 0; write < 20; write += 1) {
      fake.lines[2] = `Progress ${write}`;
      fake.event();
      vi.advanceTimersByTime(20);
    }
    expect(reads).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(rows()).toEqual(['$ npm test', 'All tests passed.', 'Progress 19']);
    expect(reads).toHaveBeenCalledTimes(3);
    expect(group.children[0]!.firstChild).toBe(kept);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('follows the size of the terminal', () => {
    fake.terminal.rows = 1;
    fake.event();
    vi.advanceTimersByTime(500);
    expect(rows()).toEqual(['$ npm test']);
    fake.terminal.rows = 5;
    fake.event();
    vi.advanceTimersByTime(500);
    expect(rows()).toEqual(['$ npm test', 'All tests passed.', '', '', '']);
  });

  it('leaves no node, listener or timer after dispose', () => {
    fake.event();
    addon.dispose();
    expect(screen.queryByRole('group', { name: 'Terminal text' })).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(fake.handlers.size).toBe(0);
  });
});
