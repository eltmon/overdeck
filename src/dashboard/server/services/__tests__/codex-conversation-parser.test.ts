import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, open, readFile, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CODEX_ACTIVITY_MAX_TAIL_BYTES,
  CODEX_ACTIVITY_TAIL_BYTES,
  createCodexConversationAccumulator,
  parseCodexConversationActivity,
  parseCodexConversationMessages,
  readCodexActivityTail,
} from '../codex-conversation-parser.js';
import { summarizeConversationActivity } from '../conversation-service.js';

/**
 * Minimal Codex rollout fixture (cli ≥ 0.137.0 nested schema). Covers the
 * record kinds the display adapter must handle and the ones it must skip.
 */
const ROLLOUT_LINES = [
  // session_meta — ignored
  { type: 'session_meta', timestamp: '2026-06-09T00:10:50.132Z', payload: { id: 'thread-1', model_provider: 'openai' } },
  // turn_context — ignored
  { type: 'turn_context', timestamp: '2026-06-09T00:10:50.140Z', payload: { turn_id: 't1', model: 'gpt-5.5' } },
  // injected AGENTS.md context as a response_item message — must be skipped
  { type: 'response_item', timestamp: '2026-06-09T00:10:50.146Z', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<permissions instructions> ...' }] } },
  // the actual user prompt
  { type: 'event_msg', timestamp: '2026-06-09T00:10:50.152Z', payload: { type: 'user_message', message: 'fix the bug' } },
  // encrypted reasoning — must be skipped
  { type: 'response_item', timestamp: '2026-06-09T00:10:52.771Z', payload: { type: 'reasoning', summary: [], encrypted_content: 'gAAAA...' } },
  // assistant commentary
  { type: 'event_msg', timestamp: '2026-06-09T00:10:57.705Z', payload: { type: 'agent_message', message: 'Checking the branch first.' } },
  // tool call + its output (matched by call_id)
  { type: 'response_item', timestamp: '2026-06-09T00:10:57.707Z', payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'git status', workdir: '/repo' }), call_id: 'call_1' } },
  { type: 'response_item', timestamp: '2026-06-09T00:10:57.840Z', payload: { type: 'function_call_output', call_id: 'call_1', output: 'Output:\nclean\n' } },
  // final assistant answer
  { type: 'event_msg', timestamp: '2026-06-09T00:11:05.000Z', payload: { type: 'agent_message', message: 'Done — the bug is fixed.' } },
  // cumulative usage — latest wins
  { type: 'event_msg', timestamp: '2026-06-09T00:10:58.847Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 31380, cached_input_tokens: 4480, output_tokens: 328, total_tokens: 31708 } } } },
  { type: 'event_msg', timestamp: '2026-06-09T00:11:06.000Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 60000, cached_input_tokens: 8000, output_tokens: 700, total_tokens: 60700 } } } },
];

/**
 * The same conversation as written by codex-cli >= 0.153.4 (PAN-3781), trimmed
 * from a real gpt-6-astra rollout. `user_message`/`agent_message` are gone —
 * both arrive as `item_completed` items keyed by PascalCase variant name. Note
 * the content `type` casing genuinely differs between the two variants, and the
 * attachment turn carries a non-text part that must drop out.
 */
const ITEM_COMPLETED_ROLLOUT_LINES = [
  { type: 'session_meta', timestamp: '2026-09-07T21:50:12.646Z', payload: { id: 'thread-2', model_provider: 'openai' } },
  { type: 'turn_context', timestamp: '2026-09-07T21:50:12.700Z', payload: { turn_id: 't1', model: 'gpt-6-astra' } },
  // Injected context still arrives as a response_item message — must be skipped.
  { type: 'response_item', timestamp: '2026-09-07T21:50:13.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<injected AGENTS.md context> ...' }] } },
  // User turn — lowercase 'text' part, plus an image part with no text.
  { type: 'event_msg', timestamp: '2026-09-07T21:50:14.000Z', payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'um_1', content: [{ type: 'text', text: 'fix the bug' }, { type: 'image', image_url: 'file:///screenshot.png' }] } } },
  // Assistant narration — capitalised 'Text' part, commentary phase.
  { type: 'event_msg', timestamp: '2026-09-07T21:50:18.901Z', payload: { type: 'item_completed', item: { type: 'AgentMessage', id: 'am_1', content: [{ type: 'Text', text: 'Checking the branch first.' }], phase: 'commentary' } } },
  // Tool activity still comes from response_item — the CommandExecution item
  // below must NOT produce a second work-log row for the same command.
  { type: 'response_item', timestamp: '2026-09-07T21:50:19.000Z', payload: { type: 'custom_tool_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'git status', workdir: '/repo' }), call_id: 'call_1' } },
  { type: 'event_msg', timestamp: '2026-09-07T21:50:19.100Z', payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'ce_1', command: 'git status' } } },
  { type: 'response_item', timestamp: '2026-09-07T21:50:19.200Z', payload: { type: 'custom_tool_call_output', call_id: 'call_1', output: 'Output:\nclean\n' } },
  // Reasoning item — skipped like the legacy encrypted reasoning record.
  { type: 'event_msg', timestamp: '2026-09-07T21:50:20.000Z', payload: { type: 'item_completed', item: { type: 'Reasoning', id: 'r_1', content: [{ type: 'Text', text: 'internal chain of thought' }] } } },
  // Final answer.
  { type: 'event_msg', timestamp: '2026-09-07T21:50:25.000Z', payload: { type: 'item_completed', item: { type: 'AgentMessage', id: 'am_2', content: [{ type: 'Text', text: 'Done — the bug is fixed.' }], phase: 'final_answer' } } },
  { type: 'event_msg', timestamp: '2026-09-07T21:50:26.000Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 60000, cached_input_tokens: 8000, output_tokens: 700, total_tokens: 60700 } } } },
];

