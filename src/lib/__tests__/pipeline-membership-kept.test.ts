/** PAN-7419: the lists of the pipeline gather survive a restart, and labels come from one read of changes. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setGitHubLocalState, type GitHubLocalState } from '../github-state/local-state.js';
import { KeptAnswers } from '../kept-answers.js';
import { isProvenComplete, trustProvenList, type ChangedIssue, type OpenIssue } from '../open-issue-list.js';
import { listPhaseLabeledKept, shareChanges } from '../phase-labeled-list.js';
import { issueStatesPerChange, keepMembershipAnswers, mergedHeadsPerChange, perIssueChange, phaseLabeledStore, resetMembershipLocalForTests } from '../pipeline-membership-local.js';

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
  it('answers a later moment of the same repository from one request, and nothing else', async () => {
    const read = vi.fn(async () => ({ issues: [], complete: true }));
    const shared = shareChanges(read, () => now);
    await Promise.all([shared('O', 'R', '2026-12-26T10:00:00Z'), shared('O', 'R', '2026-12-26T10:00:01Z')]);
    expect(read).toHaveBeenCalledTimes(1);
    await shared('O', 'Other', '2026-12-26T10:00:01Z');
    await shared('O', 'R', '2026-12-26T09:00:00Z');
    expect(read).toHaveBeenCalledTimes(3);
    now += 10_000;
    await shared('O', 'R', '2026-12-26T10:00:00Z');
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('forgets a failed request', async () => {
    const read = vi.fn(async () => ({ issues: [], complete: true }));
    read.mockRejectedValueOnce(new Error('offline'));
    const shared = shareChanges(read, () => now);
    await expect(shared('O', 'R', '2026-12-26T10:00:00Z')).rejects.toThrow('offline');
    await expect(shared('O', 'R', '2026-12-26T10:00:00Z')).resolves.toBeDefined();
  });
});
