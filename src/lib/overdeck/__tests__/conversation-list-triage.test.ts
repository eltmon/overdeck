/** PAN-7712: what a merge says on the row. PAN-4639 WI-3: the list enrichment carries settledAt/settleReason/snoozedUntil. PAN-7562: and workedIssues. */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// OVERDECK_HOME is captured when the path helpers load, so set it before the
// first dynamic import of the infra and conversation modules.
const TEST_HOME = join(tmpdir(), `pan-4639-list-triage-${Date.now()}-${Math.random().toString(36).slice(2)}`);
process.env.OVERDECK_HOME = TEST_HOME;

vi.mock('../../../dashboard/server/event-store.js', () => ({ getEventStore: vi.fn(() => ({ emitOnly: vi.fn() })) }));
vi.mock('../../../dashboard/server/services/dashboard-poll-snapshots.js', () => ({ getConversationLedgerCostsSnapshot: vi.fn(async () => []) }));
vi.mock('../conversation-liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../conversation-liveness.js')>()),
  listLiveConversationSessions: vi.fn(async () => new Set<string>()),
  conversationHarnessAlive: vi.fn(async () => false),
}));
const workedIssues = vi.hoisted(() => vi.fn(async () => new Map<string, unknown>()));
vi.mock('../worked-issues.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worked-issues.js')>()),
  readWorkedIssues: workedIssues,
}));

const { closeOverdeckDatabase } = await import('../infra.js');
const { createConversation } = await import('../conversations.js');
const { linkConversationPullRequest, setPullRequestLinkSnapshot } = await import('../conversation-pull-requests.js');
const { setIssueNeedSource } = await import('../conversation-issue-need.js');
const { settleConversation, snoozeConversation } = await import('../conversation-triage-store.js');
const { getEnrichedConversationList, invalidateConversationListEnrichmentCache } = await import('../conversation-list.js');

mkdirSync(TEST_HOME, { recursive: true });

afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  delete process.env.OVERDECK_HOME;
});

describe('conversation list triage enrichment (PAN-4639 WI-3)', () => {
  it('a settled row comes back with ISO settledAt and its reason', async () => {
    createConversation({ name: 'conv-settled', tmuxSession: 'conv-settled', cwd: TEST_HOME, workspaceId: null });
    settleConversation('conv-settled', 'manual', 5_000);
    invalidateConversationListEnrichmentCache();

    const rows = (await getEnrichedConversationList(500, 0)) as Array<Record<string, unknown>>;
    const row = rows.find((r) => r.name === 'conv-settled');
    expect(row).toMatchObject({ settledAt: new Date(5_000).toISOString(), settleReason: 'manual', snoozedUntil: null });
  });

  it('a snoozed row comes back with ISO snoozedUntil and null settle fields', async () => {
    createConversation({ name: 'conv-snoozed', tmuxSession: 'conv-snoozed', cwd: TEST_HOME, workspaceId: null });
    const until = Date.now() + 3_600_000;
    snoozeConversation('conv-snoozed', until);
    invalidateConversationListEnrichmentCache();

    const rows = (await getEnrichedConversationList(500, 0)) as Array<Record<string, unknown>>;
    const row = rows.find((r) => r.name === 'conv-snoozed');
    expect(row).toMatchObject({ settledAt: null, settleReason: null, snoozedUntil: new Date(until).toISOString() });
  });

  it('an untouched row comes back with all three fields null', async () => {
    createConversation({ name: 'conv-untouched', tmuxSession: 'conv-untouched', cwd: TEST_HOME, workspaceId: null });
    invalidateConversationListEnrichmentCache();

    const rows = (await getEnrichedConversationList(500, 0)) as Array<Record<string, unknown>>;
    const row = rows.find((r) => r.name === 'conv-untouched');
    expect(row).toMatchObject({ settledAt: null, settleReason: null, snoozedUntil: null });
  });
});

