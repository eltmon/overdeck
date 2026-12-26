/** PAN-7135 WI-2: the read time, the baseline, the one unread rule, and at most one write per finished turn. */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The path helpers read OVERDECK_HOME and HOME when they load.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-7135-read-state-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

const live = vi.hoisted(() => ({ names: new Set<string>() }));
vi.mock('../conversation-liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../conversation-liveness.js')>()),
  conversationSessionAlive: async (name: string) => live.names.has(name),
}));

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../infra.js');
const { archiveConversation, createConversation, getConversationByName } = await import('../conversations.js');
const { setApprovalWaitSource } = await import('../conversation-approval-waits.js');
const { resolveSessionFile } = await import('../conversation-reads.js');
const { _resetTurnEndCacheForTests } = await import('../../agents/transcript-turn-end.js');
const { READ_BASELINE_SETTING } = await import('../conversation-read-state-schema.js');
const { canBeUnread, conversationNewsAt, listReadMarks, unreadFields } = await import('../conversation-read-state.js');
const { applyReadAction } = await import('../conversation-read-actions.js');

const HOUR = 3_600_000;
/** Whole seconds, so ISO text and the baseline's own precision keep the exact value. */
const NOW = Math.floor(Date.now() / 1000) * 1000;
const BASELINE = NOW - 10 * HOUR;
const SESSION = '7a1f0d52-0c1e-4c57-9f6e-1f2b7a5d9c01';

const baseline = () => getOverdeckDatabase().prepare('SELECT value FROM app_settings WHERE key = ?').get<{ value: string }>(READ_BASELINE_SETTING)?.value;
const row = (name: string) => getOverdeckDatabase()
  .prepare('SELECT read_at, marked_unread FROM conversations WHERE name = ?')
  .get<{ read_at: number | null; marked_unread: number }>(name);
const writes = () => getOverdeckDatabase().prepare('SELECT COUNT(*) AS n FROM read_writes').get<{ n: number }>()?.n;

const line = (record: unknown) => `${JSON.stringify(record)}\n`;
const turn = (atMs: number, stopReason = 'end_turn') => line({
  type: 'assistant', timestamp: new Date(atMs).toISOString(),
  message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], stop_reason: stopReason },
});

/** A conversation created before the baseline, with a transcript. */
async function seed(name: string, transcript: string): Promise<string> {
  createConversation({ name, tmuxSession: name, cwd: TEST_HOME, workspaceId: null, harness: 'claude-code', claudeSessionId: SESSION });
  getOverdeckDatabase().prepare('UPDATE conversations SET created_at = ? WHERE name = ?').run(BASELINE - HOUR, name);
  const file = await resolveSessionFile(getConversationByName(name)!);
  mkdirSync(dirname(file!), { recursive: true });
  writeFileSync(file!, transcript);
  return file!;
}

async function state(name: string) {
  const conv = getConversationByName(name)!;
  const mark = listReadMarks([name]).get(name)!;
  return unreadFields(conv, mark, await conversationNewsAt(conv, mark, resolveSessionFile));
}

beforeEach(() => {
  // Every test writes the same path, and a new file can reuse the old one's inode.
  _resetTurnEndCacheForTests();
  const db = getOverdeckDatabase();
  db.prepare('UPDATE app_settings SET value = ? WHERE key = ?').run(String(BASELINE), READ_BASELINE_SETTING);
  db.exec('CREATE TABLE read_writes (name TEXT)');
  db.exec(`CREATE TRIGGER count_read_writes AFTER UPDATE OF read_at, marked_unread ON conversations
    BEGIN INSERT INTO read_writes VALUES (NEW.name); END`);
});

afterEach(() => {
  setApprovalWaitSource(null);
  live.names.clear();
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  mkdirSync(TEST_HOME, { recursive: true });
});

describe('the baseline', () => {
  it('makes every conversation of an older database read, and a second open keeps it', async () => {
    await seed('old', turn(NOW - HOUR));
    const db = getOverdeckDatabase();
    db.exec('DROP TRIGGER count_read_writes');
    db.exec('ALTER TABLE conversations DROP COLUMN read_at');
    db.exec('ALTER TABLE conversations DROP COLUMN marked_unread');
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(READ_BASELINE_SETTING);
    closeOverdeckDatabase();

    expect(await state('old')).toEqual({ unread: false, markedUnread: false });
    expect(row('old')).toEqual({ read_at: null, marked_unread: 0 });
    expect(Number(baseline())).toBeGreaterThanOrEqual(NOW);

    getOverdeckDatabase().prepare('UPDATE app_settings SET value = ? WHERE key = ?').run('12345000', READ_BASELINE_SETTING);
    closeOverdeckDatabase();
    expect(baseline()).toBe('12345000');
  });

  it('is written when a new database is created', () => {
    closeOverdeckDatabase();
    rmSync(TEST_HOME, { recursive: true, force: true });
    expect(Number(baseline())).toBeGreaterThanOrEqual(NOW);
  });

  it('shows no marks when the setting is missing', async () => {
    await seed('a', turn(NOW - HOUR));
    getOverdeckDatabase().prepare('DELETE FROM app_settings WHERE key = ?').run(READ_BASELINE_SETTING);
    expect(await state('a')).toEqual({ unread: false, markedUnread: false });
  });

  it('gives way to a later created_at: a fork does not start unread', async () => {
    await seed('fork', turn(NOW - 2 * HOUR));
    getOverdeckDatabase().prepare('UPDATE conversations SET created_at = ? WHERE name = ?').run(NOW - HOUR, 'fork');
    expect(await state('fork')).toEqual({ unread: false, markedUnread: false });
  });
});

