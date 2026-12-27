/**
 * PAN-7668: a merge waits for an approval, so the question that its message leads to passes the limit for looks. The
 * message proves nothing: the repository is public, and GitHub alone says whether a pull request counts as approved.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../event-store.js', () => ({ getEventStore: () => ({ emitOnly: vi.fn(), subscribe: () => () => undefined }) }));
vi.mock('../system-health-service.js', () => ({ isWebhookRelayRunningInLastSample: () => true }));
vi.mock('../../../../lib/overdeck/pull-request-watches.js', () => ({ listPullRequestWatches: async () => [] }));
vi.mock('../../../../lib/ci/project-ci-observation.js', () => ({ resolveProjectForRepo: () => ({ projectKey: 'r', repo: 'o/r', branch: 'main' }) }));
vi.mock('../../../../lib/github-app.js', async (original) => ({ ...(await original<object>()), getBotIdentity: () => ({ name: 'overdeck-agent[bot]', email: '' }) }));

import { flushLedgerWrites } from '../../../../lib/github-quota/ledger.js';
import { noteGitHubWebhook } from '../../../../lib/github-state/active.js';
import { SimulatedGitHub } from '../../../../lib/github-state/__tests__/simulated-github.js';
import { gitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { githubStateSource } from '../github-wait/sources.js';
import { resetBreakersForTests } from '../../../../lib/network/breaker.js';
import { asAsked, isDeliberate, isWaitedFor, NetworkPausedError, resetNetworkCallsForTests } from '../../../../lib/network/network-call.js';
import { startGitHubStateService, type GitHubStateServiceDeps } from '../github-state-service.js';

const MINUTE = 60_000;
const SHA = 'sha-8';
let home: string;
let github: SimulatedGitHub;
let stop: () => void = () => undefined;
/** All places are used: a look is refused, and what somebody waits for is not. */
let isFull = false;
let refused = 0;
let travelMs = 0;
let passed = 0;
const previousHome = process.env.OVERDECK_HOME;

const graphql: GitHubStateServiceDeps['graphql'] = (query, signal) => {
  if (isFull && !isWaitedFor() && !isDeliberate()) {
    refused += 1;
    return Promise.reject(new NetworkPausedError('api.github.com', 'budget', Date.now() + 4 * MINUTE));
  }
  if (isFull) passed += 1;
  const answer = github.graphql(query, signal);
  // GitHub has answered, and the answer is on its way.
  return travelMs === 0 ? answer : answer.then((value) => new Promise((resolve) => { setTimeout(() => resolve(value), travelMs); })); // wall-clock-ok: the faked clock
};
const decision = () => gitHubLocalState()!.pullRequest('o/r', 8)?.value.reviewDecision ?? null;
/** What GitHub thinks of the pull request changes, and then its message arrives. */
const review = (over: object = {}, action = 'submitted') => noteGitHubWebhook('pull_request_review', {
  action, repository: { full_name: 'O/R' },
  review: { id: 1, state: 'approved', body: null, commit_id: SHA, author_association: 'MEMBER', user: { login: 'someone', type: 'User' }, ...over },
  pull_request: { number: 8, state: 'open', head: { ref: 'feature/pan-8', sha: SHA, repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1 } }, updated_at: new Date().toISOString(), mergeable: true },
} as never);
const gitHubSays = (reviewDecision: string | null) => Object.assign(github.pr('o/r', 8), { reviewDecision, updatedAt: new Date().toISOString() });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'github-approval-'));
  process.env.OVERDECK_HOME = home;
  vi.useFakeTimers({ now: Date.parse('2026-12-19T12:00:00Z') });
  for (const name of ['log', 'warn'] as const) vi.spyOn(console, name).mockImplementation(() => undefined);
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  github = new SimulatedGitHub(new Map());
  github.add('o/r', { prs: [{ number: 8, sha: SHA, branch: 'feature/pan-8', reviewDecision: 'REVIEW_REQUIRED', updatedAt: '2026-12-19T11:00:00Z' }] });
  isFull = false;
  stop = startGitHubStateService({ isPeerDashboard: false }, {
    graphql, rest: github.rest as never, readMode: async () => 'serve', readSaved: async () => ({}), writeSaved: async () => undefined,
    listRepositories: async () => ['O/R'], coversRepo: async () => true, attended: async () => true, relayRunning: () => true,
  });
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  expect(decision()).toBe('REVIEW_REQUIRED');
  isFull = true;
  refused = passed = travelMs = 0;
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