describe('codex conversation parser', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codex-parse-'));
    file = join(dir, 'rollout-2026-06-08T20-10-44-thread-1.jsonl');
    await writeFile(file, ROLLOUT_LINES.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf-8');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('extracts user and assistant turns from event_msg, skipping injected context and reasoning', async () => {
    const result = await parseCodexConversationMessages(file);

    expect(result.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant']);
    expect(result.messages[0]?.text).toBe('fix the bug');
    expect(result.messages[1]?.text).toBe('Checking the branch first.');
    expect(result.messages[2]?.text).toBe('Done — the bug is fixed.');
    // The injected AGENTS.md developer message must NOT surface as a user turn.
    expect(result.messages.some((m) => m.text.includes('permissions instructions'))).toBe(false);
  });

  it('pairs a function_call with its output into one work-log entry, extracting the shell command', async () => {
    const result = await parseCodexConversationMessages(file);

    const shell = result.workLog.find((w) => w.command === 'git status');
    expect(shell).toBeDefined();
    expect(shell?.label).toBe('Shell');
    expect(shell?.result).toContain('clean');
    // One entry for the call+output pair, not two.
    expect(result.workLog.filter((w) => w.id === 'call_1')).toHaveLength(1);
  });

  it('reports the latest cumulative token total and interleaves sequences monotonically', async () => {
    const result = await parseCodexConversationMessages(file);

    expect(result.totalTokens).toBe(60700);
    // Cost is derived from the canonical Codex cost parser (gpt-5.5 pricing on
    // the token_count usage), so it is non-zero rather than a hardcoded 0.
    expect(result.totalCost).toBeGreaterThan(0);
    const seqs = [...result.messages, ...result.workLog].map((x) => x.sequence ?? 0);
    const sorted = [...seqs].sort((a, b) => a - b);
    expect(seqs.length).toBeGreaterThan(0);
    expect(new Set(seqs).size).toBe(seqs.length); // all unique
    // PAN-5211: each row's sequence is the byte offset of the record that created it,
    // so re-sorting by sequence reconstructs original file order in the UI.
    const lineOffsets: number[] = [];
    let offset = 0;
    for (const l of ROLLOUT_LINES) { lineOffsets.push(offset); offset += Buffer.byteLength(JSON.stringify(l)) + 1; }
    for (const seq of seqs) expect(lineOffsets).toContain(seq);
    expect(result.lastSequence).toBe(sorted[sorted.length - 1]);
  });

  it('summarizes a completed Codex turn as not working even when the tmux session is alive', async () => {
    const result = await summarizeConversationActivity(file, { harness: 'codex' });

    expect(result.isWorking).toBe(false);
    expect(result.currentTool).toBeNull();
  });

  it('summarizes an unmatched Codex tool call as the current tool while fresh', async () => {
    const pendingToolFile = join(dir, 'rollout-pending-tool.jsonl');
    const lines = [
      { type: 'event_msg', timestamp: '2026-06-09T00:10:50.152Z', payload: { type: 'user_message', message: 'run tests' } },
      { type: 'response_item', timestamp: '2026-06-09T00:10:57.707Z', payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'npm test' }), call_id: 'call_pending' } },
    ];
    await writeFile(pendingToolFile, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf-8');

    const result = await summarizeConversationActivity(pendingToolFile, { harness: 'codex' });

    expect(result.isWorking).toBe(true);
    expect(result.currentTool).toBe('Shell');
  });

  it('keeps a narrated mid-turn Codex conversation "working" while tools run after the last message', async () => {
    // The bug in PAN-3770: codex narrates ("Checking the branch first.") and
    // then runs tools. The completed-looking assistant message must not end
    // the turn while tool activity follows it.
    const midTurnFile = join(dir, 'rollout-mid-turn.jsonl');
    const lines = [
      { type: 'event_msg', timestamp: new Date(Date.now() - 30_000).toISOString(), payload: { type: 'user_message', message: 'check the config' } },
      { type: 'event_msg', timestamp: new Date(Date.now() - 25_000).toISOString(), payload: { type: 'agent_message', message: 'Checking the branch first.' } },
      { type: 'response_item', timestamp: new Date(Date.now() - 20_000).toISOString(), payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'git status' }), call_id: 'call_mid' } },
      { type: 'response_item', timestamp: new Date(Date.now() - 15_000).toISOString(), payload: { type: 'function_call_output', call_id: 'call_mid', output: 'Output:\nclean\n' } },
    ];
    await writeFile(midTurnFile, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf-8');

    const result = await summarizeConversationActivity(midTurnFile, { harness: 'codex' });
    expect(result.isWorking).toBe(true);
  });

  it('marks a Codex turn complete when the final agent message trails all tool activity', async () => {
    const doneFile = join(dir, 'rollout-done.jsonl');
    const lines = [
      { type: 'event_msg', timestamp: new Date(Date.now() - 60_000).toISOString(), payload: { type: 'user_message', message: 'fix the bug' } },
      { type: 'response_item', timestamp: new Date(Date.now() - 50_000).toISOString(), payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'git status' }), call_id: 'call_done' } },
      { type: 'event_msg', timestamp: new Date(Date.now() - 5_000).toISOString(), payload: { type: 'agent_message', message: 'Done.' } },
      // usage tail after the final message is normal and must not un-complete the turn
      { type: 'event_msg', timestamp: new Date(Date.now() - 4_000).toISOString(), payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } } },
    ];
    await writeFile(doneFile, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf-8');

    const result = await summarizeConversationActivity(doneFile, { harness: 'codex' });
    expect(result.isWorking).toBe(false);
  });
});

