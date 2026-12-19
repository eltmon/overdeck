/** PAN-6825 W1: the enriched conversation list returns startedBy on every row. */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// OVERDECK_HOME is captured when the path helpers load, so set it before the
// first dynamic import of the infra and conversation modules.
const TEST_HOME = join(tmpdir(), `pan-6825-list-started-by-${Date.now()}-${Math.random().toString(36).slice(2)}`);
process.env.OVERDECK_HOME = TEST_HOME;

vi.mock('../../../dashboard/server/event-store.js', () => ({ getEventStore: vi.fn(() => ({ emitOnly: vi.fn() })) }));
vi.mock('../../../dashboard/server/services/dashboard-poll-snapshots.js', () => ({ getConversationLedgerCostsSnapshot: vi.fn(async () => []) }));
vi.mock('../conversation-liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../conversation-liveness.js')>()),
  listLiveConversationSessions: vi.fn(async () => new Set<string>()),
  conversationHarnessAlive: vi.fn(async () => false),
}));

const { getOverdeckDatabase, closeOverdeckDatabase } = await import('../infra.js');
const { createConversation } = await import('../conversations.js');
const { getEnrichedConversationList, invalidateConversationListEnrichmentCache } = await import('../conversation-list.js');

mkdirSync(TEST_HOME, { recursive: true });

afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  delete process.env.OVERDECK_HOME;
});

describe('conversation list startedBy (PAN-6825)', () => {
  it('returns operator, agent and pipeline for rows started that way', async () => {
    createConversation({ name: 'conv-operator', tmuxSession: 'conv-operator', cwd: TEST_HOME, workspaceId: null, startOrigin: { startedBy: 'operator' } });
    createConversation({ name: 'conv-agent', tmuxSession: 'conv-agent', cwd: TEST_HOME, workspaceId: null, startOrigin: { startedBy: 'agent', callerName: 'conv-operator' } });
    // listConversations excludes names starting agent-/planning-/specialist-, so the pipeline fixture needs a plain name.
    createConversation({ name: 'conv-pipe', tmuxSession: 'conv-pipe', cwd: TEST_HOME, workspaceId: null, startOrigin: { startedBy: 'pipeline' } });
    invalidateConversationListEnrichmentCache();

    const rows = (await getEnrichedConversationList(500, 0)) as Array<Record<string, unknown>>;
    expect(rows.find((r) => r.name === 'conv-operator')).toMatchObject({ startedBy: 'operator' });
    expect(rows.find((r) => r.name === 'conv-agent')).toMatchObject({ startedBy: 'agent' });
    expect(rows.find((r) => r.name === 'conv-pipe')).toMatchObject({ startedBy: 'pipeline' });
  });

  it('returns unknown for a NULL started_by', async () => {
    createConversation({ name: 'conv-null', tmuxSession: 'conv-null', cwd: TEST_HOME, workspaceId: null });
    getOverdeckDatabase().prepare('UPDATE conversations SET started_by = NULL WHERE name = ?').run('conv-null');
    invalidateConversationListEnrichmentCache();

    const rows = (await getEnrichedConversationList(500, 0)) as Array<Record<string, unknown>>;
    expect(rows.find((r) => r.name === 'conv-null')).toMatchObject({ startedBy: 'unknown' });
  });

  it('returns unknown for an unrecognized started_by value', async () => {
    createConversation({ name: 'conv-bogus', tmuxSession: 'conv-bogus', cwd: TEST_HOME, workspaceId: null });
    getOverdeckDatabase().prepare("UPDATE conversations SET started_by = 'bogus' WHERE name = ?").run('conv-bogus');
    invalidateConversationListEnrichmentCache();

    const rows = (await getEnrichedConversationList(500, 0)) as Array<Record<string, unknown>>;
    expect(rows.find((r) => r.name === 'conv-bogus')).toMatchObject({ startedBy: 'unknown' });
  });
});
