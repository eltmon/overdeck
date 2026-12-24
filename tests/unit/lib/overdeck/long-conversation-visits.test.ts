/**
 * PAN-7161 guard: how often one action on a long conversation reads its messages and work entries.
 *
 * It runs the real actions on generated conversations of 2 000 and 20 000 messages and counts reads of the
 * rows, not time, so it gives the same answer on every machine. It sees reads of a row's fields; copying an
 * array of rows is not counted.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { WorkLogEntry } from '@overdeck/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const isolated = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-7161-visits-home-'));
  const env: Record<string, string | undefined> = {
    OVERDECK_HOME: home,
    PATH: (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':'),
    OVERDECK_AGENT_ID: undefined,
    OVERDECK_CONVERSATION: undefined,
    OVERDECK_PAN_GIT_OP: '1',
    GIT_AUTHOR_NAME: 'visits', GIT_AUTHOR_EMAIL: 'visits@example.test',
    GIT_COMMITTER_NAME: 'visits', GIT_COMMITTER_EMAIL: 'visits@example.test',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
  };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const apply = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(env);
  return { home, restore: () => apply(saved) };
});

import {
  readClaudeTranscript,
  type ClaudeTranscriptRead,
} from '../../../../src/dashboard/server/services/conversation/claude-transcript-reader.js';
import { selectInitialWindow } from '../../../../src/dashboard/server/services/conversation/window.js';
import { captureTurnSnapshot, resetTurnSnapshotState } from '../../../../src/lib/conversations/turn-snapshots.js';
import { __resetRepoStateForTests } from '../../../../src/lib/overdeck/conversation-change-repo-state.js';
import {
  getConversationChanges,
  resetConversationChangesCachesForTests,
  type ConversationChangesDependencies,
} from '../../../../src/lib/overdeck/conversation-changes.js';
import type { ConversationDiffParseResult } from '../../../../src/lib/overdeck/conversation-diffs.js';
import { resetTurnEvidenceCacheForTests } from '../../../../src/lib/overdeck/conversation-turn-evidence.js';
import { turnIdAt } from '../../../../src/lib/overdeck/conversation-turn-index.js';
import { createConversation, listConversations } from '../../../../src/lib/overdeck/conversations.js';
import { closeOverdeckDatabase } from '../../../../src/lib/overdeck/infra.js';
import { withMessageKinds, withOutlineSenders } from '../../../../src/lib/overdeck/message-kinds.js';
import { transcriptOutlineJob } from '../../../../src/dashboard/server/services/conversation/transcript-index.js';

const SHORT = 2_000;
const LONG = 20_000;
const MESSAGES_PER_TURN = 5;
const TURN_MS = 60_000;
const START_MS = Date.parse('2026-11-14T00:00:00Z');
/** Turns with a begin and an end snapshot, so their work is credited from git. */
const SNAPSHOT_TURNS = 5;
const FILES = ['a.txt', 'b.txt', 'c.txt'];

let visits = 0;
/** Reads of the rows of the other conversation in the repository, which does not change. */
let otherVisits = 0;
let countingOther = false;
let root: string;