/**
 * PAN-5633: a failed Codex turn writes the user message, then a `task_complete`
 * carrying `error`, and no agent message. The turn-end event must end the turn
 * and the error must reach the timeline.
 */
describe('codex conversation parser — turn-end events (PAN-5633)', () => {
  const AUTH_ERROR = 'Error running remote compact task: Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.';
  let dir: string;

  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'codex-turn-end-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  async function rollout(lines: unknown[]): Promise<string> {
    const file = join(dir, 'rollout-turn-end.jsonl');
    await writeFile(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf-8');
    return file;
  }

  function failedTurn(at: (offsetMs: number) => string): unknown[] {
    return [
      { type: 'event_msg', timestamp: at(-3_000), payload: { type: 'task_started', turn_id: 'turn-1' } },
      { type: 'event_msg', timestamp: at(-2_000), payload: { type: 'user_message', message: 'are you there?' } },
      { type: 'event_msg', timestamp: at(-1_000), payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: null, error: { message: AUTH_ERROR, codex_error_info: 'unauthorized' } } },
    ];
  }

  it('ends the turn on a failed task_complete and renders a Turn failed row', async () => {
    const base = Date.parse('2026-11-23T17:33:20.000Z');
    const file = await rollout(failedTurn((offset) => new Date(base + offset).toISOString()));

    const result = await parseCodexConversationMessages(file);

    expect(result.lastTurnCompletedAt).toBe(new Date(base - 1_000).toISOString());
    const last = result.workLog[result.workLog.length - 1];
    expect(last).toMatchObject({
      id: 'codex-turn-failed-turn-1',
      tone: 'error',
      label: 'Turn failed',
      toolTitle: 'Turn failed',
      detail: AUTH_ERROR,
      result: AUTH_ERROR,
    });
    expect(result.messages.map((m) => m.role)).toEqual(['user']);
  });

  it('a successful task_complete sets lastTurnCompletedAt and adds no error row', async () => {
    const file = await rollout([
      { type: 'event_msg', timestamp: '2026-11-18T14:30:40.000Z', payload: { type: 'task_started', turn_id: 'turn-0' } },
      { type: 'event_msg', timestamp: '2026-11-18T14:30:41.000Z', payload: { type: 'user_message', message: 'hi' } },
      { type: 'event_msg', timestamp: '2026-11-18T14:30:48.000Z', payload: { type: 'agent_message', message: 'Hello.' } },
      { type: 'event_msg', timestamp: '2026-11-18T14:30:49.000Z', payload: { type: 'task_complete', turn_id: 'turn-0', last_agent_message: 'Hello.' } },
    ]);

    const result = await parseCodexConversationMessages(file);

    expect(result.lastTurnCompletedAt).toBe('2026-11-18T14:30:49.000Z');
    expect(result.workLog.some((w) => w.tone === 'error')).toBe(false);
  });

  it('codex: a failed turn is not working even when the rollout is fresh', async () => {
    // Written now, so the rollout mtime is fresh and every recency guard passes.
    const now = Date.now();
    const file = await rollout(failedTurn((offset) => new Date(now + offset).toISOString()));

    const result = await summarizeConversationActivity(file, { harness: 'codex' });

    expect(result.isWorking).toBe(false);
    expect(result.currentTool).toBeNull();
  });
});

describe('codex conversation parser — a message to the operator alone (PAN-8481)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'codex-aside-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const said = (second: number, text: string, more: object = {}): object =>
    ({ type: 'event_msg', timestamp: `2026-12-31T10:00:0${second}.000Z`, payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'Text', text }], phase: 'final_answer', ...more } } });
  const QUESTION = [
    { type: 'event_msg', timestamp: '2026-12-31T10:00:00.000Z', payload: { type: 'user_message', message: 'paint the shed' } },
    { type: 'response_item', timestamp: '2026-12-31T10:00:01.000Z', payload: { type: 'function_call', name: 'request_user_input_async', call_id: 'c1', arguments: '{}' } },
    said(2, 'Red or blue?', { delivery: 'async', questions: [{ title: 'Red or blue?', options: ['red', 'blue'] }] }),
  ];
  const END = { type: 'event_msg', timestamp: '2026-12-31T10:00:09.000Z', payload: { type: 'task_complete' } };

  it('keeps the question in the transcript with its mark, and ends no turn with it in either reader', async () => {
    const file = join(dir, 'rollout-aside.jsonl');
    const read = async (lines: readonly object[]) => {
      await writeFile(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
      return { full: await parseCodexConversationMessages(file), tail: await parseCodexConversationActivity(file) };
    };

    const open = await read(QUESTION);
    expect(open.full.messages.map(({ text, aside }) => ({ text, aside }))).toEqual([{ text: 'paint the shed', aside: undefined }, { text: 'Red or blue?', aside: true }]);
    expect(open.full.lastTurnCompletedAt).toBeUndefined();
    expect(open.tail).toMatchObject({ lastMessageAside: true, lastTurnCompletedAt: undefined });

    const over = await read([...QUESTION, END]);
    expect([over.full.lastTurnCompletedAt, over.tail.lastTurnCompletedAt]).toEqual([END.timestamp, END.timestamp]);

    const answered = await read([...QUESTION, said(5, 'I primed the shed.')]);
    expect(answered.full.messages.at(-1)).not.toHaveProperty('aside');
    expect(answered.tail).toMatchObject({ lastMessageAside: false, lastTurnCompletedAt: '2026-12-31T10:00:05.000Z' });
  });
});

