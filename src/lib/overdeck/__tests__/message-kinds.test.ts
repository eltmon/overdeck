/** PAN-7204 WI-4: who sent each message, on every list the server sends. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatMessage, ConversationEvent, OutlineRow } from '@overdeck/contracts';
import { Effect, Stream } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseConversationMessages } from '../../../dashboard/server/services/conversation/parser.js';
import { createConversation } from '../conversations.js';
import * as infra from '../infra.js';
import { recordMessageOrigin } from '../message-origins.js';
import { streamWithMessageKinds, withMessageKinds, withOutlineSenders } from '../message-kinds.js';

const T0 = Date.parse('2026-12-24T04:00:00.000Z');
const SESSION = 'conv-a';
let home: string;

const user = (id: string, text: string, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id, role: 'user', text, createdAt: new Date(T0).toISOString(), sequence: 1, ...extra });
const kindOf = (message: ChatMessage) => {
  const [result] = withMessageKinds(SESSION, [message]);
  return { kind: result!.kind, senderName: result!.senderName };
};

/** The rows the Claude parser makes of these transcript records. */
async function parsed(...records: Record<string, unknown>[]): Promise<ChatMessage[]> {
  const file = join(home, 'session.jsonl');
  writeFileSync(file, records.map((record, i) => JSON.stringify({
    type: 'user', uuid: `u${i}`, timestamp: new Date(T0 + i).toISOString(), ...record,
  })).join('\n') + '\n');
  return (await parseConversationMessages(file)).messages;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7204-kinds-'));
  vi.stubEnv('OVERDECK_HOME', home);
  infra.closeOverdeckDatabase();
});

afterEach(() => {
  vi.restoreAllMocks();
  infra.closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('withMessageKinds without a record', () => {
  it.each<[string, string, { kind: string; senderName?: string }]>([
    ['typed text', 'Fix the login page', { kind: 'typed' }],
    ['a rendered slash command', '/effort high', { kind: 'typed' }],
    ['a raw slash command record', '<command-name>/clear</command-name>', { kind: 'system' }],
    ['a task notification', '<task-notification>done</task-notification>', { kind: 'system' }],
    ['a Deacon notice', '[Deacon] still there?', { kind: 'system' }],
    ['an Overdeck notice', '[Overdeck] The dashboard restarted', { kind: 'system' }],
    ['a system notification', '[SYSTEM NOTIFICATION - NOT USER INPUT]', { kind: 'system' }],
    ['a fork summary', '## Conversation Summary Fork\nContext', { kind: 'handoff' }],
    ['an old Flywheel text', 'From the Flywheel: main is green', { kind: 'agent', senderName: 'Flywheel' }],
  ])('%s', (_name, text, expected) => {
    expect(kindOf(user('m1', text))).toEqual({ senderName: undefined, ...expected });
  });

  it('has no bar for a command that only the terminal ran', () => {
    expect(kindOf(user('m1', '/model', { localCommand: true })).kind).toBe('system');
  });

  it('marks only the named first message of a handoff', () => {
    const rows = withMessageKinds(SESSION, [user('m1', 'Read the brief'), user('m2', 'Go on')], { handoffMessageId: 'm1' });
    expect(rows.map((row) => row.kind)).toEqual(['handoff', 'typed']);
  });

  it('leaves assistant rows alone', () => {
    const assistant: ChatMessage = { id: 'a1', role: 'assistant', text: 'Done', createdAt: new Date(T0).toISOString() };
    expect(withMessageKinds(SESSION, [assistant])).toEqual([assistant]);
    expect(withMessageKinds(SESSION, [assistant, user('m1', 'Hi')])[0]).toBe(assistant);
  });
});

describe('Claude records', () => {
  const paste = '<pasted_content id="1">\nPlease rebase\n</pasted_content id="1">';

  it.each<[string, Record<string, unknown>, string]>([
    ['a timer', { scheduledTaskId: 't1', message: { content: 'Check the queue' } }, 'system'],
    ['a meta record', { isMeta: true, message: { content: 'Continue' } }, 'system'],
    ['a record of another origin', { origin: { kind: 'channel' }, message: { content: 'ping' } }, 'system'],
    ['a system prompt source', { promptSource: 'system', message: { content: 'ping' } }, 'system'],
    ['a human origin', { origin: { kind: 'human' }, message: { content: 'ping' } }, 'typed'],
    ['one pasted block', { message: { content: paste } }, 'agent'],
    ['one pasted block in a content list', { message: { content: [{ type: 'text', text: paste }] } }, 'agent'],
    ['a paste with typed text after it', { message: { content: `${paste}\nWhat does this mean?` } }, 'typed'],
    ['two pasted blocks with text between', { message: { content: `${paste} and ${paste}` } }, 'typed'],
    ['a queued paste', { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: paste } }, 'agent'],
    ['a queued system prompt', { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'ping', origin: { kind: 'task' } } }, 'system'],
  ])('%s', async (_name, record, kind) => {
    const [row] = withMessageKinds(SESSION, await parsed(record));
    expect(row).toMatchObject({ kind });
    expect(row).not.toHaveProperty('senderName');
  });

  it('a typed record overrides the pasted-block guess', async () => {
    recordMessageOrigin({ session: SESSION, text: 'Please rebase', origin: 'typed', sender: null, now: T0 });
    expect(withMessageKinds(SESSION, await parsed({ message: { content: paste } }))[0]).toMatchObject({ kind: 'typed', text: 'Please rebase' });
  });
});

