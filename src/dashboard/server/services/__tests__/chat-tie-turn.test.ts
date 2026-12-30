/**
 * PAN-7880 D-4: prompts that the parsed messages do not show. Every transcript here is a real file that goes
 * through the real parser, because hand-made messages cannot miss what the parser leaves out.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { HarnessTranscriptKind } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readAnswerTo, tieTurnEnds, type TieAnswer } from '../chat-tie-answer.js';
import { turnOfMessage } from '../chat-tie-turn.js';
import { parseEntireConversation } from '../conversation/parser.js';
import { parsePiConversationMessages } from '../pi-conversation-parser.js';

const MARKER = '6f1c2d3e-0000-4000-8000-000000000001';
const OURS = `From Slack: Ada wrote in the Slack channel "design" (chat message ${MARKER}). When is it ready?`;
const FRIDAY = 'It is ready on Friday.';
const PRIVATE = 'The pricing export is done. Our margin is 40%.';

let next = 0;
const at = (): { uuid: string; timestamp: string } => ({ uuid: `u${(next += 1)}`, timestamp: new Date(Date.UTC(2026, 11, 28, 12, 0, next)).toISOString() });
const typed = (content: string): object => ({ type: 'user', origin: { kind: 'human' }, promptSource: 'typed', message: { role: 'user', content }, ...at() });
const says = (text: string, more: object = {}): object => ({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] }, ...more, ...at() });
const runs = (id: string): object => ({ type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'x' } }] }, ...at() });
const result = (id: string): object => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, ...at() });
const report = (id: string): string => `<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n</task-notification>`;
/** The report starts a turn. */
const reportRow = (id: string): object => ({ type: 'user', origin: { kind: 'task-notification' }, promptSource: 'system', message: { role: 'user', content: report(id) }, ...at() });
const queued = (prompt: string, commandMode: string, kind: string): object => ({ type: 'attachment', attachment: { type: 'queued_command', prompt, commandMode, origin: { kind } }, ...at() });
/** The report joins the turn that runs. */
const reportInTurn = (id: string): object => queued(report(id), 'task-notification', 'task-notification');

/** The operator's own work, before the message. */
const BEFORE = [typed('export the prices'), runs('operators'), result('operators'), says('It runs in the background.')];

