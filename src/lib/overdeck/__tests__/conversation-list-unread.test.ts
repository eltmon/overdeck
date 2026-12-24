/** PAN-7135 WI-3: the list and the single read serve the same unread state. */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SharedConversationRow } from '@overdeck/contracts';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The path helpers read OVERDECK_HOME and HOME when they load.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-7135-list-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

const live = vi.hoisted(() => ({ names: new Set<string>() }));
vi.mock('../../../dashboard/server/event-store.js', () => ({ getEventStore: vi.fn(() => ({ emitOnly: vi.fn() })) }));
vi.mock('../../../dashboard/server/services/dashboard-poll-snapshots.js', () => ({ getConversationLedgerCostsSnapshot: vi.fn(async () => []) }));
vi.mock('../conversation-permission.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../conversation-permission.js')>()),
  readConversationPermission: vi.fn(async () => ({ pendingPermission: null, paneText: null })),
}));
vi.mock('../conversation-liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../conversation-liveness.js')>()),
  listLiveConversationSessions: vi.fn(async () => live.names),
  conversationHarnessAlive: vi.fn(async () => false),
  conversationSessionAlive: vi.fn(async (name: string) => live.names.has(name)),
}));

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../infra.js');
const { createConversation, getConversationByName, markConversationEnded } = await import('../conversations.js');
const { setApprovalWaitSource } = await import('../conversation-approval-waits.js');
const { getConversationListWithVaultCopies, invalidateConversationListEnrichmentCache } = await import('../conversation-list.js');
const { getConversationRead, resolveSessionFile } = await import('../conversation-reads.js');
const { READ_BASELINE_SETTING } = await import('../conversation-read-state-schema.js');
const { applyReadAction } = await import('../conversation-read-actions.js');
const { mergeConversationRows } = await import('../linked-conversations-merge.js');

const HOUR = 3_600_000;
const NOW = Math.floor(Date.now() / 1000) * 1000;
const iso = (ms: number) => new Date(ms).toISOString();
const line = (record: unknown) => `${JSON.stringify(record)}\n`;
const assistant = (atMs: number, stopReason: string, content: unknown[] = [{ type: 'text', text: 'Done.' }]) => line({
  type: 'assistant', timestamp: iso(atMs), message: { role: 'assistant', content, stop_reason: stopReason },
});
const toolUse = (atMs: number, name: string, input: unknown) =>
  assistant(atMs, 'tool_use', [{ type: 'tool_use', id: `toolu_${name}`, name, input }]);

type Row = Record<string, unknown> & { name: string };
let sessions = 0;

async function seed(name: string, transcript: string, options: Partial<Parameters<typeof createConversation>[0]> = {}): Promise<string> {
  sessions += 1;
  const claudeSessionId = `7a1f0d52-0c1e-4c57-9f6e-${String(sessions).padStart(12, '0')}`;
  createConversation({ name, tmuxSession: name, cwd: TEST_HOME, workspaceId: null, harness: 'claude-code', claudeSessionId, ...options });
  getOverdeckDatabase().prepare('UPDATE conversations SET created_at = ? WHERE name = ?').run(NOW - 20 * HOUR, name);
  const file = (await resolveSessionFile(getConversationByName(name)!))!;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, transcript);
  return file;
}

async function listRow(name: string, fresh = true): Promise<Row> {
  if (fresh) invalidateConversationListEnrichmentCache();
  const rows = (await getConversationListWithVaultCopies(500, 0)) as Row[];
  return rows.find((row) => row.name === name)!;
}

async function singleRow(name: string): Promise<Row> {
  const read = await getConversationRead(name, { resolveSessionFile, tmuxSessionExists: async (session) => live.names.has(session) });
  return read.body as Row;
}

async function expectUnread(name: string, unread: boolean): Promise<void> {
  expect(await listRow(name)).toMatchObject({ unread, markedUnread: false });
  expect(await singleRow(name)).toMatchObject({ unread, markedUnread: false });
}