describe('codex conversation parser — continued after a sign-in (PAN-7429)', () => {
  const AUTH_ERROR = 'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.';
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codex-sign-in-'));
    file = join(dir, 'rollout-sign-in.jsonl');
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const event = (payload: Record<string, unknown>) => ({ type: 'event_msg', timestamp: new Date().toISOString(), payload });
  const started = (turnId: string, trigger = 'user') => event({ type: 'task_started', turn_id: turnId, turn_attribution: { turn_trigger: trigger } });
  const failed = (turnId: string, code = 'unauthorized', message = AUTH_ERROR) =>
    event({ type: 'task_complete', turn_id: turnId, error: { message, codex_error_info: code } });
  const failedTurn = (turnId: string, code?: string, message?: string) =>
    [started(turnId), event({ type: 'user_message', message: `question ${turnId}` }), failed(turnId, code, message)];
  const continued = started('t3', 'overdeck_sign_in_resume');
  const answer = event({ type: 'agent_message', message: 'Both answers.' });
  const write = (lines: unknown[]) => writeFile(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(''), 'utf-8');
  const RESUMED = 'Codex sign-in works again. Overdeck continued with your unanswered messages.';

  it('shows a continued turn as working in both parsers', async () => {
    await write([...failedTurn('t1'), ...failedTurn('t2'), continued]);

    const full = await parseCodexConversationMessages(file);
    expect(full.lastTurnCompletedAt).toBeUndefined();
    expect(full.workLog.at(-1)).toMatchObject({ id: 'codex-sign-in-resumed-t3', tone: 'info', label: RESUMED });
    const tail = await parseCodexConversationActivity(file);
    expect(tail.lastTurnCompletedAt).toBeUndefined();
    expect(tail.lastWorkCreatedAt).toBe(continued.timestamp);
    expect(tail.lastWorkSequence).toBe(full.workLog.at(-1)?.sequence);
    expect((await summarizeConversationActivity(file, { harness: 'codex' })).isWorking).toBe(true);
  });

  it('counts the continued turn as recognized activity', async () => {
    const filler = event({ type: 'token_count', info: null, pad: 'x'.repeat(CODEX_ACTIVITY_TAIL_BYTES) });
    await write([...failedTurn('t1'), filler, continued]);
    const tail = await parseCodexConversationActivity(file);
    expect(tail.messageCount).toBe(0); // The narrow window sufficed, so it never reached the older message.
    expect((await summarizeConversationActivity(file, { harness: 'codex' })).isWorking).toBe(true);
  });

  it('adds no row for a turn with another trigger', async () => {
    await write([...failedTurn('t1'), started('t2')]);
    const full = await parseCodexConversationMessages(file);
    expect(full.workLog.map((row) => row.id)).toEqual(['codex-turn-failed-t1']);
    expect(full.lastTurnCompletedAt).toBeDefined();
  });

  it.each([
    ['an assistant message', answer],
    ['a turn that ends without an error', event({ type: 'task_complete', turn_id: 't3' })],
  ])('rewrites expired sign-in rows after %s', async (_name, record) => {
    await write([...failedTurn('t1'), ...failedTurn('t2'), continued, record]);
    const { workLog } = await parseCodexConversationMessages(file);
    expect(workLog.map((row) => row.id)).toEqual(['codex-turn-failed-t1', 'codex-turn-failed-t2', 'codex-sign-in-resumed-t3']);
    for (const row of workLog.slice(0, 2)) {
      expect(row).toMatchObject({ tone: 'info', label: 'Sign-in had expired', detail: 'The Codex sign-in had expired. It works again.' });
      expect(JSON.stringify(row)).not.toMatch(/sign in again|Turn failed/);
    }
  });

  it('keeps them while the continuation fails again', async () => {
    await write([...failedTurn('t1'), continued, failed('t3')]);
    const { workLog, lastTurnCompletedAt } = await parseCodexConversationMessages(file);
    expect(workLog.map((row) => [row.id, row.label])).toEqual([
      ['codex-turn-failed-t1', 'Turn failed'], ['codex-sign-in-resumed-t3', RESUMED], ['codex-turn-failed-t3', 'Turn failed'],
    ]);
    expect(workLog[0]?.detail).toBe(AUTH_ERROR);
    expect(lastTurnCompletedAt).toBeDefined();
  });

  it('leaves usage-limit failures alone', async () => {
    await write([...failedTurn('t1', 'usage_limit_exceeded', 'You have hit your usage limit.'), started('t2'), answer]);
    const { workLog } = await parseCodexConversationMessages(file);
    expect(workLog).toHaveLength(1);
    expect(workLog[0]).toMatchObject({ tone: 'error', label: 'Turn failed', detail: 'You have hit your usage limit.' });
  });

  it('gives the same rows for an incremental and a full read', async () => {
    const lines = [...failedTurn('t1'), ...failedTurn('t2'), continued, answer, event({ type: 'task_complete', turn_id: 't3' })];
    for (let count = 1; count <= lines.length; count += 1) {
      await write(lines.slice(0, count));
      await parseCodexConversationMessages(file);
    }
    const incremental = await parseCodexConversationMessages(file);
    const copy = join(dir, 'rollout-copy.jsonl');
    await writeFile(copy, await readFile(file));
    const full = await parseCodexConversationMessages(copy);
    expect(incremental.workLog).toEqual(full.workLog);
    expect(incremental.workLog[0]?.label).toBe('Sign-in had expired');
  });

  it('skips a failed row that the window already dropped', () => {
    const accumulator = createCodexConversationAccumulator('/fixture.jsonl', { maxRetainedChars: 2_000, windowTargetChars: 500 });
    const filler = event({ type: 'user_message', message: 'x'.repeat(3_000) });
    for (const line of [...failedTurn('t1'), filler, ...failedTurn('t2'), answer]) accumulator.push(JSON.stringify(line));
    const { workLog } = accumulator.result(0, 0);
    expect(workLog.map((row) => [row.id, row.label])).toEqual([['codex-turn-failed-t2', 'Sign-in had expired']]);
  });
});

