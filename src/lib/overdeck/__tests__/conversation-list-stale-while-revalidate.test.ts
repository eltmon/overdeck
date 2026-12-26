/**
 * PAN-5805: GET /api/conversations answers from the last finished list build
 * and refreshes it in the background, so its latency does not depend on a
 * build that took 3-29 s on a busy event loop. An explicit invalidation (the
 * PAN-1577 move) still forces a fresh build, and the page's current DB rows
 * are laid under the snapshot's enrichment.
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { list, gitInfo } = vi.hoisted(() => ({ list: vi.fn(), gitInfo: vi.fn() }));
vi.mock('../../../dashboard/server/services/dashboard-poll-snapshots.js', () => ({ getConversationLedgerCostsSnapshot: async () => [] }));
vi.mock('../conversations.js', () => ({
  listConversations: list, listFavoritedIds: () => [], markConversationRunning: vi.fn(), markConversationEnded: vi.fn(),
  listVaultBrowseConversations: () => [],
}));
vi.mock('../../tmux.js', () => ({ listSessionNames: () => Effect.succeed([]), isHarnessProcessAlive: vi.fn() }));
vi.mock('../conversation-liveness.js', () => ({
  listLiveConversationSessions: async () => new Set(['conv-live']),
  conversationHarnessAlive: async () => false,
}));
vi.mock('../conversation-reads.js', () => ({
  resolveSessionFile: async () => null,
  conversationTranscriptMissing: () => false,
  conversationNeedsTerminal: async () => false,
  askUserQuestionSnapshotFromScan: vi.fn(),
}));
vi.mock('../conversation-delivery.js', () => ({ codexConversationPendingInput: async () => ({ kinds: [] }) }));
vi.mock('../conversation-pull-requests.js', () => ({ listPullRequestLinksForConversations: () => new Map() }));
vi.mock('../conversation-input-target.js', () => ({ readConversationInputTarget: async () => undefined }));
vi.mock('../conversation-vault-continuity.js', () => ({ loadVaultContinuityLookup: async () => null, vaultContinuityFor: () => null }));
vi.mock('../../../dashboard/server/services/git-info.js', () => ({ resolveConversationGitInfo: gitInfo }));
const READY_ROOT = mkdtempSync(join(tmpdir(), 'pan-5805-ready-'));
vi.mock('../../agents/identity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/identity.js')>()),
  getReadySignalPath: (agentId: string) => join(READY_ROOT, agentId, 'ready.json'),
}));
import {
  getConversationListWithVaultCopies,
  getEnrichedConversationList,
  invalidateConversationListEnrichmentCache,
} from '../conversation-list.js';

function row(name: string, partial: Record<string, unknown> = {}) {
  return {
    id: name.length, name, tmuxSession: `conv-${name}`, status: 'active', endedAt: null, harness: 'claude-code',
    cwd: '/fixture', projectKey: 'project', title: name, totalCost: 0, totalTokens: 0, forkStatus: null,
    clearedToConvId: null, origin: 'local', claudeSessionId: null, ...partial,
  };
}

/** Each build reads the branch once per row; the gate lets a test hold a build open. */
let branch = 'build-1';
let gate: Promise<void> | null = null;

function holdBuilds(): () => void {
  let release!: () => void;
  gate = new Promise<void>((resolve) => { release = resolve; });
  return () => { gate = null; release(); };
}

async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(0);
  return done;
}

const branchOf = (rows: readonly unknown[]) => (rows as Array<{ branch: string }>)[0]?.branch;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  branch = 'build-1';
  gate = null;
  list.mockReturnValue([row('a')]);
  gitInfo.mockImplementation(async () => {
    const value = branch;
    if (gate) await gate;
    return { branch: value, isWorktree: false };
  });
  invalidateConversationListEnrichmentCache();
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(() => {
  rmSync(READY_ROOT, { recursive: true, force: true });
});

/** Write `ready.json` for a session, as the SessionStart hook does, with the given mtime. */
function writeReady(tmuxSession: string, mtimeMs: number): void {
  mkdirSync(join(READY_ROOT, tmuxSession), { recursive: true });
  const path = join(READY_ROOT, tmuxSession, 'ready.json');
  writeFileSync(path, '{"ready":true}');
  utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
}

