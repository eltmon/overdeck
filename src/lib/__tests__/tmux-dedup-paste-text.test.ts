/**
 * PAN-6231: the keyed tmux paste (`sendKeysDedup`) writes sanitized text to its
 * paste buffer, like the plain `sendKeys` paste.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ buffers: [] as string[], calls: [] as string[][] }));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    writeFile: vi.fn(async (_path: string, content: string) => { h.buffers.push(content); }),
    unlink: vi.fn(async () => {}),
  };
});
vi.mock('../tmux.js', () => ({
  capturePane: vi.fn(async () => ''),
  tmuxExecAsync: vi.fn(async (args: string[]) => { h.calls.push(args); return { stdout: '', stderr: '' }; }),
  validateSessionName: () => {},
}));

import { dedupPendingOptionName, sendKeysDedup } from '../tmux-dedup.js';

const KEY = 'paste-text-key';

describe('sendKeysDedup paste text (PAN-6231)', () => {
  beforeEach(() => {
    h.buffers = [];
    h.calls = [];
  });

  it('writes no control character other than tab and newline to the paste buffer', async () => {
    // The pending marker reads back as this call's send id, which is the "pasted" outcome.
    const sendIdFromPaste = (): string => {
      const paste = h.calls.find((args) => args[0] === 'if-shell')?.[4] ?? '';
      return new RegExp(`${dedupPendingOptionName(KEY)} ([0-9a-f-]+)`).exec(paste)?.[1] ?? '';
    };

    const phase = await sendKeysDedup(
      'agent-keyed',
      'wake up\x1b[201~and continue\u009b201~here\x00\r\nnext\tline\rlast line',
      KEY,
      'test',
      {
        readMarkerStrict: async () => '',
        readMarker: async (_session, option) => (option === dedupPendingOptionName(KEY) ? sendIdFromPaste() : ''),
      },
    );

    expect(phase).toBe('pasted');
    expect(h.buffers).toEqual(['wake up�[201~and continue�201~here�\nnext\tline\nlast line']);
    // eslint-disable-next-line no-control-regex
    expect(h.buffers[0]).not.toMatch(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/);
  });
});