/**
 * PAN-3781 — codex-cli >= 0.153.4 renamed the rollout's message events. Every
 * assertion here has a twin in the legacy suite above; both shapes must render
 * identically, because old rollouts on disk keep the old names forever.
 */
describe('codex conversation parser — cli >= 0.153.4 item_completed shape', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codex-parse-item-'));
    file = join(dir, 'rollout-2026-09-07T17-50-12-thread-2.jsonl');
    await writeFile(file, ITEM_COMPLETED_ROLLOUT_LINES.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf-8');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('extracts user and assistant turns from item_completed, across both content-type casings', async () => {
    const result = await parseCodexConversationMessages(file);

    expect(result.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant']);
    // Lowercase 'text' part on UserMessage; the image part contributes nothing.
    expect(result.messages[0]?.text).toBe('fix the bug');
    // Capitalised 'Text' part on AgentMessage — commentary renders like the
    // legacy agent_message narration did.
    expect(result.messages[1]?.text).toBe('Checking the branch first.');
    expect(result.messages[2]?.text).toBe('Done — the bug is fixed.');
    expect(result.messages.some((m) => m.text.includes('injected AGENTS.md'))).toBe(false);
    // Reasoning items stay internal.
    expect(result.messages.some((m) => m.text.includes('chain of thought'))).toBe(false);
  });

  it('builds the work log from response_item only, so a CommandExecution item does not duplicate the row', async () => {
    const result = await parseCodexConversationMessages(file);

    const shell = result.workLog.filter((w) => w.command === 'git status');
    expect(shell).toHaveLength(1);
    expect(shell[0]?.result).toContain('clean');
    expect(result.workLog).toHaveLength(1);
  });

  it('still reports cumulative tokens and non-zero cost on the new shape', async () => {
    const result = await parseCodexConversationMessages(file);

    expect(result.totalTokens).toBe(60700);
    expect(result.totalCost).toBeGreaterThan(0);
  });
});

/** PAN-5211: stored tool results are bounded even when no reader scrub ran first. */
describe('codex conversation parser — bounded tool results', () => {
  const record = (payload: object) => JSON.stringify({ type: 'response_item', timestamp: '2026-11-13T00:00:00.000Z', payload });

  function parseDirect(output: unknown) {
    const accumulator = createCodexConversationAccumulator('/nonexistent/rollout.jsonl');
    accumulator.push(record({ type: 'custom_tool_call', name: 'screenshot', input: 'take', call_id: 'call_img' }));
    accumulator.push(record({ type: 'custom_tool_call_output', call_id: 'call_img', output }));
    return accumulator.result(0, 0);
  }

  it('stores an input_image data URL as a placeholder next to its text', () => {
    const image = `data:image/png;base64,${Buffer.alloc(1024 * 1024, 3).toString('base64')}`;
    const result = parseDirect([
      { type: 'input_text', text: 'Screenshot of the login page' },
      { type: 'input_image', image_url: image, detail: 'high' },
    ]);

    const stored = result.workLog[0]?.result ?? '';
    expect(stored).toContain('Screenshot of the login page');
    expect(stored).toContain('[image: png, ');
    expect(stored).not.toContain('data:image');
  });

  it('cuts a 100,000-character string output to the stored cap plus the marker', () => {
    const result = parseDirect('q'.repeat(100_000));

    const stored = result.workLog[0]?.result ?? '';
    expect(stored).toContain('characters omitted');
    expect(stored.replace(/\n\n… \[[\d,]+ characters omitted\] …\n\n/, '').length).toBeLessThanOrEqual(65_536);
  });
});

