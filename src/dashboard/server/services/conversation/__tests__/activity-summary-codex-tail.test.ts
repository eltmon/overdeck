/**
 * PAN-6479: list enrichment reads Codex activity from a bounded rollout tail and
 * calls the chat-panel parser only for an inconclusive tail (D13).
 */
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spies = vi.hoisted(() => ({ activity: vi.fn(), messages: vi.fn() }));

vi.mock('../../codex-conversation-parser.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../codex-conversation-parser.js')>();
  spies.activity.mockImplementation(actual.parseCodexConversationActivity);
  spies.messages.mockImplementation(actual.parseCodexConversationMessages);
  return { ...actual, parseCodexConversationActivity: spies.activity, parseCodexConversationMessages: spies.messages };
});

const {
  _activitySummaryCacheSizeForTests,
  _resetActivitySummaryCacheForTests,
  summarizeConversationActivity,
} = await import('../activity-summary.js');
const { CODEX_ACTIVITY_MAX_TAIL_BYTES } = await import('../../codex-conversation-parser.js');

let dir: string;
let clock = 0;

const nextTs = (): string => new Date(Date.UTC(2026, 11, 12) + (clock++) * 1000).toISOString();
const jsonl = (value: unknown): string => JSON.stringify(value) + '\n';
const userMessage = (message: string): string =>
  jsonl({ type: 'event_msg', timestamp: nextTs(), payload: { type: 'user_message', message } });
const agentMessage = (message: string): string =>
  jsonl({ type: 'event_msg', timestamp: nextTs(), payload: { type: 'agent_message', message } });
const aside = (text: string): string =>
  jsonl({ type: 'event_msg', timestamp: nextTs(), payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'Text', text }], phase: 'final_answer', delivery: 'async' } } });
const call = (): string =>
  jsonl({ type: 'response_item', timestamp: nextTs(), payload: { type: 'function_call', name: 'request_user_input_async', call_id: 'c1', arguments: '{}' } });
const taskComplete = (): string => jsonl({ type: 'event_msg', timestamp: nextTs(), payload: { type: 'task_complete' } });
const tokenCount = (): string =>
  jsonl({ type: 'event_msg', timestamp: nextTs(), payload: { type: 'token_count', info: { total_token_usage: { total_tokens: clock } }, pad: 'x'.repeat(1000) } });
const completedTurn = (): string => userMessage('fix the bug') + agentMessage('Done.') + taskComplete();
const summarize = (file: string) => summarizeConversationActivity(file, { harness: 'codex' });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'overdeck-codex-tail-'));
  clock = 0;
  _resetActivitySummaryCacheForTests();
  spies.activity.mockClear();
  spies.messages.mockClear();
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('Codex activity through the tail reader (PAN-6479)', () => {
  it('summarizes 150 unchanged rollouts twice with 150 tail reads and no full parse', async () => {
    const files = Array.from({ length: 150 }, (_, i) => join(dir, `rollout-${i}.jsonl`));
    await Promise.all(files.map((file) => writeFile(file, completedTurn())));

    for (let pass = 0; pass < 2; pass++) {
      for (const file of files) {
        const summary = await summarize(file);
        expect(summary).toMatchObject({ isWorking: false, turnEnded: true });
        expect('messages' in summary).toBe(false);
      }
    }

    expect(spies.activity).toHaveBeenCalledTimes(150);
    expect(spies.messages).not.toHaveBeenCalled();
    expect(_activitySummaryCacheSizeForTests()).toBe(150);
  });

  it('reads the tail again after an append and reports the new open turn', async () => {
    const file = join(dir, 'rollout-append.jsonl');
    await writeFile(file, completedTurn());
    const before = await summarize(file);
    expect(before).toMatchObject({ isWorking: false, turnEnded: true });

    await appendFile(file, userMessage('one more thing'));
    const after = await summarize(file);

    expect(spies.activity).toHaveBeenCalledTimes(2);
    expect(after).toMatchObject({ isWorking: true, turnEnded: false });
    expect(after.lastMessageId).not.toBe(before.lastMessageId);
    expect(after.lastMessageId).toMatch(/^codex-user-@\d+$/);
  });

  it('falls back to the full parser once for an inconclusive tail, then serves it from the cache (D13)', async () => {
    const file = join(dir, 'rollout-inconclusive.jsonl');
    const lines = [completedTurn()];
    let bytes = Buffer.byteLength(lines[0]!);
    while (bytes < CODEX_ACTIVITY_MAX_TAIL_BYTES + 256 * 1024) {
      const line = tokenCount();
      lines.push(line);
      bytes += Buffer.byteLength(line);
    }
    await writeFile(file, lines.join(''));

    const first = await summarize(file);
    expect(first).toMatchObject({ isWorking: false, turnEnded: true });
    expect(spies.activity).toHaveBeenCalledTimes(1);
    expect(spies.messages).toHaveBeenCalledTimes(1);

    const second = await summarize(file);
    expect(second).toMatchObject({ isWorking: false, turnEnded: true });
    expect(spies.activity).toHaveBeenCalledTimes(1);
    expect(spies.messages).toHaveBeenCalledTimes(1);
  });

  it.each(['tail', 'full'] as const)('keeps the turn open after a question to the operator until its end is written, with the %s parser (PAN-8481)', async (reader) => {
    const { parseCodexConversationActivity } = await vi.importActual<typeof import('../../codex-conversation-parser.js')>('../../codex-conversation-parser.js');
    if (reader === 'full') spies.activity.mockImplementation(async (path: string) => ({ ...await parseCodexConversationActivity(path), inconclusive: true }));
    try {
      const file = join(dir, 'rollout-aside.jsonl');
      await writeFile(file, userMessage('paint the shed') + call() + aside('Red or blue?'));
      expect(await summarize(file)).toMatchObject({ isWorking: true, turnEnded: false });
      await appendFile(file, taskComplete());
      expect(await summarize(file)).toMatchObject({ isWorking: false, turnEnded: true });
      expect(spies.messages).toHaveBeenCalledTimes(reader === 'full' ? 2 : 0);
    } finally {
      spies.activity.mockImplementation(parseCodexConversationActivity);
    }
  });
});