describe('with a record', () => {
  it('names the conversation that sent it, on a list and on a live event', async () => {
    createConversation({ name: 'lead', tmuxSession: 'conv-lead', cwd: home, harness: 'claude-code', title: 'Lead the epic' });
    recordMessageOrigin({ session: SESSION, text: 'Please rebase', origin: 'agent', sender: 'conv-lead', now: T0 });
    expect(kindOf(user('m1', 'Please rebase'))).toEqual({ kind: 'agent', senderName: 'Lead the epic' });

    const discovering: ConversationEvent = { kind: 'discovering' } as ConversationEvent;
    const live: ConversationEvent = { kind: 'messages', messages: [user('m1', 'Please rebase')], workLog: [], streaming: false };
    const events = await Effect.runPromise(Stream.runCollect(streamWithMessageKinds(SESSION, Stream.fromIterable([discovering, live]))));
    expect([...events]).toEqual([
      discovering,
      { ...live, messages: [{ ...user('m1', 'Please rebase'), kind: 'agent', senderName: 'Lead the epic' }] },
    ]);
  });

  it('keeps a system record without a name', () => {
    recordMessageOrigin({ session: SESSION, text: 'CI is green', origin: 'system', sender: 'agent-pan-1', now: T0 });
    expect(kindOf(user('m1', 'CI is green'))).toEqual({ kind: 'system', senderName: undefined });
  });
});

describe('withOutlineSenders', () => {
  const row = (i: number, kind: OutlineRow['kind'], preview: string): OutlineRow =>
    ({ position: i, messageId: `u${i}`, at: new Date(T0 + i * 1000).toISOString(), kind, preview });

  it('adds the stored sender and keeps what the index found for the rest', () => {
    recordMessageOrigin({ session: SESSION, text: 'Please rebase', origin: 'agent', sender: 'agent-pan-1', now: T0 });
    recordMessageOrigin({ session: SESSION, text: 'CI is green', origin: 'system', sender: null, now: T0 });
    recordMessageOrigin({ session: SESSION, text: 'a long paste', origin: 'typed', sender: null, now: T0 });
    const rows = withOutlineSenders(SESSION, [
      row(1, 'typed', 'Please rebase'), row(2, 'typed', 'CI is green'), row(3, 'agent', 'a long paste'),
      row(4, 'agent', 'an old paste'), row(5, 'typed', 'Fix it'), row(6, 'injected', 'a reminder'), row(7, 'compaction', ''),
    ]);
    expect(rows.map(({ kind, senderName }) => [kind, senderName])).toEqual([
      ['agent', 'agent-pan-1'], ['injected', undefined], ['typed', undefined],
      ['agent', undefined], ['typed', undefined], ['injected', undefined], ['compaction', undefined],
    ]);
  });

  it('marks the first message of a handoff unless its sender is known', () => {
    const rows = [row(1, 'typed', 'Read the brief')];
    expect(withOutlineSenders(SESSION, rows, { handoffMessageId: 'u1' })[0]?.kind).toBe('handoff');
    recordMessageOrigin({ session: SESSION, text: 'Read the brief', origin: 'typed', sender: null, now: T0 });
    expect(withOutlineSenders(SESSION, rows, { handoffMessageId: 'u1' })[0]?.kind).toBe('typed');
  });
});

describe('safety', () => {
  it('returns new rows and never changes the shared parse', () => {
    const shared = Object.freeze([Object.freeze(user('m1', 'Fix it')), Object.freeze(user('m2', '[Deacon] hi'))]);
    const before = structuredClone(shared);
    const rows = withMessageKinds(SESSION, shared);
    expect(rows.map((row) => row.kind)).toEqual(['typed', 'system']);
    expect(rows[0]).not.toBe(shared[0]);
    expect(shared).toEqual(before);
  });

  it('falls back to the text rules when the database throws', () => {
    vi.spyOn(infra, 'getOverdeckDatabase').mockImplementation(() => { throw new Error('database is locked'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(withMessageKinds(SESSION, [user('m1', 'Fix it')])[0]?.kind).toBe('typed');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('database is locked'));
  });
});
