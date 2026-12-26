/** PAN-7419: the lists of the pipeline gather survive a restart, and labels come from one read of changes. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setGitHubLocalState, type GitHubLocalState } from '../github-state/local-state.js';
import { KeptAnswers } from '../kept-answers.js';
import { isProvenComplete, listOpenIssuesKept, setOpenIssueListStore, trustProvenList, type ChangedIssue, type OpenIssue } from '../open-issue-list.js';
import { listPhaseLabeledKept, shareChanges } from '../phase-labeled-list.js';
import { issueStatesPerChange, keepMembershipAnswers, knownIssuesStamp, mergedHeadsPerChange, perIssueChange, phaseLabeledStore, resetMembershipLocalForTests } from '../pipeline-membership-local.js';

const DAY = 24 * 60 * 60_000;
let dir: string;
let now: number;
let changedAt: string;
let sha: string;
let kept: KeptAnswers<unknown>;
let unregister: () => void;
const answer = <T>(value: T) => ({ value, confirmedAt: 1, restored: false });

const startDashboard = () => {
  resetMembershipLocalForTests();
  keepMembershipAnswers(kept = new KeptAnswers('membership', { path: join(dir, 'kept.json'), now: () => now }));
};
const restart = async () => { await kept.flush(); startDashboard(); };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'membership-kept-'));
  now = Date.parse('2026-12-26T20:00:00Z');
  changedAt = 'c1';
  sha = 's1';
  unregister = setGitHubLocalState({
    openPullRequests: () => answer([]), finishedPullRequests: () => answer([]), issuesChangedAt: () => answer(changedAt),
    defaultBranch: () => answer({ sha, checks: 'success' }), refresh: vi.fn(),
  } as unknown as GitHubLocalState);
  startDashboard();
});
afterEach(() => {
  unregister();
  keepMembershipAnswers(null);
  resetMembershipLocalForTests();
  rmSync(dir, { recursive: true, force: true });
});

describe('after a restart', () => {
  it('a list is read again only when an issue of the repository changed', async () => {
    const read = vi.fn(async () => [{ number: 1, labels: ['bug'] }]);
    const list = perIssueChange('open', read);
    await list('O', 'R');
    await restart();
    expect(await list('O', 'R')).toEqual([{ number: 1, labels: ['bug'] }]);
    expect(read).toHaveBeenCalledTimes(1);
    changedAt = 'c2';
    await list('O', 'R');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a list that was proven complete still counts as proven, and another one does not', async () => {
    const shape = {
      pack: (issues: OpenIssue[]) => ({ issues, proven: isProvenComplete(issues) }),
      unpack: (data: unknown) => { const { issues, proven } = data as { issues: OpenIssue[]; proven: boolean }; return proven ? trustProvenList(issues) : issues; },
    };
    const proven = perIssueChange('open', async () => trustProvenList([{ number: 1, labels: [] }]), shape);
    const cut = perIssueChange('cut', async (): Promise<OpenIssue[]> => [{ number: 2, labels: [] }], shape);
    await proven('O', 'R');
    await cut('O', 'R');
    await restart();
    expect(isProvenComplete(await proven('O', 'R'))).toBe(true);
    expect(isProvenComplete(await cut('O', 'R'))).toBe(false);
  });

  it('the states of issues are asked again after a change, all of them', async () => {
    const read = vi.fn(async (_o: string, _r: string, numbers: number[]) => numbers.map((number) => ({ number, state: 'closed' as const })));
    const states = issueStatesPerChange(read);
    await states('O', 'R', [1, 2]);
    await restart();
    expect(await states('O', 'R', [1, 2, 3])).toHaveLength(3);
    expect(read.mock.calls.map(([, , numbers]) => numbers)).toEqual([[1, 2], [3]]);
    changedAt = 'c2';
    await restart();
    await states('O', 'R', [1, 2]);
    expect(read).toHaveBeenLastCalledWith('O', 'R', [1, 2]);
  });

  it('a merged branch stays merged; one that was not is asked about again once the default branch moved', async () => {
    const read = vi.fn(async (_o: string, _r: string, heads: string[]) => heads.filter((head) => head === 'done'));
    const heads = mergedHeadsPerChange(read);
    expect(await heads('O', 'R', ['done', 'open'])).toEqual(['done']);
    await restart();
    expect(await heads('O', 'R', ['done', 'open'])).toEqual(['done']);
    expect(read).toHaveBeenCalledTimes(1);
    await restart();
    sha = 's2';
    expect(await heads('O', 'R', ['done', 'open'])).toEqual(['done']);
    expect(read).toHaveBeenLastCalledWith('O', 'R', ['open']);
  });

  it('without the file of the dashboard everything is asked once, as before', async () => {
    const read = vi.fn(async () => [1]);
    keepMembershipAnswers(null);
    const list = perIssueChange('open', read);
    await list('O', 'R');
    resetMembershipLocalForTests();
    await list('O', 'R');
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe('the issues with a phase label', () => {
  const issue = (number: number, labels: string[], state: 'open' | 'closed' = 'open'): ChangedIssue => ({ number, state, labels });
  const listAll = vi.fn(async () => [issue(1, ['in-progress']), issue(2, ['in-review', 'bug'], 'closed')]);
  const listChanged = vi.fn(async (_o: string, _r: string, _since: string) => ({ issues: [] as ChangedIssue[], complete: true }));
  const list = () => listPhaseLabeledKept('O', 'R', { listAll, listChanged, ...phaseLabeledStore }, () => now);
  beforeEach(() => { listAll.mockClear(); listChanged.mockReset().mockResolvedValue({ issues: [], complete: true }); });

  it('come from one read of what changed while Overdeck was down', async () => {
    await list();
    await restart();
    now += 8 * 60 * 60_000;
    listChanged.mockResolvedValue({ issues: [issue(1, ['bug']), issue(2, ['planning'], 'closed'), issue(3, ['in-planning']), issue(4, ['bug'])], complete: true });
    expect((await list()).map(({ number, labels }) => [number, labels])).toEqual([[2, ['planning']], [3, ['in-planning']]]);
    expect(listAll).toHaveBeenCalledTimes(1);
    expect(listChanged).toHaveBeenCalledWith('O', 'R', '2026-12-26T19:55:00.000Z');
  });

  it('are read in full when more changed than one page holds, and once a day', async () => {
    await list();
    listChanged.mockResolvedValue({ issues: [], complete: false });
    await list();
    expect(listAll).toHaveBeenCalledTimes(2);
    now += DAY;
    await list();
    expect(listAll).toHaveBeenCalledTimes(3);
    expect(listChanged).toHaveBeenCalledTimes(1);
  });

  it('keep the old list when the read of changes fails, so nothing between the two is missed', async () => {
    await list();
    now += 60_000;
    listChanged.mockRejectedValueOnce(new Error('offline'));
    await expect(list()).rejects.toThrow('offline');
    now += 60_000;
    await list();
    expect(listChanged).toHaveBeenLastCalledWith('O', 'R', '2026-12-26T19:55:00.000Z');
  });
});

describe('shareChanges', () => {
  /** GitHub's issues: number -> labels, and the reads that were sent. */
  let labels: Record<number, string[]>;
  const read = vi.fn(async (_o: string, _r: string, _since: string) => ({ issues: Object.entries(labels).map(([number, names]): ChangedIssue => ({ number: Number(number), state: 'open', labels: names })), complete: true }));
  const gather = () => {
    const listChanged = shareChanges(read, knownIssuesStamp);
    const listAll = async (): Promise<ChangedIssue[]> => Object.entries(labels).map(([number, names]) => ({ number: Number(number), state: 'open', labels: names }));
    const labelled = perIssueChange('labelled', (owner, repo) => listPhaseLabeledKept(owner, repo, { listAll, listChanged, ...phaseLabeledStore }, () => now));
    return { listChanged, labelled };
  };
  beforeEach(() => { labels = { 1: ['in-progress'] }; read.mockClear(); });

  it('answers both lists of one gather with one request', async () => {
    const { listChanged } = gather();
    await Promise.all([listChanged('O', 'R', '2026-12-26T10:00:00Z'), listChanged('O', 'R', '2026-12-26T10:00:01Z')]);
    expect(read).toHaveBeenCalledTimes(1);
    await Promise.all([listChanged('O', 'R', '2026-12-26T10:00:00Z'), listChanged('O', 'Other', '2026-12-26T10:00:00Z'), listChanged('O', 'R', '2026-12-26T09:00:00Z')]);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('shows the second of two changes a few seconds apart, and keeps that one', async () => {
    const { labelled } = gather();
    await labelled('O', 'R');
    changedAt = 'c2';
    await labelled('O', 'R');
    now += 4_000;
    labels = { 1: ['in-review'] };
    changedAt = 'c3';
    expect((await labelled('O', 'R'))[0]!.labels).toEqual(['in-review']);
    await restart();
    now += 30 * 60_000;
    expect((await gather().labelled('O', 'R'))[0]!.labels).toEqual(['in-review']);
  });

  it('does not answer a change from a request that is still on its way from before it', async () => {
    const { listChanged } = gather();
    let answer!: (value: { issues: ChangedIssue[]; complete: boolean }) => void;
    read.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const before = listChanged('O', 'R', '2026-12-26T10:00:00Z');
    changedAt = 'c2';
    labels = { 1: ['in-review'] };
    expect((await listChanged('O', 'R', '2026-12-26T10:00:00Z')).issues[0]!.labels).toEqual(['in-review']);
    answer({ issues: [], complete: true });
    await before;
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('is asked again after every page was read, so an issue that closed meanwhile is not taken for open', async () => {
    const { listChanged } = gather();
    const store = new Map<string, unknown>([['o/r', { asOf: now - 60_000, fullAt: now - 60_000, issues: [{ number: 1, labels: [] }, { number: 9, labels: [] }] }]]);
    setOpenIssueListStore({ getStale: (_tracker, key) => (store.has(key) ? { data: store.get(key) } : null), set: (_tracker, key, data) => void store.set(key, data) });
    try {
      const closed = { number: 1, state: 'closed' as const, labels: [] };
      read.mockResolvedValueOnce({ issues: [], complete: true }).mockResolvedValueOnce({ issues: [closed], complete: true });
      // GitHub has 2 and 3; 1 closed and 3 slipped off the pages while they were read.
      const issues = await listOpenIssuesKept('O', 'R', { listAll: async () => [{ number: 1, labels: [] }, { number: 2, labels: [] }], listChanged, count: async () => 2 + (read.mock.calls.length < 2 ? 1 : 0) }, () => now);
      expect(issues.map(({ number }) => number)).toEqual([2]);
      expect(isProvenComplete(issues)).toBe(false);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      setOpenIssueListStore(null);
    }
  });

  it('shares nothing while nobody knows whether an issue changed', async () => {
    const shared = shareChanges(read, () => undefined);
    await Promise.all([shared('O', 'R', '2026-12-26T10:00:00Z'), shared('O', 'R', '2026-12-26T10:00:00Z')]);
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe('only what GitHub answered is kept', () => {
  it('a state that GitHub did not give is asked for again after a restart', async () => {
    const read = vi.fn(async (_o: string, _r: string, numbers: number[]) => numbers.filter((number) => number === 1).map((number) => ({ number, state: 'closed' as const })));
    const states = issueStatesPerChange(read);
    expect(await states('O', 'R', [1, 2])).toEqual([{ number: 1, state: 'closed' }]);
    await restart();
    await states('O', 'R', [1, 2]);
    expect(read).toHaveBeenLastCalledWith('O', 'R', [2]);
  });

  it('nothing is kept of a read that failed, or while the repository is not known', async () => {
    const list = perIssueChange('open', vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue([{ number: 1 }]));
    await expect(list('O', 'R')).rejects.toThrow('offline');
    await restart();
    expect(await list('O', 'R')).toEqual([{ number: 1 }]);
    unregister();
    unregister = setGitHubLocalState({ openPullRequests: () => null, finishedPullRequests: () => null, issuesChangedAt: () => null, defaultBranch: () => null, refresh: vi.fn() } as unknown as GitHubLocalState);
    await expect(perIssueChange('other', async () => [])('O', 'R')).rejects.toThrow('not known yet');
    await expect(mergedHeadsPerChange(async () => [])('O', 'R', ['x'])).rejects.toThrow('not known yet');
    await kept.flush();
    expect(new KeptAnswers('membership', { path: join(dir, 'kept.json'), now: () => now }).get('heads:o/r', 'heads')).toBeNull();
  });
});