beforeEach(() => {
  getOverdeckDatabase().prepare('UPDATE app_settings SET value = ? WHERE key = ?').run(String(NOW - 10 * HOUR), READ_BASELINE_SETTING);
});
afterEach(() => {
  setApprovalWaitSource(null);
  live.names.clear();
  getOverdeckDatabase().exec('DELETE FROM conversation_files; DELETE FROM conversations');
});
afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('unread in the list and the single read (PAN-7135)', () => {
  it('is true for a turn that finished after the read time, live or ended', async () => {
    await seed('live', assistant(NOW - HOUR, 'end_turn'));
    live.names.add('live');
    await seed('ended', assistant(NOW - HOUR, 'end_turn'));
    markConversationEnded('ended');
    await expectUnread('live', true);
    await expectUnread('ended', true);
    expect(await listRow('live')).not.toHaveProperty('newsAtMs');
  });

  it('is false while the first unseen turn runs, and true once it finished', async () => {
    const file = await seed('a', assistant(NOW - 12 * HOUR, 'end_turn') + assistant(NOW - HOUR, 'tool_use'));
    live.names.add('a');
    await expectUnread('a', false);
    appendFileSync(file, assistant(NOW - HOUR + 1000, 'end_turn'));
    await expectUnread('a', true);
  });

  it('follows the read time of now, not the one of the snapshot', async () => {
    await seed('a', assistant(NOW - HOUR, 'end_turn'));
    expect(await listRow('a')).toMatchObject({ unread: true });
    await applyReadAction('a', 'read', NOW);
    expect(await listRow('a', false)).toMatchObject({ unread: false, markedUnread: false });
    await applyReadAction('a', 'unread', NOW);
    expect(await listRow('a', false)).toMatchObject({ unread: true, markedUnread: true });
  });

  it.each([
    ['askUserQuestion', 'AskUserQuestion', { questions: [{ question: 'Ship it?', header: 'Ship', options: [] }] }],
    ['exitPlanMode', 'ExitPlanMode', { plan: 'Do it.' }],
  ])('is true for a pending %s, whose pending fields stay as they were', async (kind, tool, input) => {
    await seed('a', toolUse(NOW - HOUR, tool, input));
    live.names.add('a');
    await expectUnread('a', true);
    expect(await listRow('a')).toMatchObject({ pendingInputCount: 1, pendingInputKinds: [kind] });
  });

  it('is true for a call that waits for approval since the read time, and false for an older wait', async () => {
    await seed('a', assistant(NOW - 12 * HOUR, 'tool_use'));
    live.names.add('a');
    setApprovalWaitSource(async () => new Map([['a', iso(NOW - HOUR)]]));
    await expectUnread('a', true);
    expect(await listRow('a')).toMatchObject({ pendingInputCount: 1, pendingInputKinds: ['permissionRequest'] });
    setApprovalWaitSource(async () => new Map([['a', iso(NOW - 11 * HOUR)]]));
    await expectUnread('a', false);
  });

  it('is false for a lane and a critic', async () => {
    await seed('root', '');
    await seed('builder', assistant(NOW - HOUR, 'end_turn'), { parentName: 'root', lane: { run: 'r1', key: 'ui', role: 'builder' } });
    await seed('critic', assistant(NOW - HOUR, 'end_turn'), { parentName: 'root', lane: { run: 'r1', key: 'ui-critic', role: 'critic', criticOfName: 'builder' } });
    await expectUnread('builder', false);
    await expectUnread('critic', false);
  });

  it('is false for a vault copy', async () => {
    await seed('copy', assistant(NOW - HOUR, 'end_turn'));
    getOverdeckDatabase().prepare("UPDATE conversations SET origin = 'vault', name = 'vault-abc' WHERE name = 'copy'").run();
    expect(await listRow('vault-abc')).toMatchObject({ origin: 'vault', unread: false, markedUnread: false });
  });

  it('is false for a linked row, whatever its owner sent', () => {
    const rows = mergeConversationRows({
      local: [], vaultCopies: [], selfEnvironmentId: 'env-self',
      linked: [{
        id: 1, environmentId: 'env-desk', cachedAt: iso(NOW),
        row: { name: 'conv-x', status: 'active', createdAt: iso(NOW - HOUR), lastActivityAt: iso(NOW), nativeSessionId: 's1', sessionAlive: true, isWorking: false, unread: true } as unknown as SharedConversationRow,
      }] as unknown as Parameters<typeof mergeConversationRows>[0]['linked'],
      links: [{ environmentId: 'env-desk', label: 'Desk', revokedAt: null }] as unknown as Parameters<typeof mergeConversationRows>[0]['links'],
      presence: () => ({ state: 'online' as never, lastSeenAt: null }),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ origin: 'linked', unread: false, markedUnread: false });
  });
});