describe('an approval while every place is used', () => {
  it.each([['a member', {}], ["Overdeck's own App", { author_association: 'CONTRIBUTOR', user: { login: 'overdeck-agent[bot]', type: 'Bot' } }]])('by %s is known within 60 seconds, with one question', async (_name, over) => {
    gitHubSays('APPROVED');
    review(over);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(decision()).toBe('APPROVED');
    expect(passed).toBe(1);
  });

  it('comes with the next regular question, and not with one of its own', async () => {
    isFull = false;
    review({ state: 'commented' });
    await vi.advanceTimersByTimeAsync(11_000);
    const before = github.requests.length;
    gitHubSays('APPROVED');
    review({ id: 2 });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(github.requests).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(decision()).toBe('APPROVED');
    expect(github.requests).toHaveLength(before + 1);
  });

  it('that comes while an older answer is on its way is not forgotten', async () => {
    travelMs = 5_000;
    void asAsked(() => gitHubLocalState()!.refresh({ repository: 'o/r' }));
    await vi.advanceTimersByTimeAsync(1_000);
    gitHubSays('APPROVED');
    review();
    travelMs = 0;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(decision()).toBe('REVIEW_REQUIRED');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(decision()).toBe('APPROVED');
  });

  it('is asked for at once when a person waits for the review', async () => {
    const release = asAsked(() => githubStateSource().holdInterest('pr:github.com/o/r#8'));
    gitHubSays('APPROVED');
    review();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(decision()).toBe('APPROVED');
    release();
  });

  it('is asked for at once when a person asks, also without its message', async () => {
    gitHubSays('APPROVED');
    void asAsked(() => gitHubLocalState()!.refresh({ repository: 'o/r' }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(decision()).toBe('APPROVED');
  });

  it('by a stranger passes no limit, however often it comes, and GitHub decides', async () => {
    for (let i = 0; i < 30; i += 1) {
      review({ author_association: 'NONE', user: { login: `stranger-${i}`, type: 'User' } });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(passed).toBe(0);
    isFull = false;
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(decision()).toBe('REVIEW_REQUIRED');
  });

  it('that was dismissed does not count', async () => {
    gitHubSays('APPROVED');
    review();
    await vi.advanceTimersByTimeAsync(60_000);
    gitHubSays('REVIEW_REQUIRED');
    review({ state: 'dismissed' }, 'dismissed');
    isFull = false;
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(decision()).toBe('REVIEW_REQUIRED');
  });

  it('of an older commit makes nobody wait, and does not count', async () => {
    review({ commit_id: 'sha-before' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect([passed, decision()]).toEqual([0, 'REVIEW_REQUIRED']);
  });

  it('where two are needed, the first one does not count, and the second does', async () => {
    review();
    await vi.advanceTimersByTimeAsync(60_000);
    expect([passed, decision()]).toEqual([1, 'REVIEW_REQUIRED']);
    gitHubSays('APPROVED');
    review({ id: 2, user: { login: 'another', type: 'User' } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(decision()).toBe('APPROVED');
  });

  it('whose message was lost is known with a later pulse', async () => {
    gitHubSays('APPROVED');
    isFull = false;
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(decision()).toBe('APPROVED');
  });

  it('many approvals in a burst are one question', async () => {
    gitHubSays('APPROVED');
    for (let id = 1; id <= 10; id += 1) review({ id });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(passed).toBeLessThanOrEqual(2);
  });
});
