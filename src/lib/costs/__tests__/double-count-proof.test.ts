import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { proofOfSession, surplusEntries } from '../double-count-proof.js';
import { replyKey } from '../reply-key.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'pan-7841-proof-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const KEY = replyKey('gpt-5.6-sol', [10, 20, 30, 0]);
const line = (id: string | undefined, over: Record<string, unknown> = {}) => JSON.stringify({
  type: 'assistant', message: { id, model: 'gpt-5.6-sol', usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30 } }, ...over,
});
const transcript = (name: string, lines: string[]) => {
  writeFileSync(join(dir, name), lines.join('\n'));
  return join(dir, name);
};
const entries = (...times: number[]) => times.map((ts) => ({ ts }));
const replyOf = async (...lines: string[]) => (await proofOfSession([transcript('main.jsonl', lines)])).replies.get(KEY);

describe('which entries a transcript proves to be too many', () => {
  it('all but the first, when they are the lines of one reply', async () => {
    const reply = await replyOf(line('msg_1'), 'no json "usage"', line('msg_1'), line('msg_1'));
    expect(reply).toEqual({ messages: 1, lines: 3 });
    expect(surplusEntries(entries(1200, 1000), reply)).toEqual(entries(1200));
    expect(surplusEntries(entries(1000, 1100, 1999), reply)).toEqual(entries(1100, 1999));
  });

  it('none, when two replies have the same counts, also when the second is in a subagent', async () => {
    expect(surplusEntries(entries(1000, 1001), await replyOf(line('msg_1'), line('msg_2')))).toEqual([]);
    const both = await proofOfSession([transcript('main.jsonl', [line('msg_1'), line('msg_1')]), transcript('agent-a.jsonl', [line('msg_2')])]);
    expect(surplusEntries(entries(1000, 1001), both.replies.get(KEY))).toEqual([]);
  });

  it('none, when the transcript does not say so', async () => {
    expect(surplusEntries(entries(1000, 1001), undefined)).toEqual([]);
    expect(surplusEntries(entries(1000, 1001), await replyOf(line('msg_1')))).toEqual([]); // fewer lines than entries
    expect(surplusEntries(entries(1000, 1001), await replyOf(line(undefined), line(undefined)))).toEqual([]); // nothing says that it is one
    expect(await replyOf(line('msg_1', { requestId: 'req_1' }), line('msg_1', { type: 'user' }))).toBeUndefined();
  });

  it('none, when the entries are a second or more apart, or there is only one', async () => {
    const reply = await replyOf(line('msg_1'), line('msg_1'));
    expect(surplusEntries(entries(1000, 2000), reply)).toEqual([]);
    expect(surplusEntries(entries(1000), reply)).toEqual([]);
  });
});