/** PAN-5211: outputs attach through the stored call index, not a linear search. */
describe('codex conversation parser — stored call index', () => {
  const record = (payload: object) => JSON.stringify({ type: 'response_item', timestamp: '2026-11-13T00:00:00.000Z', payload });

  it('attaches 5,000 interleaved outputs to their calls', () => {
    const accumulator = createCodexConversationAccumulator('/nonexistent/rollout.jsonl');
    for (let i = 0; i < 5_000; i++) {
      accumulator.push(record({ type: 'function_call', name: 'exec_command', arguments: '{"cmd":"true"}', call_id: `call-${i}` }));
      if (i > 0) accumulator.push(record({ type: 'function_call_output', call_id: `call-${i - 1}`, output: `out-${i - 1}` }));
    }
    accumulator.push(record({ type: 'function_call_output', call_id: 'call-4999', output: 'out-4999' }));

    const { workLog } = accumulator.result(0, 0);
    expect(workLog).toHaveLength(5_000);
    for (let i = 0; i < 5_000; i++) expect(workLog[i]?.result).toBe(`out-${i}`);
  });

  it('leaves an earlier snapshot entry without the result that arrived later', () => {
    const accumulator = createCodexConversationAccumulator('/nonexistent/rollout.jsonl');
    accumulator.push(record({ type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls"}', call_id: 'call-a' }));
    const before = accumulator.result(0, 0);
    accumulator.push(record({ type: 'function_call_output', call_id: 'call-a', output: 'listing' }));
    const after = accumulator.result(0, 0);

    expect(before.workLog[0]?.result).toBeUndefined();
    expect(after.workLog[0]?.result).toBe('listing');
  });
});

/** PAN-5211 D8: an over-cap accumulator keeps a window of its newest rows. */
describe('codex conversation parser — in-memory window', () => {
  const event = (payload: object) => JSON.stringify({ type: 'event_msg', timestamp: '2026-11-13T00:00:00.000Z', payload });

  function pushRows(count: number, onPush?: (result: ReturnType<ReturnType<typeof createCodexConversationAccumulator>['result']>) => void) {
    const accumulator = createCodexConversationAccumulator('/nonexistent/rollout.jsonl', {
      maxRetainedChars: 20_000, windowTargetChars: 15_000,
    });
    let offset = 0;
    let lastRowOffset = 0;
    for (let i = 0; i < count; i++) {
      const text = event({ type: 'user_message', message: `row ${i} ${'x'.repeat(950)}` });
      lastRowOffset = offset;
      accumulator.push(text, { offset, length: Buffer.byteLength(text) });
      offset += Buffer.byteLength(text) + 1;
      const tokens = event({ type: 'token_count', info: { total_token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: (i + 1) * 100 } } });
      accumulator.push(tokens, { offset, length: Buffer.byteLength(tokens) });
      offset += Buffer.byteLength(tokens) + 1;
      onPush?.(accumulator.result(offset, 0));
    }
    return { accumulator, lastRowOffset };
  }

  it('keeps at most maxRetainedChars and the newest row', () => {
    const { accumulator } = pushRows(200);
    const result = accumulator.result(0, 0);

    expect(accumulator.retainedChars()).toBeLessThanOrEqual(20_000);
    expect(result.messages.length).toBeLessThan(200);
    expect(result.messages[result.messages.length - 1]?.text.startsWith('row 199 ')).toBe(true);
  });

  it('reports the oldest kept row as historyStartOffset and keeps totals for all rows', () => {
    const { accumulator, lastRowOffset } = pushRows(200);
    const result = accumulator.result(0, 0);

    expect(result.historyStartOffset).toBe(result.messages[0]?.sequence);
    expect(result.historyStartOffset).toBeGreaterThan(0);
    expect(result.totalTokens).toBe(200 * 100);
    expect(result.lastSequence).toBe(lastRowOffset);
  });

  it('keeps the kept-row prefix identical across appends between two slides', () => {
    const snapshots: string[][] = [];
    pushRows(200, (result) => snapshots.push(result.messages.map((m) => m.id)));

    let slides = 0;
    for (let i = 1; i < snapshots.length; i++) {
      const previous = snapshots[i - 1]!;
      const next = snapshots[i]!;
      if (next[0] === previous[0]) expect(next.slice(0, previous.length)).toEqual(previous);
      else slides += 1;
    }
    expect(slides).toBeGreaterThan(1);
    expect(slides).toBeLessThan(snapshots.length / 3);
  });
});

describe('parseCodexConversationActivity (PAN-6479)', () => {
  let dir: string;
  let file: string;
  let clock = 0;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codex-activity-'));
    file = join(dir, 'rollout-2026-12-12T00-00-00-thread-a.jsonl');
    clock = 0;
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** A distinct timestamp per line, so no record falls back to new Date(). */
  const nextTs = (): string => new Date(Date.UTC(2026, 11, 12) + (clock++) * 1000).toISOString();
  const jsonl = (value: unknown): string => JSON.stringify(value) + '\n';
  const userMessage = (message: string, images?: string[]): string =>
    jsonl({ type: 'event_msg', timestamp: nextTs(), payload: { type: 'user_message', message, ...(images ? { images } : {}) } });
  const agentMessage = (message: string): string =>
    jsonl({ type: 'event_msg', timestamp: nextTs(), payload: { type: 'agent_message', message } });
  const taskComplete = (): string => jsonl({ type: 'event_msg', timestamp: nextTs(), payload: { type: 'task_complete' } });
  const turnAborted = (): string => jsonl({ type: 'event_msg', timestamp: nextTs(), payload: { type: 'turn_aborted' } });
  const functionCall = (callId: string, name: string, args: unknown): string =>
    jsonl({ type: 'response_item', timestamp: nextTs(), payload: { type: 'function_call', name, arguments: JSON.stringify(args), call_id: callId } });
  const functionOutput = (callId: string, output: string): string =>
    jsonl({ type: 'response_item', timestamp: nextTs(), payload: { type: 'function_call_output', call_id: callId, output } });
  const tokenCount = (pad = 'x'.repeat(1000)): string =>
    jsonl({ type: 'event_msg', timestamp: nextTs(), payload: { type: 'token_count', info: { total_token_usage: { total_tokens: clock } }, pad } });
  /** token_count lines totalling at least `bytes`. */
  const filler = (bytes: number): string[] => {
    const lines: string[] = [];
    let total = 0;
    while (total < bytes) {
      const next = tokenCount();
      lines.push(next);
      total += Buffer.byteLength(next);
    }
    return lines;
  };
  const imageDataUrl = (bytes: number): string => `data:image/png;base64,${'iVBORw0K'.repeat(Math.ceil(bytes / 8))}`;
  const timestampOf = (line: string): string => (JSON.parse(line) as { timestamp: string }).timestamp;

  /** Write `lines` once; return each line's absolute byte offset and the file size. */
  const writeRollout = async (lines: string[]): Promise<{ offsets: number[]; size: number }> => {
    const offsets: number[] = [];
    let size = 0;
    for (const line of lines) {
      offsets.push(size);
      size += Buffer.byteLength(line);
    }
    await writeFile(file, lines.join(''), 'utf-8');
    expect((await stat(file)).size).toBe(size);
    return { offsets, size };
  };

  /** readCodexActivityTail through a read() wrapper that counts the bytes it returns. */
  const readCounted = async (size: number): Promise<{ snapshot: Awaited<ReturnType<typeof readCodexActivityTail>>; total: number }> => {
    const handle = await open(file, 'r');
    let total = 0;
    try {
      const wrapped = {
        read: (buffer: Buffer, offset: number, length: number, position: number) =>
          handle.read(buffer, offset, length, position).then((result) => {
            total += result.bytesRead;
            return result;
          }),
      } as unknown as Pick<FileHandle, 'read'>;
      const snapshot = await readCodexActivityTail(wrapped, size, (await handle.stat()).mtimeMs);
      return { snapshot, total };
    } finally {
      await handle.close();
    }
  };

  it('reads only the tail: a 1 MiB image message at the head is never seen', async () => {
    const lines = [
      userMessage('look at this', [imageDataUrl(1024 * 1024)]),
      ...filler(3 * 1024 * 1024),
      userMessage('fix the bug'),
      functionCall('c1', 'exec_command', { cmd: 'git status' }),
      functionOutput('c1', 'clean'),
      agentMessage('Done.'),
      taskComplete(),
    ];
    const { offsets, size } = await writeRollout(lines);
    expect(offsets[1]!).toBeLessThan(size - CODEX_ACTIVITY_TAIL_BYTES - 1);

    const snapshot = await parseCodexConversationActivity(file);

    expect(snapshot.lastMessageRole).toBe('assistant');
    expect(snapshot.lastMessageId).toBe(`codex-agent-@${offsets[lines.length - 2]}`);
    expect(snapshot.lastTurnCompletedAt).toBe(timestampOf(lines[lines.length - 1]!));
    expect(snapshot.currentTool).toBeNull();
    expect(snapshot.messageCount).toBe(2);
    expect(snapshot.inconclusive).toBe(false);
    expect(snapshot.size).toBe(size);
  });

  it('sees an image-bearing user message inside the 512 KiB window as an open turn', async () => {
    const image = userMessage('see screenshot', [imageDataUrl(300 * 1024)]);
    const lines = [...filler(1024 * 1024), agentMessage('Done.'), taskComplete(), image];
    const { size } = await writeRollout(lines);
    expect(Buffer.byteLength(image)).toBeLessThan(CODEX_ACTIVITY_TAIL_BYTES);

    const { snapshot, total } = await readCounted(size);

    expect(total).toBe(CODEX_ACTIVITY_TAIL_BYTES + 1);
    expect(snapshot.lastMessageRole).toBe('user');
    expect(snapshot.lastTurnCompletedAt).toBeUndefined();
    expect(snapshot.inconclusive).toBe(false);
  });

  it('widens to 4 MiB when the last 512 KiB holds only token_count lines', async () => {
    const lines = [agentMessage('Done.'), taskComplete(), ...filler(CODEX_ACTIVITY_TAIL_BYTES + 64 * 1024)];
    await writeRollout(lines);

    const snapshot = await parseCodexConversationActivity(file);

    expect(snapshot.lastMessageRole).toBe('assistant');
    expect(snapshot.lastMessageId).toBe('codex-agent-@0');
    expect(snapshot.lastTurnCompletedAt).toBe(timestampOf(lines[1]!));
    expect(snapshot.inconclusive).toBe(false);
  });

  it('finds an image user message longer than the 512 KiB window when it is the last line', async () => {
    const image = userMessage('see screenshot', [imageDataUrl(1024 * 1024)]);
    const lines = [...filler(512 * 1024), agentMessage('Done.'), taskComplete(), image];
    await writeRollout(lines);
    expect(Buffer.byteLength(image)).toBeGreaterThan(CODEX_ACTIVITY_TAIL_BYTES + 1);

    const snapshot = await parseCodexConversationActivity(file);

    expect(snapshot.lastMessageRole).toBe('user');
    expect(snapshot.lastTurnCompletedAt).toBeUndefined();
    expect(snapshot.messageCount).toBe(2);
    expect(snapshot.inconclusive).toBe(false);
  });

  it('clears pending tools at a turn end, and clears a call whose output is empty', async () => {
    await writeRollout([userMessage('go'), functionCall('c1', 'exec_command', { cmd: 'sleep 100' })]);
    expect((await parseCodexConversationActivity(file)).currentTool).toBe('Shell');

    await writeRollout([userMessage('go'), functionCall('c1', 'exec_command', { cmd: 'sleep 100' }), turnAborted()]);
    const aborted = await parseCodexConversationActivity(file);
    expect(aborted.currentTool).toBeNull();
    expect(aborted.lastTurnCompletedAt).toBeDefined();

    await writeRollout([userMessage('go'), functionCall('c2', 'apply_patch', { patch: '' }), functionOutput('c2', '')]);
    expect((await parseCodexConversationActivity(file)).currentTool).toBeNull();
  });

  it('returns an empty, conclusive snapshot for a 0-byte file', async () => {
    await writeRollout([]);

    const snapshot = await parseCodexConversationActivity(file);

    expect(snapshot).toMatchObject({
      size: 0,
      messageCount: 0,
      lastMessageId: null,
      lastMessageRole: null,
      currentTool: null,
      inconclusive: false,
    });
    expect(snapshot.lastTurnCompletedAt).toBeUndefined();
  });

  it('keeps a record that starts exactly at size - CODEX_ACTIVITY_TAIL_BYTES (D14)', async () => {
    const a = agentMessage('Done.');
    const t = taskComplete();
    const f = filler(64 * 1024);
    // Pad the final filler line so A + T + F is exactly CODEX_ACTIVITY_TAIL_BYTES long.
    const fixed = Buffer.byteLength(a) + Buffer.byteLength(t) + f.reduce((n, line) => n + Buffer.byteLength(line), 0);
    const emptyPadLength = Buffer.byteLength(tokenCount(''));
    f.push(tokenCount('y'.repeat(CODEX_ACTIVITY_TAIL_BYTES - fixed - emptyPadLength)));
    const lines = [...filler(1024 * 1024 + 1), a, t, ...f];
    const { offsets, size } = await writeRollout(lines);
    const offsetOfA = offsets[lines.indexOf(a)]!;
    expect(offsetOfA).toBe(size - CODEX_ACTIVITY_TAIL_BYTES);

    const snapshot = await parseCodexConversationActivity(file);

    expect(snapshot.lastMessageId).toBe(`codex-agent-@${size - CODEX_ACTIVITY_TAIL_BYTES}`);
    expect(snapshot.lastTurnCompletedAt).toBe(timestampOf(t));
    expect(snapshot.messageCount).toBe(1);
  });

  it('reads exactly 512 KiB + 1 bytes, or 4 MiB + 1 bytes when it widens (NFR-2)', async () => {
    const eightMiB = 8 * 1024 * 1024;

    const nearEnd = agentMessage('Done.');
    const narrowLines = [...filler(eightMiB), nearEnd, ...filler(64 * 1024)];
    const narrowRollout = await writeRollout(narrowLines);
    expect(narrowRollout.size).toBeGreaterThanOrEqual(eightMiB);
    const narrow = await readCounted(narrowRollout.size);
    expect(narrow.total).toBe(CODEX_ACTIVITY_TAIL_BYTES + 1);
    expect(narrow.snapshot.lastMessageId).toBe(`codex-agent-@${narrowRollout.offsets[narrowLines.indexOf(nearEnd)]}`);

    const farFromEnd = agentMessage('Done earlier.');
    const wideLines = [...filler(eightMiB), farFromEnd, ...filler(1024 * 1024)];
    const wideRollout = await writeRollout(wideLines);
    const offsetOfMessage = wideRollout.offsets[wideLines.indexOf(farFromEnd)]!;
    expect(wideRollout.size).toBeGreaterThanOrEqual(eightMiB);
    expect(offsetOfMessage).toBeLessThan(wideRollout.size - CODEX_ACTIVITY_TAIL_BYTES - 1);
    expect(offsetOfMessage).toBeGreaterThan(wideRollout.size - CODEX_ACTIVITY_MAX_TAIL_BYTES);
    const wide = await readCounted(wideRollout.size);
    expect(wide.total).toBe(CODEX_ACTIVITY_MAX_TAIL_BYTES + 1);
    expect(wide.snapshot.lastMessageId).toBe(`codex-agent-@${offsetOfMessage}`);
    expect(wide.snapshot.inconclusive).toBe(false);
  });

  it('rejects when the file ends before the requested range (it shrank after stat)', async () => {
    const shrunk = { read: async () => ({ bytesRead: 0, buffer: Buffer.alloc(0) }) } as unknown as Pick<FileHandle, 'read'>;
    await expect(readCodexActivityTail(shrunk, 3, Date.now())).rejects.toThrow('changed during activity read');
  });

  it('is inconclusive when the 4 MiB window holds no recognized record and does not reach byte 0 (D13)', async () => {
    const head = [userMessage('go'), agentMessage('Done.'), taskComplete()];

    const long = await writeRollout([...head, ...filler(CODEX_ACTIVITY_MAX_TAIL_BYTES + 64 * 1024)]);
    expect(long.size - long.offsets[2]!).toBeGreaterThan(CODEX_ACTIVITY_MAX_TAIL_BYTES + 1);
    const inconclusive = await parseCodexConversationActivity(file);
    expect(inconclusive.inconclusive).toBe(true);
    expect(inconclusive.messageCount).toBe(0);

    const trimmedLines = [...filler(1024 * 1024), ...head, ...filler(3 * 1024 * 1024)];
    const trimmed = await writeRollout(trimmedLines);
    expect(trimmed.size - trimmed.offsets[trimmedLines.indexOf(head[2]!)]!).toBeLessThan(CODEX_ACTIVITY_MAX_TAIL_BYTES);
    const conclusive = await parseCodexConversationActivity(file);
    expect(conclusive.inconclusive).toBe(false);
    expect(conclusive.lastTurnCompletedAt).toBe(timestampOf(head[2]!));
  });
});