describe('conversation list worked issues (PAN-7562)', () => {
  it('puts the worked issues on the row that has any, and still returns every row when the read fails', async () => {
    createConversation({ name: 'conv-builder', tmuxSession: 'conv-builder', cwd: TEST_HOME, workspaceId: null });
    createConversation({ name: 'conv-other', tmuxSession: 'conv-other', cwd: TEST_HOME, workspaceId: null });
    const worked = [{ issueId: 'PAN-1', at: new Date(5_000).toISOString(), by: 'commits' }];
    const read = async () => {
      invalidateConversationListEnrichmentCache();
      const rows = (await getEnrichedConversationList(500, 0)) as Array<Record<string, unknown>>;
      return ['conv-builder', 'conv-other'].map((name) => rows.find((row) => row.name === name)!);
    };

    workedIssues.mockResolvedValueOnce(new Map([['conv-builder', worked]]));
    const [builder, other] = await read();
    expect(builder!.workedIssues).toEqual(worked);
    expect(other).not.toHaveProperty('workedIssues');

    workedIssues.mockRejectedValueOnce(new Error('no projects.yaml'));
    for (const row of await read()) expect(row).not.toHaveProperty('workedIssues');
  });
});

describe('conversation list after a merge (PAN-7712)', () => {
  const MERGED_AT = '2026-12-27T18:46:42.000Z';
  const rows = async () => {
    invalidateConversationListEnrichmentCache();
    const all = (await getEnrichedConversationList(500, 0)) as Array<Record<string, unknown>>;
    return (name: string) => all.find((row) => row.name === name)!;
  };
  const merged = (name: string, number: number, mergedAt = MERGED_AT) => {
    const key = { host: 'github.com', repository: 'eltmon/overdeck', number };
    linkConversationPullRequest(name, { ...key, url: `https://github.com/eltmon/overdeck/pull/${number}` }, 'created', Date.parse(MERGED_AT) - 60_000);
    setPullRequestLinkSnapshot(key, {
      state: 'merged', isDraft: false, title: 't', headBranch: `feature/pan-${number}`, baseBranch: 'main', reviewState: 'none', checks: 'green',
      mergeable: null, additions: null, deletions: null, changedFiles: null, author: null, updatedAt: null, mergedAt, closedAt: null, syncedAt: mergedAt,
    });
  };
  const create = (name: string, parentName?: string) =>
    createConversation({ name, tmuxSession: `conv-${name}`, cwd: TEST_HOME, workspaceId: null, ...(parentName ? { parentName } : {}) });

  it('puts the need of a merged issue on the open root of the thread, also when a successor made the pull request', async () => {
    const need = { issueId: 'PAN-7801', text: 'PAN-7801 does not close by itself: x.', details: 'why' };
    setIssueNeedSource((issueId) => (issueId === 'PAN-7801' ? need : null));
    create('needy');
    create('needy-successor', 'needy');
    merged('needy-successor', 7801);
    let row = await rows();
    expect(row('needy').issueNeed).toEqual(need);
    expect(row('needy-successor')).not.toHaveProperty('issueNeed');

    settleConversation('needy', 'manual', Date.now());
    row = await rows();
    expect(row('needy')).not.toHaveProperty('issueNeed');
    setIssueNeedSource(null);
  });

  it('names the newest pull request that finished before the settle, also one of a successor, and only after a merge settle', async () => {
    create('done');
    create('done-successor', 'done');
    merged('done', 7811, '2026-12-27T18:40:00.000Z');
    merged('done-successor', 7812);
    merged('done', 7813, '2026-12-27T19:30:00.000Z');
    settleConversation('done', 'merge', Date.parse(MERGED_AT) + 60_000);
    create('by-hand');
    merged('by-hand', 7814);
    settleConversation('by-hand', 'manual', Date.parse(MERGED_AT) + 60_000);

    const row = await rows();
    expect(row('done').settledPullRequest).toEqual({ number: 7812, url: 'https://github.com/eltmon/overdeck/pull/7812', state: 'merged' });
    expect(row('done-successor')).not.toHaveProperty('settledPullRequest');
    expect(row('by-hand')).not.toHaveProperty('settledPullRequest');
  });
});