let dir: string;
beforeEach(async () => {
  // After the records of BEFORE: the parser sorts by time.
  next = BEFORE.length;
  dir = await mkdtemp(join(tmpdir(), 'tie-turn-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function write(records: readonly object[]): Promise<string> {
  const path = join(dir, 'session.jsonl');
  await writeFile(path, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
  return path;
}
async function answerIn(records: readonly object[], parse: (path: string) => Promise<{ messages: { role: string; text: string; sequence?: number; createdAt?: string }[] }> = parseEntireConversation, kind: HarnessTranscriptKind = 'claude-jsonl'): Promise<TieAnswer> {
  const path = await write(records);
  return readAnswerTo('otter', MARKER, { messages: async () => (await parse(path)).messages, transcript: async () => path, turnEnds: (_name, file) => tieTurnEnds(file, kind) });
}

describe('a Claude Code turn', () => {
  it('that is only ours has its answer, with tool calls, a skill and a compaction in it', async () => {
    const skill = { type: 'user', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill: /x' }] }, ...at() };
    const summary = { type: 'user', isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation' }, ...at() };
    const enqueued = { type: 'queue-operation', operation: 'enqueue', content: OURS, ...at() };
    expect(await answerIn([...BEFORE, enqueued, typed(OURS), runs('a'), result('a'), skill, summary, says(FRIDAY)])).toEqual({ kind: 'answer', text: FRIDAY });
  });

  it('is mixed when the report of the operator\'s task starts the next turn', async () => {
    expect(await answerIn([...BEFORE, typed(OURS), says(FRIDAY), reportRow('operators'), says(PRIVATE)])).toEqual({ kind: 'mixed', text: FRIDAY });
    // Claude Code writes the thinking of the last message as a record of its own, which has the end of the turn too.
    const thinks = { type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: 'x' }] }, ...at() };
    expect(await answerIn([typed(OURS), runs('a'), result('a'), { ...thinks, ...at() }, says(FRIDAY), reportRow('operators'), { ...thinks, ...at() }, says(PRIVATE)])).toEqual({ kind: 'mixed', text: FRIDAY });
  });

  it('is mixed when that report joins our turn', async () => {
    expect(await answerIn([...BEFORE, typed(OURS), runs('a'), reportInTurn('operators'), result('a'), says(`${PRIVATE} ${FRIDAY}`)])).toEqual({ kind: 'mixed', text: `${PRIVATE} ${FRIDAY}` });
  });

  it('keeps its answer when the report is of a task that it started itself', async () => {
    expect(await answerIn([...BEFORE, typed(OURS), runs('ours'), result('ours'), reportInTurn('ours'), says(FRIDAY)])).toEqual({ kind: 'answer', text: FRIDAY });
    expect(await answerIn([...BEFORE, typed(OURS), runs('ours'), result('ours'), says('I look.'), reportRow('ours'), says(FRIDAY)])).toEqual({ kind: 'answer', text: FRIDAY });
  });

  it('is mixed when both kinds of task report, and when a report names no task', async () => {
    expect(await answerIn([...BEFORE, typed(OURS), runs('ours'), result('ours'), reportInTurn('ours'), reportInTurn('operators'), says(PRIVATE)])).toEqual({ kind: 'mixed', text: PRIVATE });
    const nameless = queued('<task-notification><status>completed</status></task-notification>', 'task-notification', 'task-notification');
    expect(await answerIn([...BEFORE, typed(OURS), nameless, says(PRIVATE)])).toEqual({ kind: 'mixed', text: PRIVATE });
  });

  it('is mixed when our message came into a turn that ran already', async () => {
    expect(await answerIn([...BEFORE, reportRow('operators'), runs('a'), queued(OURS, 'prompt', 'human'), result('a'), says(`${PRIVATE} ${FRIDAY}`)])).toEqual({ kind: 'mixed', text: `${PRIVATE} ${FRIDAY}` });
  });

  it('is mixed after any other hidden prompt, such as the message of another agent', async () => {
    const peer = { type: 'user', isMeta: true, origin: { kind: 'peer' }, message: { role: 'user', content: '<agent-message>hi</agent-message>' }, ...at() };
    expect(await answerIn([typed(OURS), says(FRIDAY), peer, says(PRIVATE)])).toEqual({ kind: 'mixed', text: FRIDAY });
  });

  it('has no answer when it ends on an API error', async () => {
    const failed = says('API Error: 529 Overloaded', { isApiErrorMessage: true });
    expect(await answerIn([typed(OURS), says('I look.'), failed])).toEqual({ kind: 'interrupted' });
    expect(await answerIn([typed(OURS), failed, says(FRIDAY)])).toEqual({ kind: 'answer', text: FRIDAY });
  });
});

describe('a turn of another harness', () => {
  const pi = (role: string, text: string): object => ({ type: 'message', id: at().uuid, timestamp: at().timestamp, message: { role, content: [{ type: 'text', text }], ...(role === 'assistant' ? { stopReason: 'stop' } : {}) } });
  const codexUser = (text: string): object => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });

  it('of Pi is mixed after a message that an extension sent to the model', async () => {
    const notice = { type: 'custom_message', customType: 'subagent-notify', content: PRIVATE, display: true, ...at() };
    expect(await answerIn([pi('user', OURS), pi('assistant', FRIDAY)], parsePiConversationMessages)).toEqual({ kind: 'answer', text: FRIDAY });
    expect(await answerIn([pi('user', OURS), notice, pi('assistant', PRIVATE)], parsePiConversationMessages, 'ohmypi-jsonl')).toEqual({ kind: 'mixed', text: PRIVATE });
  });

  it('of Codex is foreign after the report of a subagent, and not after its own context', async () => {
    const own = [codexUser(OURS), codexUser('<environment_context>x</environment_context>')];
    expect(await turnOfMessage(await write(own), MARKER)).toBe('own');
    expect(await turnOfMessage(await write([...own, codexUser('<subagent_notification>x</subagent_notification>')]), MARKER)).toBe('foreign');
  });
});

describe('where the message is looked for', () => {
  it('is from its row on, then in the whole file, and one that is nowhere is foreign', async () => {
    const path = await write([typed(OURS), says(FRIDAY)]);
    expect(await turnOfMessage(path, MARKER, 0)).toBe('own');
    expect(await turnOfMessage(path, MARKER, 100_000)).toBe('own');
    expect(await turnOfMessage(path, 'another-marker')).toBe('foreign');
  });
});