describe('news', () => {
  it('is a finished turn, not a running one', async () => {
    const file = await seed('a', turn(NOW - HOUR, 'tool_use'));
    expect(await state('a')).toEqual({ unread: false, markedUnread: false });
    appendFileSync(file, turn(NOW - HOUR + 1000));
    expect(await state('a')).toEqual({ unread: true, markedUnread: false });
  });

  it('is a question that waits in a live session, and nothing once the session is gone', async () => {
    await seed('a', line({
      type: 'assistant', timestamp: new Date(NOW - HOUR).toISOString(),
      message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_1', name: 'AskUserQuestion', input: { questions: [{ question: 'Ship it?', header: 'Ship', options: [] }] } }] },
    }));
    expect((await state('a')).unread).toBe(false);
    live.names.add('a');
    expect((await state('a')).unread).toBe(true);
  });

  it('is a tool call that waits for approval', async () => {
    await seed('a', turn(NOW - HOUR, 'tool_use'));
    setApprovalWaitSource(async () => new Map([['a', new Date(NOW - HOUR).toISOString()]]));
    expect((await state('a')).unread).toBe(false);
    live.names.add('a');
    expect((await state('a')).unread).toBe(true);
  });
});

describe('applyReadAction', () => {
  it('read stores the arrival time', async () => {
    await seed('a', turn(NOW - HOUR));
    expect(await applyReadAction('a', 'read', NOW)).toEqual({ unread: false, markedUnread: false });
    expect(row('a')).toEqual({ read_at: NOW, marked_unread: 0 });
    expect(await state('a')).toEqual({ unread: false, markedUnread: false });
  });

  it('writes once for one finished turn, however many viewers report it', async () => {
    const file = await seed('a', turn(NOW - HOUR));
    await Promise.all((['read', 'read', 'seen', 'seen', 'seen'] as const).map((action, index) => applyReadAction('a', action, NOW + index)));
    expect(writes()).toBe(1);

    await applyReadAction('a', 'read', NOW + 10);
    await applyReadAction('a', 'seen', NOW + 11);
    expect(writes()).toBe(1);

    appendFileSync(file, turn(NOW + 20));
    await applyReadAction('a', 'seen', NOW + 21);
    expect(writes()).toBe(2);
  });

  it('writes nothing when there was no news', async () => {
    await seed('a', turn(NOW - HOUR, 'tool_use'));
    for (const action of ['read', 'seen'] as const) await applyReadAction('a', action, NOW);
    expect(writes()).toBe(0);
  });

  it('keeps the operator\'s own mark on seen, also when news was seen, and clears it on read', async () => {
    await seed('a', turn(NOW - HOUR));
    expect(await applyReadAction('a', 'unread', NOW)).toEqual({ unread: true, markedUnread: true });
    expect(await applyReadAction('a', 'seen', NOW)).toEqual({ unread: true, markedUnread: true });
    expect(row('a')).toEqual({ read_at: NOW, marked_unread: 1 });
    expect(await applyReadAction('a', 'read', NOW + 1)).toEqual({ unread: false, markedUnread: false });
    expect(row('a')).toEqual({ read_at: NOW, marked_unread: 0 });
  });

  it('read clears the mark and the news in one write', async () => {
    await seed('a', turn(NOW - HOUR));
    await applyReadAction('a', 'unread', NOW);
    expect(await applyReadAction('a', 'read', NOW)).toEqual({ unread: false, markedUnread: false });
    expect(writes()).toBe(2);
  });

  it('marks once: a second unread writes nothing', async () => {
    await seed('a', '');
    await applyReadAction('a', 'unread', NOW);
    await applyReadAction('a', 'unread', NOW);
    expect(writes()).toBe(1);
  });

  it('leaves a turn that finished after the report arrived unread', async () => {
    await seed('a', turn(NOW + 5000));
    expect(await applyReadAction('a', 'seen', NOW)).toEqual({ unread: true, markedUnread: false });
    expect(writes()).toBe(0);
    expect(await state('a')).toEqual({ unread: true, markedUnread: false });
  });

  it('answers null for an unknown name, and writes nothing for a conversation that has no mark', async () => {
    expect(await applyReadAction('nobody', 'read', NOW)).toBeNull();
    await seed('a', turn(NOW - HOUR));
    archiveConversation('a');
    expect(await applyReadAction('a', 'unread', NOW)).toEqual({ unread: false, markedUnread: false });
    expect(writes()).toBe(0);
  });
});

it('canBeUnread is true only for a local conversation that is no lane, critic or archived row', () => {
  const plain = { origin: 'local', archivedAt: null, laneKey: null, criticOfConversationId: null } as const;
  expect(canBeUnread(plain)).toBe(true);
  expect(canBeUnread({ ...plain, origin: 'vault' })).toBe(false);
  expect(canBeUnread({ ...plain, archivedAt: '2026-12-20T00:00:00.000Z' })).toBe(false);
  expect(canBeUnread({ ...plain, laneKey: 'ui' })).toBe(false);
  expect(canBeUnread({ ...plain, criticOfConversationId: 4 })).toBe(false);
});
