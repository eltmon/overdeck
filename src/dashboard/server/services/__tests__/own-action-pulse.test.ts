/**
 * PAN-7615: who gets a pulse, behind the real GitHub state service. A page must show the action of a person as fast as
 * before, also when GitHub's event is lost; an event asks for nothing that it brought; the Deacon takes what is fresh.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { committed, schedule } = vi.hoisted(() => ({ committed: new Map<string, string>(), schedule: vi.fn() }));
vi.mock('../../event-store.js', () => ({ getEventStore: () => ({ emitOnly: vi.fn(), subscribe: () => () => undefined }) }));
vi.mock('../system-health-service.js', () => ({ isWebhookRelayRunningInLastSample: () => true }));
vi.mock('../../../../lib/overdeck/pull-request-watches.js', () => ({ listPullRequestWatches: async () => [] }));
vi.mock('../../../../lib/ci/project-ci-observation.js', () => ({ resolveProjectForRepo: () => ({ projectKey: 'r', repo: 'o/r', branch: 'main' }) }));
vi.mock('../../../../lib/github-quota/github-rest.js', () => ({
  githubRest: () => { throw new Error('the test injects it'); },
  commitEtags: (entries: Array<{ etagKey: string; etag: string }>) => entries.forEach(({ etagKey, etag }) => committed.set(etagKey, etag)),
  forgetEtags: (keys: string[]) => keys.forEach((key) => committed.delete(key)),
}));
vi.mock('../../../../lib/overdeck/github-listing-repos.js', async (original) => ({ ...(await original<object>()), gitHubListingPaths: (path: string) => [path], gitHubRepoForListing: async () => 'o/r' }));
vi.mock('../../../../lib/overdeck/derived-issue-state.js', async (original) => ({ ...(await original<object>()), invalidateRepoPullRequests: vi.fn() }));
vi.mock('../../../../lib/pipeline-membership-gather.js', async (original) => ({ ...(await original<object>()), invalidateOpenPullRequestsSnapshot: vi.fn() }));
vi.mock('../../../../lib/projects.js', async (original) => ({
  ...(await original<typeof import('../../../../lib/projects.js')>()),
  resolveProjectFromIssueSync: () => ({ projectKey: 'r', projectPath: '/repos/r' }), listProjectsSync: () => [{ key: 'r', config: { name: 'R', path: '/repos/r', github_repo: 'o/r' } }],
}));
vi.mock('../issue-service-singleton.js', () => ({ getSharedIssueService: () => ({ scheduleDerivedStateRefreshForIssues: schedule }) }));
vi.mock('../project-resource-refresh-queue.js', () => ({ enqueueProjectResourceRefresh: vi.fn() }));

import { flushLedgerWrites } from '../../../../lib/github-quota/ledger.js';
import { SimulatedGitHub, type SimulatedPr } from '../../../../lib/github-state/__tests__/simulated-github.js';
import { noteGitHubWebhook } from '../../../../lib/github-state/active.js';
import { gitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { asRestored } from '../../../../lib/github-state/local-view.js';
import type { SavedState } from '../../../../lib/github-state/saved.js';
import { resetBreakersForTests } from '../../../../lib/network/breaker.js';
import { resetNetworkCallsForTests } from '../../../../lib/network/network-call.js';
import { gitHubLocalStateSnapshot, startGitHubStateService, type GitHubStateServiceDeps } from '../github-state-service.js';
import { invalidatePullRequestListingOnApproval, refreshIssuePullRequestStateNow } from '../issue-pr-refresh.js';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
let home: string;
let github: SimulatedGitHub;
let pr: SimulatedPr;
let stop: () => void;
let saved: SavedState;
const previousHome = process.env.OVERDECK_HOME;
const iso = () => new Date(Date.now()).toISOString();
const pulses = () => github.count(0, Infinity, 'graphql');
const shown = () => gitHubLocalState()!.pullRequest('o/r', 42)?.value.state;
/** How many pulses go out within this time after `act`. */
async function pulsesAfter(act: () => unknown, ms: number): Promise<number> {
  const before = pulses();
  await act();
  await vi.advanceTimersByTimeAsync(ms);
  return pulses() - before;
}
function start(over: Partial<GitHubStateServiceDeps> = {}): void {
  stop = startGitHubStateService({ isPeerDashboard: false }, {
    graphql: github.graphql, rest: github.rest as unknown as NonNullable<GitHubStateServiceDeps['rest']>, readMode: async () => 'serve', readSaved: async () => ({}), writeSaved: async (state) => { saved = structuredClone(state); },
    listRepositories: async () => ['O/R'], coversRepo: async () => true, attended: async () => true, relayRunning: () => true, ...over,
  });
}
/** GitHub merges it. Its event comes only when it is not lost. */
function merge({ lost }: { lost: boolean }): { repository: string; number: number; updatedAt: string } {
  Object.assign(pr, { state: 'merged', updatedAt: iso() });
  const pull_request = { number: 42, state: 'closed', merged: true, merged_at: pr.updatedAt, closed_at: pr.updatedAt, updated_at: pr.updatedAt, head: { ref: 'feature/pan-42', sha: 'sha-42', repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1 } } };
  if (!lost) noteGitHubWebhook('pull_request', { action: 'closed', repository: { full_name: 'O/R' }, pull_request } as never);
  return { repository: 'O/R', number: 42, updatedAt: pr.updatedAt! };
}
/** What the dashboard does when a merge from the page is done. */
const mergedFromThePage = () => invalidatePullRequestListingOnApproval({ type: 'merge.completed', issueId: 'PAN-42', data: { sourceBranch: 'feature/pan-42' } });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'own-action-'));
  process.env.OVERDECK_HOME = home;
  vi.useFakeTimers({ now: Date.parse('2026-12-27T12:00:00Z') });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  committed.clear();
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  schedule.mockClear();
  github = new SimulatedGitHub(committed);
  github.add('o/r', { prs: [{ number: 42, sha: 'sha-42', branch: 'feature/pan-42', updatedAt: iso() }] });
  pr = github.pr('o/r', 42);
  start();
  await vi.advanceTimersByTimeAsync(40 * SECOND);
});
afterEach(async () => {
  stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await flushLedgerWrites();
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe('after the action of a person', () => {
  it('whose event is lost, the pulse goes out at once and the page has the merge', async () => {
    merge({ lost: true });
    expect(await pulsesAfter(mergedFromThePage, SECOND)).toBe(1);
    expect(shown()).toBe('merged');
    expect(schedule).toHaveBeenCalledWith([{ identifier: 'PAN-42' }]);
  });

  it('right after another pulse, it waits no longer than 30 seconds, as before', async () => {
    await pulsesAfter(() => void gitHubLocalState()!.refresh({ repository: 'o/r', changed: true }), SECOND);
    merge({ lost: true });
    await pulsesAfter(mergedFromThePage, 30 * SECOND);
    expect(shown()).toBe('merged');
  });

  it('whose event came, the page has it at once and nothing waits for a pulse', async () => {
    merge({ lost: false });
    expect(shown()).toBe('merged');
    expect(await pulsesAfter(mergedFromThePage, SECOND)).toBe(0);
  });
});

describe('an event of a pull request', () => {
  it('asks for no pulse to learn what it brought, and the page is refreshed', async () => {
    const event = merge({ lost: false });
    expect(await pulsesAfter(() => refreshIssuePullRequestStateNow('PAN-42', event), SECOND)).toBe(0);
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it('that the local state did not take asks at once', async () => {
    const event = merge({ lost: true });
    expect(await pulsesAfter(() => refreshIssuePullRequestStateNow('PAN-42', event), SECOND)).toBe(1);
    expect(shown()).toBe('merged');
  });

  it('is asked about as before when it is an action from here', async () => {
    expect(await pulsesAfter(() => refreshIssuePullRequestStateNow('PAN-42'), SECOND)).toBe(1);
  });
});

it('an approval waits for the follow-up, 2 minutes at most', async () => {
  pr.reviewDecision = 'APPROVED';
  const approve = () => invalidatePullRequestListingOnApproval({ type: 'review.verdict', issueId: 'PAN-42', data: { verdict: 'APPROVED' } });
  expect(await pulsesAfter(approve, 5 * SECOND)).toBe(0);
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  expect(gitHubLocalState()!.pullRequest('o/r', 42)?.value.reviewDecision).toBe('APPROVED');
});

describe('the Deacon', () => {
  const ask = (over: { refresh?: string | true; changed?: boolean } = {}) => pulsesAfter(() => void gitHubLocalStateSnapshot({ refresh: 'o/r', ...over }), SECOND);

  it('gets what GitHub confirmed within the last minute, for one repository or all', async () => {
    expect(await ask()).toBe(0);
    expect(await ask({ refresh: true })).toBe(0);
    expect((await gitHubLocalStateSnapshot({ refresh: 'o/r' }) as { repositories: Record<string, { open: unknown }> }).repositories['o/r']!.open).toMatchObject({ restored: false });
  });

  it('gets a pulse when that is older, or when it changed something itself', async () => {
    expect(await ask({ changed: true })).toBe(1);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await ask()).toBe(1);
  });

  it('does not get what was only saved before the start, also when that is seconds old', async () => {
    stop();
    let answer: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { answer = resolve; });
    // As `readSavedState` gives it back.
    const restored = Object.fromEntries(Object.entries(saved).map(([name, state]) => [name, { ...state, view: asRestored(state.view) }]));
    start({ readSaved: async () => restored, graphql: async (...args) => { await gate; return github.graphql(...args); } });
    await vi.advanceTimersByTimeAsync(SECOND);
    const got = vi.fn();
    void gitHubLocalStateSnapshot({ refresh: 'o/r' }).then(got);
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(got).not.toHaveBeenCalled();
    answer();
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(got.mock.calls[0]![0].repositories['o/r'].open).toMatchObject({ restored: false });
  });
});
