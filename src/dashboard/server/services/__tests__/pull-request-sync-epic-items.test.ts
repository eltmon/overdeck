/** PAN-7138 WI-6: the sweep keeps the pull requests that epics follow fresh. Real temporary overdeck.db, no forge. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PullRequestKey, PullRequestSnapshot } from '@overdeck/contracts';

const { listing, pause } = vi.hoisted(() => ({
  listing: { rows: [] as Array<Record<string, unknown>> },
  pause: { active: false },
}));
vi.mock('../../event-store.js', () => ({ getEventStore: () => ({ emitOnly: vi.fn() }) }));
vi.mock('../backend-inventory.js', () => ({ getBackendPanes: async () => [], isBackendInventoryDegraded: () => false }));
vi.mock('../git-info.js', () => ({ resolveConversationGitInfo: async () => ({ branch: 'feature/listed', isWorktree: true }) }));
vi.mock('../../../../lib/overdeck/derived-issue-state.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../lib/overdeck/derived-issue-state.js')>(),
  readRepoPullRequests: async () => listing.rows,
  forgeForProject: () => 'github' as const,
}));
vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../lib/projects.js')>(),
  findProjectByPath: () => ({ name: 'Web', path: '/code/web', github_repo: 'acme/web' }),
}));
vi.mock('../../../../lib/github-quota/pause-gate.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../lib/github-quota/pause-gate.js')>(),
  activeGitHubPause: () => (pause.active ? { until: Date.now() + 60_000 } : undefined),
}));

import { createConversation } from '../../../../lib/overdeck/conversations.js';
import {
  addEpicItem, getEpicItem, listEpicItems, listFollowedPullRequests, markFollowedStale, storeFollowedRead, type NewEpicItem,
} from '../../../../lib/overdeck/epic-items.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { _resetFinishedEpicsForTests, finishedEpicKeys, noteEpicFinished } from '../epic-finished.js';
import {
  PR_SYNC_INTERVAL_MS, PR_SYNC_SLOW_INTERVAL_MS, runPullRequestSyncOnce, stopPullRequestSyncService,
  type EpicPassDeps, type WatchPassDeps,
} from '../pull-request-sync-service.js';

const T0 = Date.parse('2026-12-24T10:00:00.000Z');
const COMMIT = 'c'.repeat(40);
const pr = (number: number) => `github.com/acme/web#${number}`;
let home: string;

const snapshot = (over: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot => ({
  state: 'open', isDraft: false, title: 'Old title', headBranch: 'abc-2', baseBranch: 'main', reviewState: 'none', checks: 'pending', mergeable: null,
  additions: null, deletions: null, changedFiles: null, author: 'ada', updatedAt: null, mergedAt: null, closedAt: null,
  syncedAt: new Date(T0).toISOString(), ...over,
});
const row = (number: number, over: Record<string, unknown> = {}) => ({
  number, url: `https://github.com/acme/web/pull/${number}`, title: `PR ${number}`, state: 'OPEN', mergedAt: null, mergeable: 'MERGEABLE',
  headRefName: 'abc-2', baseRefName: 'main', isDraft: false, statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }], ...over,
});
function follow(epicKey: string, item: Partial<NewEpicItem> & Pick<NewEpicItem, 'kind' | 'subject'>, state: PullRequestSnapshot = snapshot()): number {
  const result = addEpicItem({ epicKey, ...item, read: { snapshot: state, mergeCommit: null } }, T0);
  if (!result.ok) throw new Error(result.reason);
  return result.item.id;
}

const readMergeRequest = vi.fn<EpicPassDeps['readMergeRequest']>();
const epics: EpicPassDeps = {
  listFollowed: listFollowedPullRequests, finishedEpics: finishedEpicKeys, readMergeRequest, store: storeFollowedRead, markStale: markFollowedStale,
};
const noWatches: WatchPassDeps = { listKeys: async () => [], notify: async () => undefined };
const reader = (answer: (number: number) => Record<string, unknown> | null) => vi.fn(async (key: PullRequestKey) => answer(key.number));
/** One sweep at the present fake time. */
const sweep = (read: ReturnType<typeof reader>, watches = noWatches) => runPullRequestSyncOnce(Date.now(), read, async () => new Set(), watches, epics);
async function sweepAgain(read: ReturnType<typeof reader>) {
  await vi.advanceTimersByTimeAsync(PR_SYNC_INTERVAL_MS);
  return sweep(read);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(T0);
  home = mkdtempSync(join(tmpdir(), 'pan-7138-sweep-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
  getOverdeckDatabase();
  listing.rows = [];
  pause.active = false;
  readMergeRequest.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  stopPullRequestSyncService();
  _resetFinishedEpicsForTests();
  closeOverdeckDatabase();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  rmSync(home, { recursive: true, force: true });
});

describe('the epic item pass', () => {
  it('reads one pull request once for three rows in two epics', async () => {
    const rows: Array<[string, number]> = [
      ['ABC-1', follow('ABC-1', { kind: 'pull-request', subject: pr(9) })],
      ['ABC-1', follow('ABC-1', { kind: 'wait', subject: pr(1), target: pr(9), until: 'merged' })],
      ['ABC-5', follow('ABC-5', { kind: 'wait', subject: pr(2), target: pr(9), until: 'deployed' })],
    ];
    const read = reader((number) => row(number));

    await sweep(read);

    expect(read.mock.calls.map(([key]) => key)).toEqual([expect.objectContaining({ host: 'github.com', repository: 'acme/web', number: 9 })]);
    for (const [epicKey, id] of rows) expect(getEpicItem(epicKey, id)!.snapshot).toMatchObject({ title: 'PR 9', checks: 'green', mergeable: true });
  });

  it('takes the row the watch pass read, without its changed checks', async () => {
    const id = follow('ABC-1', { kind: 'pull-request', subject: pr(9) });
    const read = reader((number) => row(number));
    const key = { host: 'github.com', repository: 'acme/web', number: 9, url: 'https://github.com/acme/web/pull/9' };

    await sweep(read, { listKeys: async () => [key], notify: async () => undefined, confirmChecks: async (_key, _row, read_) => ({ ...read_, checks: 'pending' }) });

    expect(read).toHaveBeenCalledTimes(1);
    expect(getEpicItem('ABC-1', id)!.snapshot).toMatchObject({ checks: 'green' });
  });

  it('takes a listing row, also for a closed pull request that is not due, but reads an open row without checks', async () => {
    createConversation({ name: 'lead', tmuxSession: 'conv-lead', cwd: '/code/web', title: 'Lead' });
    const reopened = follow('ABC-1', { kind: 'pull-request', subject: pr(8) }, snapshot({ state: 'closed' }));
    const unobserved = follow('ABC-1', { kind: 'pull-request', subject: pr(9) });
    listing.rows = [row(8), row(9, { statusCheckRollup: undefined, title: 'From the listing' })];
    const read = reader((number) => row(number, { title: 'From one read' }));

    await sweep(read);

    expect(read.mock.calls.map(([key]) => key.number)).toEqual([9]);
    expect(getEpicItem('ABC-1', reopened)!.snapshot).toMatchObject({ state: 'open', title: 'PR 8' });
    expect(getEpicItem('ABC-1', unobserved)!.snapshot).toMatchObject({ title: 'From one read' });
  });

  it('reads an open one every sweep, a closed one after 15 minutes, a merged one never', async () => {
    follow('ABC-1', { kind: 'pull-request', subject: pr(1) });
    follow('ABC-1', { kind: 'pull-request', subject: pr(2) }, snapshot({ state: 'closed' }));
    follow('ABC-1', { kind: 'pull-request', subject: pr(3) }, snapshot({ state: 'merged' }));
    const read = reader((number) => row(number, number === 2 ? { state: 'CLOSED' } : {}));
    const reads = (number: number) => read.mock.calls.filter(([key]) => key.number === number).length;
    const sweeps = PR_SYNC_SLOW_INTERVAL_MS / PR_SYNC_INTERVAL_MS;

    await sweep(read);
    for (let i = 1; i < sweeps; i += 1) await sweepAgain(read);
    expect([reads(1), reads(2), reads(3)]).toEqual([sweeps, 0, 0]);
    for (let i = 0; i < sweeps; i += 1) await sweepAgain(read);
    expect([reads(1), reads(2), reads(3)]).toEqual([2 * sweeps, 1, 0]);
  });

  it('stores the merge and its commit, and then stops reading', async () => {
    const id = follow('ABC-1', { kind: 'pull-request', subject: pr(9) });
    const read = reader((number) => row(number, { state: 'MERGED', mergedAt: '2026-12-24T09:59:00Z', mergeCommit: { oid: COMMIT } }));

    await sweep(read);
    await sweepAgain(read);

    expect(getEpicItem('ABC-1', id)).toMatchObject({ mergeCommit: COMMIT, snapshot: { state: 'merged' } });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('keeps the last state as stale, backs off after three failures, and clears stale with a good read', async () => {
    const id = follow('ABC-1', { kind: 'pull-request', subject: pr(9) });
    const read = reader(() => null);

    await sweep(read);
    expect(getEpicItem('ABC-1', id)!.snapshot).toEqual({ ...snapshot(), stale: true });
    for (let i = 0; i < 10; i += 1) await sweepAgain(read);
    expect(read).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(PR_SYNC_SLOW_INTERVAL_MS);
    await sweep(reader((number) => row(number)));
    expect(getEpicItem('ABC-1', id)!.snapshot).toMatchObject({ title: 'PR 9' });
    expect(getEpicItem('ABC-1', id)!.snapshot).not.toHaveProperty('stale');
  });

  it('does not try again what a watch failed to read in the same sweep, and counts one failure', async () => {
    const id = follow('ABC-1', { kind: 'pull-request', subject: pr(9) });
    const read = reader(() => null);
    const key = { host: 'github.com', repository: 'acme/web', number: 9, url: 'https://github.com/acme/web/pull/9' };
    const watches: WatchPassDeps = { listKeys: async () => [key], notify: async () => undefined };
    for (let i = 1; i <= 3; i += 1) {
      await sweep(read, watches);
      expect(read).toHaveBeenCalledTimes(i);
      await vi.advanceTimersByTimeAsync(PR_SYNC_INTERVAL_MS);
    }
    expect(getEpicItem('ABC-1', id)!.snapshot).toMatchObject({ stale: true });
  });

  it('reads and marks nothing during a quota pause', async () => {
    const id = follow('ABC-1', { kind: 'pull-request', subject: pr(9) });
    const read = reader(() => null);
    pause.active = true;
    await sweep(read);
    expect(read).not.toHaveBeenCalled();

    pause.active = false;
    read.mockImplementationOnce(async () => { pause.active = true; return null; });
    await sweep(read);
    expect(read).toHaveBeenCalledTimes(1);
    expect(getEpicItem('ABC-1', id)!.snapshot).toEqual(snapshot());
  });

  it('leaves a pull request alone that only finished epics name', async () => {
    follow('ABC-1', { kind: 'pull-request', subject: pr(1) });
    follow('ABC-1', { kind: 'pull-request', subject: pr(2) });
    follow('ABC-5', { kind: 'pull-request', subject: pr(2) });
    const read = reader((number) => row(number));
    noteEpicFinished('ABC-1', true);
    await sweep(read);
    expect(read.mock.calls.map(([key]) => key.number)).toEqual([2]);

    noteEpicFinished('ABC-1', false);
    await sweepAgain(read);
    expect(read.mock.calls.map(([key]) => key.number)).toEqual([2, 1, 2]);
  });

  it('reads a GitLab merge request from its registered project, never with gh', async () => {
    const id = follow('ABC-1', { kind: 'pull-request', subject: 'gitlab.com/acme/api!7' });
    const read = reader(() => null);
    readMergeRequest.mockResolvedValueOnce({ ok: false, reason: 'not-listed' });
    await sweep(read);
    expect(getEpicItem('ABC-1', id)!.snapshot).toEqual({ ...snapshot(), stale: true });

    readMergeRequest.mockResolvedValueOnce({ ok: true, snapshot: snapshot({ state: 'merged', title: 'MR 7' }) });
    await sweepAgain(read);
    await sweepAgain(read);
    expect(listEpicItems('ABC-1')[0]!.snapshot).toMatchObject({ state: 'merged', title: 'MR 7' });
    expect(readMergeRequest).toHaveBeenCalledTimes(2);
    expect(readMergeRequest.mock.calls[0]![0]).toMatchObject({ forge: 'gitlab', repository: 'acme/api', number: 7 });
    expect(read).not.toHaveBeenCalled();
  });
});
