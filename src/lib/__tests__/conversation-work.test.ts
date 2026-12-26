/** PAN-7161: work on one conversation that blocks the main thread is named in the log. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetConversationWorkForTests,
  CONVERSATION_BLOCK_WARN_MS,
  conversationWork,
  nameConversationWork,
  startConversationWork,
} from '../conversation-work.js';

describe('conversationWork', () => {
  let clock = 0;
  const warn = vi.spyOn(console, 'warn');
  const blockFor = (ms: number) => () => { clock += ms; return 'done'; };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    _resetConversationWorkForTests();
    clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    warn.mockReset().mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(performance.now).mockRestore();
  });

  it('names the function and the transcript of a long block, and stays silent for a short one', () => {
    expect(conversationWork('collectEdits', '/t/a.jsonl', blockFor(CONVERSATION_BLOCK_WARN_MS - 1))).toBe('done');
    expect(warn).not.toHaveBeenCalled();
    conversationWork('collectEdits', '/t/a.jsonl', blockFor(312));
    expect(warn.mock.calls).toEqual([['[conversation-work] collectEdits blocked the main thread for 312 ms: /t/a.jsonl']]);
  });

  it('reports a function and transcript once a minute, and another one at once', () => {
    conversationWork('parse', '/t/a.jsonl', blockFor(300));
    conversationWork('parse', '/t/a.jsonl', blockFor(300));
    conversationWork('parse', '/t/b.jsonl', blockFor(300));
    expect(warn).toHaveBeenCalledTimes(2);
    vi.setSystemTime(60_001);
    conversationWork('parse', '/t/a.jsonl', blockFor(300));
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('finds the transcript of a parse result, reports a throw, and leaves out time after the end', () => {
    const parsed = {};
    nameConversationWork(parsed, '/t/named.jsonl');
    expect(() => conversationWork('turnWindows', parsed, () => { clock += 250; throw new Error('bad'); })).toThrow('bad');
    expect(warn.mock.calls[0]?.[0]).toContain('/t/named.jsonl');

    const end = startConversationWork('parse', '/t/c.jsonl');
    end();
    clock += 5_000;
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
