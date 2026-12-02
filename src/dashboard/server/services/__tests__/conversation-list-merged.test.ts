/**
 * PAN-5805: the linked-machines merge of GET /api/conversations reads its
 * remote-lane context from a stale-while-revalidate cache, so a list request does
 * no lane I/O, and finished remote lanes (archived here or by their owner) are
 * left out of the merge.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { listRemoteLanes, laneFieldsByRun, listLinkedConversations, mergeConversationRows } = vi.hoisted(() => ({
  listRemoteLanes: vi.fn(),
  laneFieldsByRun: vi.fn(),
  listLinkedConversations: vi.fn(),
  mergeConversationRows: vi.fn((input: unknown) => input),
}));
vi.mock('../../../../lib/lanes/remote-lanes.js', () => ({ listRemoteLanes }));
vi.mock('../../../../lib/lanes/lane-list-fields.js', () => ({ laneFieldsByRun }));
vi.mock('../../../../lib/overdeck/linked-conversations.js', () => ({ listLinkedConversations }));
vi.mock('../../../../lib/overdeck/linked-conversations-merge.js', () => ({
  mergeConversationRows,
  remoteLaneKey: (environmentId: string, name: string) => `${environmentId}/${name}`,
}));
vi.mock('../../../../lib/environment-identity.js', () => ({ readEnvironmentIdentity: async () => ({ environmentId: 'self-env' }) }));
vi.mock('../../../../lib/anywhere/link-store.js', () => ({ linksSnapshot: () => [] }));
vi.mock('../../../../lib/overdeck/conversation-changes.js', () => ({ stampChangeTotals: (rows: unknown) => rows }));
vi.mock('../../../../lib/overdeck/conversation-list.js', () => ({ getConversationListWithVaultCopies: async () => [{ name: 'local', origin: 'local' }] }));
vi.mock('../../../../lib/overdeck/conversation-reads.js', () => ({ getCachedMessages: vi.fn(), peekCachedMessages: vi.fn(), resolveSessionFile: vi.fn() }));
vi.mock('../../../../lib/overdeck/conversations.js', () => ({ listConversations: () => [] }));

import { getMergedConversationList, invalidateConversationMergeContext } from '../conversation-list-merged.js';

function lane(name: string, options: { archivedAt?: string | null; ownerArchived?: boolean; run?: string } = {}) {
  return {
    facts: { name, run: options.run ?? 'run-a', key: 'k', role: 'builder', parentName: 'parent', criticOfName: null, projectKey: 'p', environmentId: 'owner-env' },
    mirror: { ownerArchived: options.ownerArchived ?? false },
    archivedAt: options.archivedAt ?? null,
  };
}

type MergeInput = { remoteLanes: ReadonlyMap<string, unknown>; selfEnvironmentId: string | null };
const lastMerge = () => mergeConversationRows.mock.calls.at(-1)![0] as unknown as MergeInput;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  invalidateConversationMergeContext();
  listLinkedConversations.mockReturnValue([{ name: 'linked' }]);
  listRemoteLanes.mockResolvedValue([lane('live-lane')]);
  laneFieldsByRun.mockResolvedValue(new Map([['live-lane', { laneIteration: 2 }]]));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('linked merge context (PAN-5805)', () => {
  it('reads remote lanes once, then answers from the cache inside the refresh window', async () => {
    await getMergedConversationList(500, 0);
    await vi.advanceTimersByTimeAsync(1_000);
    await getMergedConversationList(500, 0);

    expect(listRemoteLanes).toHaveBeenCalledTimes(1);
    expect(lastMerge().selfEnvironmentId).toBe('self-env');
    expect(lastMerge().remoteLanes.get('owner-env/live-lane')).toMatchObject({ run: 'run-a', fields: { laneIteration: 2 } });
  });

  it('answers from the cached context while a slower refresh runs, then serves the refreshed one', async () => {
    await getMergedConversationList(500, 0);
    await vi.advanceTimersByTimeAsync(3_000);
    let release!: () => void;
    listRemoteLanes.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve([lane('new-lane')]); }));
    laneFieldsByRun.mockResolvedValue(new Map());

    let done = false;
    void getMergedConversationList(500, 0).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
    expect([...lastMerge().remoteLanes.keys()]).toEqual(['owner-env/live-lane']);

    release();
    await vi.advanceTimersByTimeAsync(0);
    await getMergedConversationList(500, 0);
    expect([...lastMerge().remoteLanes.keys()]).toEqual(['owner-env/new-lane']);
  });

  it('waits for a fresh context once the cached one is 60 s old', async () => {
    await getMergedConversationList(500, 0);
    await vi.advanceTimersByTimeAsync(60_000);
    listRemoteLanes.mockResolvedValue([lane('later-lane')]);
    await getMergedConversationList(500, 0);
    expect([...lastMerge().remoteLanes.keys()]).toEqual(['owner-env/later-lane']);
  });

  it('leaves out lanes archived here or by their owner, and skips lane fields when none remain', async () => {
    listRemoteLanes.mockResolvedValue([
      lane('owner-archived', { ownerArchived: true }),
      lane('archived-here', { archivedAt: '2026-11-13T00:00:00.000Z' }),
    ]);
    await getMergedConversationList(500, 0);

    expect(lastMerge().remoteLanes.size).toBe(0);
    expect(laneFieldsByRun).not.toHaveBeenCalled();
  });

  it('computes lane fields only for the runs of listed lanes', async () => {
    listRemoteLanes.mockResolvedValue([lane('live-lane', { run: 'live-run' }), lane('done', { run: 'old-run', ownerArchived: true })]);
    await getMergedConversationList(500, 0);
    expect(laneFieldsByRun).toHaveBeenCalledWith(['live-run']);
  });

  it('reads no lane context when no linked conversation is cached', async () => {
    listLinkedConversations.mockReturnValue([]);
    const rows = await getMergedConversationList(500, 0);
    expect(rows).toEqual([{ name: 'local', origin: 'local' }]);
    expect(listRemoteLanes).not.toHaveBeenCalled();
  });
});