function counted<T extends object>(row: T): T {
  const other = countingOther;
  return new Proxy(row, {
    get(target, key, receiver) {
      if (other) otherVisits += 1;
      else visits += 1;
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
}

async function visitsOf(action: () => unknown): Promise<number> {
  visits = 0;
  otherVisits = 0;
  await action();
  return visits;
}

const iso = (ms: number) => new Date(ms).toISOString();

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function turnRows(turn: number): { messages: ConversationDiffParseResult['messages']; workLog: WorkLogEntry[] } {
  const at = START_MS + turn * TURN_MS;
  return {
    messages: Array.from({ length: MESSAGES_PER_TURN }, (_, i) => counted({
      id: `m${turn}-${i}`, role: i === 0 ? 'user' as const : 'assistant' as const,
      createdAt: iso(at + i * 5_000), completedAt: iso(at + i * 5_000 + 1_000),
    })),
    workLog: [1, 2, 3].map((i) => counted<WorkLogEntry>({
      id: `w${turn}-${i}`, createdAt: iso(at + i * 5_000 + 500), tone: 'tool',
      ...(i === 1 && turn % 10 === 0
        ? { label: 'Edit', toolTitle: 'Edit', toolInput: { file_path: join(root, 'repo', FILES[turn % 3]!), old_string: 'x', new_string: `y${turn}` } }
        : { label: 'Bash', toolTitle: 'Bash', toolInput: { command: 'ls' }, result: 'ok' }),
    })),
  };
}

function conversation(messages: number): ConversationDiffParseResult {
  const turns = Array.from({ length: messages / MESSAGES_PER_TURN }, (_, turn) => turnRows(turn));
  return {
    messages: turns.flatMap((turn) => turn.messages),
    workLog: turns.flatMap((turn) => turn.workLog),
    fileEditsByAssistantId: new Map(),
  };
}

function withOneMoreTurn(parsed: ConversationDiffParseResult): ConversationDiffParseResult {
  const next = turnRows(parsed.messages.length / MESSAGES_PER_TURN);
  return { ...parsed, messages: [...parsed.messages, ...next.messages], workLog: [...parsed.workLog, ...next.workLog] };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-7161-visits-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  for (const file of FILES) writeFileSync(join(repo, file), 'base\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'base']);
});

afterAll(() => {
  closeOverdeckDatabase();
  isolated.restore();
  rmSync(root, { recursive: true, force: true });
  rmSync(isolated.home, { recursive: true, force: true });
});

beforeEach(() => {
  resetConversationChangesCachesForTests();
  resetTurnEvidenceCacheForTests();
  resetTurnSnapshotState();
  __resetRepoStateForTests();
});

/** Reads by a changes refresh after one more turn, by the same request again, and the rows there were. */
async function changesVisits(messages: number): Promise<{ appended: number; appendedOther: number; unchanged: number; turnLookup: number; rows: number }> {
  const repo = join(root, 'repo');
  const name = `visits-${messages}`;
  // Both lengths start from the same working tree.
  git(repo, ['checkout', '-q', '--', '.']);
  const files = new Map<string, ConversationDiffParseResult>();
  for (const conv of [name, `${name}-other`]) {
    countingOther = conv !== name;
    createConversation({ name: conv, tmuxSession: `conv-${conv}`, cwd: repo });
    const file = join(root, `${conv}.jsonl`);
    writeFileSync(file, '1\n');
    files.set(file, conversation(messages));
  }
  countingOther = false;
  for (let turn = 0; turn < SNAPSHOT_TURNS; turn++) {
    const at = START_MS + turn * TURN_MS;
    await captureTurnSnapshot({ cwd: repo, tmuxSession: `conv-${name}` }, 'begin', {}, { now: () => at });
    for (const file of FILES) appendFileSync(join(repo, file), `${name} turn ${turn}\n`);
    await captureTurnSnapshot({ cwd: repo, tmuxSession: `conv-${name}` }, 'end', {}, { now: () => at + 30_000 });
  }
  // A line of nobody's turn, so the refresh asks the other conversation whether it wrote it.
  for (const file of FILES) appendFileSync(join(repo, file), 'by hand\n');
  const deps: ConversationChangesDependencies = {
    resolveSessionFile: async (conv) => join(root, `${conv.name}.jsonl`),
    getCachedMessages: async (file) => files.get(file)!,
    peekCachedMessages: (file) => files.get(file) ?? null,
    listConversations: () => listConversations().filter((conv) => conv.name.startsWith(name)),
    now: () => START_MS,
  };
  const refresh = async () => {
    const { body } = await getConversationChanges(name, { scope: 'conversation' }, deps);
    // The refresh did real work: every edited file is listed.
    expect('uncommitted' in body && body.uncommitted.map((file) => file.path)).toEqual(FILES);
  };
  await refresh();
  const file = join(root, `${name}.jsonl`);
  const grown = withOneMoreTurn(files.get(file)!);
  files.set(file, grown);
  appendFileSync(file, '2\n');
  const appended = await visitsOf(refresh);
  const appendedOther = otherVisits;
  const unchanged = await visitsOf(refresh) + otherVisits;
  const turnLookup = await visitsOf(() => turnIdAt(grown.messages, iso(START_MS + 90_000)));
  return { appended, appendedOther, unchanged, turnLookup, rows: grown.messages.length + grown.workLog.length };
}

const record = (i: number) => `${JSON.stringify({
  type: i % 2 === 0 ? 'user' : 'assistant', uuid: `r${i}`, timestamp: iso(START_MS + i * 1_000),
  message: i % 2 === 0
    ? { role: 'user', content: `question ${i}` }
    : { id: `msg${i}`, role: 'assistant', content: [{ type: 'text', text: `answer ${i}` }], stop_reason: 'end_turn' },
})}\n`;

/** Reads of the rows already held when one record is appended to a Claude transcript, and when none is. */
async function readerVisits(messages: number): Promise<{ appended: number; unchanged: number; firstWindow: number; rows: number }> {
  const file = join(root, `reader-${messages}.jsonl`);
  writeFileSync(file, Array.from({ length: messages }, (_, i) => record(i)).join(''));
  const read = await readClaudeTranscript(file);
  const rows = read.result.messages.length + read.result.workLog.length;
  expect(rows).toBe(messages);
  const held: ClaudeTranscriptRead = {
    ...read,
    result: { ...read.result, messages: read.result.messages.map(counted), workLog: read.result.workLog.map(counted) },
  };
  const unchanged = await visitsOf(() => readClaudeTranscript(file, held));
  appendFileSync(file, record(messages));
  let next = held;
  const appended = await visitsOf(async () => { next = await readClaudeTranscript(file, held); });
  expect(next.result.messages).toHaveLength(messages + 1);
  const firstWindow = await visitsOf(() => selectInitialWindow(next.result));
  return { appended, unchanged, firstWindow, rows };
}

/** Reads by the outline and by the sender lookup after one more message (PAN-7204). */
async function senderVisits(messages: number): Promise<{ outline: number; rows: number; live: number }> {
  const file = join(root, `outline-${messages}.jsonl`);
  writeFileSync(file, Array.from({ length: messages }, (_, i) => record(i)).join(''));
  const first = await transcriptOutlineJob({ path: file });
  expect(first.rows).toHaveLength(messages / 2);
  appendFileSync(file, record(messages));
  const next = await transcriptOutlineJob({ path: file, after: first.rows[first.rows.length - 1]!.position });
  const outline = await visitsOf(() => withOutlineSenders('conv-outline', next.rows.map(counted)));
  const live = await visitsOf(() => withMessageKinds('conv-outline', [
    counted({ id: `new${messages}`, role: 'user' as const, text: 'one more', createdAt: iso(START_MS), sequence: 1 }),
  ]));
  return { outline, rows: next.rows.length, live };
}

/**
 * What one action may read today, in field reads for each row of the conversation. These actions still go
 * through every row after an append. Lower a number when its action improves; raising one makes long
 * conversations slower.
 */
const CHANGES_AFTER_APPEND = 9.6;
const FIRST_WINDOW = 6.3;

describe('one action on a long conversation (PAN-7161)', () => {
  it('refreshes the changes within the limit, and reads an unchanged conversation no more when it is longer', async () => {
    const short = await changesVisits(SHORT);
    const long = await changesVisits(LONG);

    // Grows with the length, within the limit.
    expect(short.appended / short.rows).toBeLessThanOrEqual(CHANGES_AFTER_APPEND);
    expect(long.appended / long.rows).toBeLessThanOrEqual(CHANGES_AFTER_APPEND);
    // Does not grow: the other conversation is asked about the lines and its turns, but not read again.
    expect(long.appendedOther).toBeGreaterThan(0);
    expect(long.appendedOther).toBe(short.appendedOther);
    // Reads no row at all.
    expect([long.unchanged, long.turnLookup]).toEqual([0, 0]);
  }, 60_000);

  it('takes in an appended record without reading a row that it already holds', async () => {
    for (const messages of [SHORT, LONG]) {
      const read = await readerVisits(messages);
      expect([read.unchanged, read.appended]).toEqual([0, 0]);
      expect(read.firstWindow / read.rows).toBeLessThanOrEqual(FIRST_WINDOW);
    }
  }, 60_000);

  it('reads the outline and the sender of one new message only, at any length (PAN-7204)', async () => {
    const short = await senderVisits(SHORT);
    const long = await senderVisits(LONG);
    expect(short.rows).toBe(1);
    expect(short.outline).toBeGreaterThan(0);
    expect(long).toEqual(short);
  }, 60_000);
});