describe('conversation list stale-while-revalidate (PAN-5805)', () => {
  it('answers from the last finished build while a slower refresh runs in the background', async () => {
    expect(branchOf(await getEnrichedConversationList(500, 0, { allowStale: true }))).toBe('build-1');

    await vi.advanceTimersByTimeAsync(3_000);
    branch = 'build-2';
    const release = holdBuilds();
    const stale = getEnrichedConversationList(500, 0, { allowStale: true });
    expect(await settled(stale)).toBe(true);
    expect(branchOf(await stale)).toBe('build-1');
    expect(gitInfo).toHaveBeenCalledTimes(2);

    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(branchOf(await getEnrichedConversationList(500, 0, { allowStale: true }))).toBe('build-2');
  });

  it('does not start a refresh while the snapshot is younger than the 2 s TTL', async () => {
    await getEnrichedConversationList(500, 0, { allowStale: true });
    await vi.advanceTimersByTimeAsync(1_000);
    await getEnrichedConversationList(500, 0, { allowStale: true });
    expect(gitInfo).toHaveBeenCalledTimes(1);
  });

  it('waits for a fresh build once the snapshot is 60 s old', async () => {
    await getEnrichedConversationList(500, 0, { allowStale: true });
    await vi.advanceTimersByTimeAsync(60_000);
    branch = 'build-2';
    const release = holdBuilds();
    const fresh = getEnrichedConversationList(500, 0, { allowStale: true });
    expect(await settled(fresh)).toBe(false);
    release();
    expect(branchOf(await fresh)).toBe('build-2');
  });

  it('waits for a fresh build after an invalidation (PAN-1577 move)', async () => {
    await getEnrichedConversationList(500, 0, { allowStale: true });
    invalidateConversationListEnrichmentCache();
    branch = 'after-move';
    const release = holdBuilds();
    const fresh = getEnrichedConversationList(500, 0, { allowStale: true });
    expect(await settled(fresh)).toBe(false);
    release();
    expect(branchOf(await fresh)).toBe('after-move');
  });

  it('never keeps a build that started before an invalidation as the snapshot', async () => {
    const release = holdBuilds();
    const early = getEnrichedConversationList(500, 0, { allowStale: true });
    await vi.advanceTimersByTimeAsync(0);
    invalidateConversationListEnrichmentCache();
    release();
    expect(branchOf(await early)).toBe('build-1');

    branch = 'after-move';
    expect(branchOf(await getEnrichedConversationList(500, 0, { allowStale: true }))).toBe('after-move');
  });

  it('keeps plain callers on fresh builds', async () => {
    await getEnrichedConversationList(500, 0);
    await vi.advanceTimersByTimeAsync(3_000);
    branch = 'build-2';
    const release = holdBuilds();
    const fresh = getEnrichedConversationList(500, 0);
    expect(await settled(fresh)).toBe(false);
    release();
    expect(branchOf(await fresh)).toBe('build-2');
  });
});

describe('conversation list route rows over a snapshot (PAN-5805)', () => {
  it('shows a new row at once, drops an archived one, and never shows an ended row as live', async () => {
    list.mockReturnValue([row('live', { tmuxSession: 'conv-live' }), row('archived-soon')]);
    const first = (await getConversationListWithVaultCopies(500, 0)) as Array<Record<string, unknown>>;
    expect(first.find((r) => r.name === 'live')?.sessionAlive).toBe(true);

    list.mockReturnValue([
      row('fresh'),
      row('live', { tmuxSession: 'conv-live', status: 'ended', endedAt: '2026-12-01T00:00:00.000Z', title: 'renamed' }),
    ]);
    const rows = (await getConversationListWithVaultCopies(500, 0)) as Array<Record<string, unknown>>;

    expect(rows.map((r) => r.name)).toEqual(['fresh', 'live']);
    expect(rows[0]).toMatchObject({ name: 'fresh', sessionAlive: false, branch: null, pendingInputCount: 0 });
    expect(rows[1]).toMatchObject({
      name: 'live', title: 'renamed', status: 'ended', sessionAlive: false, branch: 'build-1',
      runningBackgroundTaskCount: 0,
    });
  });

  it('shows a starting row live once its SessionStart hook wrote ready.json, even before the next build', async () => {
    vi.setSystemTime(new Date('2026-12-02T00:24:30.000Z'));
    const createdAt = '2026-12-02T00:24:12.538Z';
    list.mockReturnValue([
      row('starting', { tmuxSession: 'conv-starting', createdAt }),
      row('stale-ready', { tmuxSession: 'conv-stale-ready', createdAt }),
      row('old', { tmuxSession: 'conv-old', createdAt: '2026-12-01T00:00:00.000Z' }),
    ]);
    await getConversationListWithVaultCopies(500, 0);

    writeReady('conv-starting', Date.parse('2026-12-02T00:24:25.000Z'));
    writeReady('conv-stale-ready', Date.parse('2026-12-02T00:20:00.000Z'));
    writeReady('conv-old', Date.parse('2026-12-02T00:24:25.000Z'));
    const rows = (await getConversationListWithVaultCopies(500, 0)) as Array<Record<string, unknown>>;

    expect(gitInfo).toHaveBeenCalledTimes(3);
    expect(Object.fromEntries(rows.map((r) => [r.name, r.sessionAlive]))).toEqual({ starting: true, 'stale-ready': false, old: false });
  });
});
