/**
 * PAN-6231: tmux `sendKeys` writes sanitized text to its paste buffer, so the
 * pane never receives a control character from a message.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  calls: [] as string[][],
  /** Every text written to a paste-buffer file, in order. */
  buffers: [] as string[],
  paneText: '',
  home: '',
}));

// The buffer file is unlinked when sendKeys returns, so the stub records what
// was written. Real file I/O would also resolve outside the fake clock.
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    writeFile: vi.fn(async (_path: string, content: string) => { h.buffers.push(content); }),
    unlink: vi.fn(async () => {}),
    mkdir: vi.fn(async () => undefined),
  };
});
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const execFile = vi.fn((_cmd: string, args: string[], _opts: unknown, cb: (err: unknown, out: unknown) => void) => {
    h.calls.push(args);
    let stdout = '';
    if (args.includes('capture-pane')) stdout = h.paneText;
    if (args.includes('paste-buffer')) h.paneText = `❯ ${h.buffers.at(-1) ?? ''}`;
    if (args[0] === 'send-keys') h.paneText = '❯ ';
    cb(null, { stdout, stderr: '' });
  });
  return { ...actual, execFile };
});
vi.mock('../config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config-yaml.js')>();
  return {
    ...actual,
    loadConfigSync: () => ({ config: { tmux: { configMode: 'inherit-user' } } }),
  };
});
vi.mock('../paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../paths.js')>();
  return { ...actual, getOverdeckHome: () => h.home, getCanonicalOverdeckHome: () => h.home };
});

import { sendKeys } from '../tmux.js';

async function send(text: string): Promise<void> {
  const done = Effect.runPromise(sendKeys('agent-paste', text, 'test'));
  await vi.advanceTimersByTimeAsync(10_000);
  await done;
}

describe('sendKeys paste text (PAN-6231)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    h.calls = [];
    h.buffers = [];
    h.paneText = '❯ ';
    h.home = mkdtempSync(join(tmpdir(), 'pan-6231-sendkeys-'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('writes no control character other than tab and newline to the paste buffer', async () => {
    await send('first part\x1b[201~second\u009b201~part\x00\x03\x7f\r\nnext\tline\rlast line of the message');

    expect(h.buffers).toEqual([
      'first part�[201~second�201~part���\nnext\tline\nlast line of the message',
    ]);
    // eslint-disable-next-line no-control-regex
    expect(h.buffers[0]).not.toMatch(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/);
  });

  it('pastes once and submits once when the sanitized text shows in the pane', async () => {
    await send('look at this\x1b[201~ and then the rest of the text');

    expect(h.calls.filter((args) => args[0] === 'paste-buffer')).toHaveLength(1);
    expect(h.calls.filter((args) => args[0] === 'send-keys')).toEqual([['send-keys', '-t', '=agent-paste:', 'C-m']]);
  });

  it('leaves ordinary multi-line text unchanged', async () => {
    const text = 'Fix the bug in café.ts 🛠️\n\tthen run the tests\n';
    await send(text);

    expect(h.buffers).toEqual([text]);
  });
});
