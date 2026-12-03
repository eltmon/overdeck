/**
 * PAN-5849: the started_by columns, the one-time backfill, and the
 * started-by leaf module (default origin, sender header, starter lookup).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST_HOME = join(tmpdir(), `started-by-${Date.now()}-${Math.random().toString(36).slice(2)}`);
process.env.OVERDECK_HOME = TEST_HOME;

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../infra.js');
const { createConversation } = await import('../conversations.js');
const {
  CONVERSATION_STARTED_BY_BACKFILL_SQL,
  defaultConversationStartOrigin,
  resolveStarterConversationId,
  startOriginForSender,
} = await import('../conversation-started-by.js');

const CWD = join(TEST_HOME, 'projects', 'lexerra');

function conv(name: string, extra: Partial<Parameters<typeof createConversation>[0]> = {}) {
  return createConversation({ name, tmuxSession: `conv-${name}`, cwd: CWD, workspaceId: null, ...extra });
}

function startedBy(name: string): string | null {
  const row = getOverdeckDatabase()
    .prepare('SELECT started_by FROM conversations WHERE name = ?')
    .get<{ started_by: string | null }>(name);
  return row?.started_by ?? null;
}

beforeAll(() => {
  mkdirSync(CWD, { recursive: true });
  conv('root');
});

afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  delete process.env.OVERDECK_HOME;
});

describe('started_by schema (PAN-5849 WI-1)', () => {
  it('adds started_by and started_by_conversation_id to conversations', () => {
    const columns = getOverdeckDatabase()
      .prepare('PRAGMA table_info(conversations)')
      .all<{ name: string }>()
      .map((column) => column.name);
    expect(columns).toEqual(expect.arrayContaining(['started_by', 'started_by_conversation_id']));
  });
});

describe('started_by backfill (PAN-5849 D3)', () => {
  beforeAll(() => {
    conv('agent-pan-1');
    conv('planning-pan-2');
    conv('plain-1');
    conv('lane-1', { parentName: 'root', lane: { run: 'bravo', key: '1', role: 'builder' } });
    conv('child-1', { parentName: 'root' });
    conv('forked-1');
    conv('forked-bad');
    const db = getOverdeckDatabase();
    db.exec('UPDATE conversations SET started_by = NULL');
    db.prepare('UPDATE conversations SET fork_request = ? WHERE name = ?').run('{"parentConversationName":"conv-x"}', 'forked-1');
    db.prepare('UPDATE conversations SET fork_request = ? WHERE name = ?').run('not json', 'forked-bad');
    db.exec(CONVERSATION_STARTED_BY_BACKFILL_SQL);
  });

  it('classifies pipeline names, linked rows, fork requests and the rest', () => {
    expect({
      'agent-pan-1': startedBy('agent-pan-1'),
      'planning-pan-2': startedBy('planning-pan-2'),
      'lane-1': startedBy('lane-1'),
      'child-1': startedBy('child-1'),
      'forked-1': startedBy('forked-1'),
      'forked-bad': startedBy('forked-bad'),
      'plain-1': startedBy('plain-1'),
    }).toEqual({
      'agent-pan-1': 'pipeline',
      'planning-pan-2': 'pipeline',
      'lane-1': 'agent',
      'child-1': 'agent',
      'forked-1': 'agent',
      'forked-bad': 'unknown',
      'plain-1': 'unknown',
    });
  });

  it('never writes operator, and a second run keeps a value already set', () => {
    const db = getOverdeckDatabase();
    const operatorCount = () =>
      db.prepare("SELECT count(*) AS n FROM conversations WHERE started_by = 'operator'").get<{ n: number }>()?.n;
    expect(operatorCount()).toBe(0);
    db.prepare("UPDATE conversations SET started_by = 'agent' WHERE name = ?").run('plain-1');
    db.exec(CONVERSATION_STARTED_BY_BACKFILL_SQL);
    expect(startedBy('plain-1')).toBe('agent');
    expect(startedBy('agent-pan-1')).toBe('pipeline');
    expect(operatorCount()).toBe(0);
  });
});

describe('defaultConversationStartOrigin (PAN-5849 D2)', () => {
  it.each([
    [{ name: 'conv-flywheel', lane: false }, { startedBy: 'operator' }],
    [{ name: 'lane-x', lane: true, parentName: 'root' }, { startedBy: 'agent', callerName: 'root' }],
    [{ name: 'lane-y', lane: true }, { startedBy: 'agent', callerName: null }],
    [{ name: 'agent-pan-9', lane: false }, { startedBy: 'pipeline' }],
    [{ name: 'planning-pan-9', lane: false }, { startedBy: 'pipeline' }],
    [{ name: 'specialist-review', lane: false }, { startedBy: 'pipeline' }],
    [{ name: 'my-chat', lane: false }, { startedBy: 'unknown' }],
  ])('%o → %o', (input, expected) => {
    expect(defaultConversationStartOrigin(input)).toEqual(expected);
  });
});

describe('startOriginForSender (PAN-5849 D1 step 4)', () => {
  it.each([
    [undefined, null],
    ['  ', null],
    ['conv-operator-123', { startedBy: 'operator' }],
    ['conv-flywheel', { startedBy: 'agent', callerName: 'conv-flywheel' }],
    ['agent-pan-9', { startedBy: 'agent', callerName: 'agent-pan-9' }],
    ['bad id!', { startedBy: 'unknown' }],
  ])('%s → %o', (sender, expected) => {
    expect(startOriginForSender(sender)).toEqual(expected);
  });
});

describe('resolveStarterConversationId', () => {
  it('finds a row by name and by tmux session, and returns null for a missing name', () => {
    const db = getOverdeckDatabase();
    const root = db.prepare('SELECT id FROM conversations WHERE name = ?').get<{ id: string }>('root');
    expect(root?.id).toBeTruthy();
    expect(resolveStarterConversationId(db, 'root')).toBe(root?.id);
    expect(resolveStarterConversationId(db, 'conv-root')).toBe(root?.id);
    expect(resolveStarterConversationId(db, 'nope')).toBeNull();
    expect(resolveStarterConversationId(db, null)).toBeNull();
  });
});

describe('createConversation stamps the start origin (PAN-5849 WI-2)', () => {
  function stamp(name: string): { started_by: string | null; started_by_conversation_id: string | null } | undefined {
    return getOverdeckDatabase()
      .prepare('SELECT started_by, started_by_conversation_id FROM conversations WHERE name = ?')
      .get<{ started_by: string | null; started_by_conversation_id: string | null }>(name);
  }
  const rootId = () => getOverdeckDatabase().prepare('SELECT id FROM conversations WHERE name = ?').get<{ id: string }>('root')?.id;

  it('applies the default rule when no origin is given', () => {
    conv('agent-pan-7');
    conv('conv-flywheel');
    conv('lane-7', { parentName: 'root', lane: { run: 'charlie', key: '7', role: 'builder' } });
    conv('plain-7');
    expect(stamp('agent-pan-7')).toEqual({ started_by: 'pipeline', started_by_conversation_id: null });
    expect(stamp('conv-flywheel')).toEqual({ started_by: 'operator', started_by_conversation_id: null });
    expect(stamp('lane-7')).toEqual({ started_by: 'agent', started_by_conversation_id: rootId() });
    expect(stamp('plain-7')).toEqual({ started_by: 'unknown', started_by_conversation_id: null });
  });

  it('stores an explicit origin and resolves its caller to the starter row', () => {
    conv('handoff-7', { startOrigin: { startedBy: 'agent', callerName: 'conv-root' } });
    expect(stamp('handoff-7')).toEqual({ started_by: 'agent', started_by_conversation_id: rootId() });
    expect(() => conv('handoff-8', { startOrigin: { startedBy: 'agent', callerName: 'missing' } })).not.toThrow();
    expect(stamp('handoff-8')).toEqual({ started_by: 'agent', started_by_conversation_id: null });
    conv('agent-x', { startOrigin: { startedBy: 'operator' } });
    expect(stamp('agent-x')).toEqual({ started_by: 'operator', started_by_conversation_id: null });
  });
});
