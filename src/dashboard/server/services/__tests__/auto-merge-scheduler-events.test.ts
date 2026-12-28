/**
 * PAN-7575: the pass that queues merges, behind the real GitHub state service, the real preview and the real merge gate.
 * Events come in as deliveries, the pulse asks a simulated GitHub, and each look at the pull request is counted.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { look, committed } = vi.hoisted(() => ({ look: vi.fn(), committed: new Map<string, string>() }));
vi.mock('../../event-store.js', () => ({ getEventStore: () => ({ emitOnly: vi.fn(), subscribe: () => () => undefined }) }));
vi.mock('../system-health-service.js', () => ({ isWebhookRelayRunningInLastSample: () => true }));
vi.mock('../../../../lib/overdeck/pull-request-watches.js', () => ({ listPullRequestWatches: async () => [] }));
vi.mock('../../../../lib/ci/project-ci-observation.js', () => ({ resolveProjectForRepo: () => ({ projectKey: 'r', repo: 'o/r', branch: 'main' }) }));
vi.mock('../../../../lib/github-quota/github-rest.js', () => ({
  githubRest: () => { throw new Error('the test injects it'); },
  commitEtags: (entries: Array<{ etagKey: string; etag: string }>) => entries.forEach(({ etagKey, etag }) => committed.set(etagKey, etag)),
  forgetEtags: (keys: string[]) => keys.forEach((key) => committed.delete(key)),
}));
vi.mock('../../../../lib/github-quota/graphql-partial.js', () => ({ githubGraphqlPartial: look }));
vi.mock('../../../../lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn(), emitActivityTts: vi.fn() }));
vi.mock('../../../../lib/sageox/merge-guard.js', () => ({ sageoxMergeGuardForIssue: vi.fn(async () => ({ ok: true })) }));
vi.mock('../../../../lib/cloister/forge-identity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/cloister/forge-identity.js')>()), defaultOverdeckLogins: async () => ['overdeck'],
}));
vi.mock('../../../../lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/tracker-utils.js')>()), resolveGitHubPullRequestRepo: () => ({ owner: 'o', repo: 'r' }),
}));

import { flushLedgerWrites } from '../../../../lib/github-quota/ledger.js';
import { eventually } from '../../../../../tests/helpers/eventually.js';
import { resetCheckPlansForTests, setCheckPlans } from '../../../../lib/github-state/check-plans.js';
import { SimulatedGitHub, type SimulatedPr } from '../../../../lib/github-state/__tests__/simulated-github.js';
import { noteGitHubWebhook } from '../../../../lib/github-state/active.js';
import { ISSUE_CHECK_MS } from '../../../../lib/github-state/issue-events.js';
import { gitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { resetPrEventsForTests } from '../../../../lib/github-state/pr-events.js';
import { previewIssueMergeGate } from '../../../../lib/cloister/preview-gate.js';
import { resetPrFactsPreviewForTests } from '../../../../lib/cloister/pr-facts-preview.js';
import { resetBreakersForTests } from '../../../../lib/network/breaker.js';
import { resetNetworkCallsForTests } from '../../../../lib/network/network-call.js';
import type { GhPrRow } from '../../../../lib/overdeck/derived-issue-state.js';
import { autoMergePolicyRefusal } from '../auto-merge-door-policy.js';
import { listScheduleCandidates, scheduleReadyAutoMerges } from '../auto-merge-scheduler.js';
import { resetSchedulerOutcomes } from '../auto-merge-skip-reasons.js';
import { startGitHubStateService, type GitHubStateServiceDeps } from '../github-state-service.js';

const MINUTE = 60_000;
const [SHA, NEXT] = ['a'.repeat(40), 'b'.repeat(40)];
const URL = 'https://github.com/o/r/pull/42';
const RUNNING = { id: 1, name: 'test', status: 'in_progress', conclusion: null };
const GREEN = { id: 1, name: 'test', status: 'completed', conclusion: 'success' };
const iso = () => new Date(Date.now()).toISOString();

let home: string;
let github: SimulatedGitHub;
let pr: SimulatedPr;
let reviews: Array<{ state: string; commit: string }>;
let labels: string[];
let projectDefault: 'auto' | 'hold' | undefined;
let stop: () => void;
const schedule = vi.fn(async () => ({ status: 200, body: {} }));
const previousHome = process.env.OVERDECK_HOME;

/** What GitHub answers when somebody looks at the pull request. */
const answer = () => ({ errors: [], data: { p0: { pullRequest: {
  number: 42, url: URL, state: 'OPEN', isDraft: false, headRefOid: pr.sha, headRefName: 'feature/pan-42', baseRefName: 'main', mergeable: 'MERGEABLE', mergedAt: null,
  author: { __typename: 'User', login: 'writer' }, reviewDecision: '', comments: { totalCount: 0, nodes: [] }, commits: { nodes: [] },
  reviews: { totalCount: reviews.length, nodes: reviews.map(({ state, commit }, index) => ({
    id: `r${index}`, fullDatabaseId: String(index), state, submittedAt: iso(), authorAssociation: 'OWNER', author: { __typename: 'User', login: 'overdeck' }, commit: { oid: commit },
  })) },
} } } });

/** GitHub has a change; its event is delivered `times` times. */
async function change(event: string, action: string, over: object = {}, times = 1, draft = false): Promise<() => void> {
  pr.updatedAt = iso();
  const pull = { number: 42, state: 'open', draft, title: 'PR', updated_at: pr.updatedAt, mergeable: true, head: { ref: 'feature/pan-42', sha: pr.sha, repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1 } } };
  const about = event === 'issue_comment' ? { issue: { number: 42, updated_at: pr.updatedAt, pull_request: {} } } : { pull_request: pull };
  const deliver = () => noteGitHubWebhook(event, { action, repository: { full_name: 'O/R' }, ...about, ...over } as never);
  for (let time = 0; time < times; time += 1) deliver();
  await vi.advanceTimersByTimeAsync(1_000);
  return deliver;
}
const push = (sha: string, times = 1) => { pr.sha = sha; return change('pull_request', 'synchronize', {}, times); };
const approve = (times = 1) => { reviews.push({ state: 'APPROVED', commit: pr.sha! }); return change('pull_request_review', 'submitted', { review: { state: 'approved', body: '' } }, times); };
const comment = (times = 1) => change('issue_comment', 'created', { comment: { body: 'a note' } }, times);
/** The check of the newest commit, with its event. */
async function checks(row: typeof RUNNING | typeof GREEN): Promise<void> {
  github.repositories.get('o/r')!.checks[pr.sha!] = [row as never];
  noteGitHubWebhook('check_run', { action: row.conclusion ? 'completed' : 'created', repository: { full_name: 'O/R' }, check_run: { ...row, head_sha: pr.sha, app: { slug: 'github-actions' }, check_suite: { id: 9, head_branch: 'feature/pan-42' } } } as never);
  await vi.advanceTimersByTimeAsync(1_000);
}

const listPullRequests = async (): Promise<GhPrRow[]> => gitHubLocalState()!.openPullRequests('o/r')!.value.map((row) => ({
  number: row.key.number, url: URL, state: 'OPEN', isDraft: row.isDraft, headRefName: row.headBranch, headRefOid: row.headSha, updatedAt: row.updatedAt,
  mergeable: row.mergeable === false ? 'CONFLICTING' : 'MERGEABLE',
  statusCheckRollup: [row.checks === 'green' ? { name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' } : { name: 'test', status: 'IN_PROGRESS', conclusion: '' }],
}) as unknown as GhPrRow);

/** One pass, with what it said of the pull request and how often it looked. */
async function pass(): Promise<{ looks: number; queued: boolean; reason?: string | undefined }> {
  const [before, queued] = [look.mock.calls.length, schedule.mock.calls.length];
  const outcomes = await scheduleReadyAutoMerges({
    listProjects: () => [{ key: 'r', config: { name: 'R', path: '/repos/r' } as never }], forgeOf: () => 'github', spanningHome: () => null, spanningIssues: async () => [],
    listCandidates: (path) => listScheduleCandidates(path, { listPullRequests }),
    policyRefusal: (issueId) => autoMergePolicyRefusal(issueId, {
      getIssueLabels: () => labels, getProjectAutoMergeDefault: () => projectDefault as never, isRequireUatBeforeMerge: () => false, isTrainOn: () => false, droppedFromBatch: () => false, isIssueClosed: () => false,
    }),
    deftHold: async () => null, latestAutoMerge: () => null, mergeGate: (issueId, options) => previewIssueMergeGate(issueId, {}, options),
    schedule, rereview: async () => null, log: () => undefined, env: {},
  });
  return { looks: look.mock.calls.length - before, queued: schedule.mock.calls.length > queued, reason: (outcomes[0] as { reason?: string } | undefined)?.reason };
}
/**
 * The local state asks GitHub now, and has the answer. It also does real work, so moving the fake clock alone does not
 * say that it is done (PAN-7603); `eventually` moves the clock on until it is.
 */
const pulse = async () => {
  let done = false;
  void gitHubLocalState()!.refresh().finally(() => { done = true; });
  await vi.advanceTimersByTimeAsync(20_000);
  await eventually(() => expect(done).toBe(true));
};
const nextMinute = async () => { await vi.advanceTimersByTimeAsync(MINUTE); return pass(); };

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'merge-events-'));
  process.env.OVERDECK_HOME = home;
  vi.useFakeTimers({ now: Date.parse('2026-12-27T12:00:00Z') });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  committed.clear();
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  resetPrFactsPreviewForTests();
  resetPrEventsForTests();
  resetSchedulerOutcomes();
  schedule.mockClear();
  look.mockReset().mockImplementation(async () => answer());
  [reviews, labels, projectDefault] = [[], [], 'auto'];
  github = new SimulatedGitHub(committed);
  github.add('o/r', { prs: [{ number: 42, sha: SHA, branch: 'feature/pan-42', mergeable: true, updatedAt: iso(), reviewDecision: null }] });
  pr = github.pr('o/r', 42);
  github.repositories.get('o/r')!.checks[SHA] = [RUNNING as never];
  // A pull request of the pipeline waits for its merge, so work goes on in the project (PAN-7683).
  setCheckPlans(new Map([['o/r', { kind: 'work', reason: 'merge', everyMs: 15 * MINUTE }]]), 24 * 60 * MINUTE);
  stop = startGitHubStateService({ isPeerDashboard: false }, {
    graphql: github.graphql, rest: github.rest as unknown as NonNullable<GitHubStateServiceDeps['rest']>, readMode: async () => 'serve', readSaved: async () => ({}), writeSaved: async () => undefined,
    listRepositories: async () => ['O/R'], coversRepo: async () => true, attended: async () => true, relayRunning: () => true,
  });
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  await eventually(() => expect(gitHubLocalState()?.openPullRequests('o/r')?.value).toHaveLength(1));
});
afterEach(async () => {
  stop();
  resetCheckPlansForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await flushLedgerWrites();
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe('the pass that queues merges', () => {
  it('does not look at a new commit while its checks run, and queues it in the pass after its approval', async () => {
    await push(NEXT);
    await checks(RUNNING);
    expect(await pass()).toMatchObject({ looks: 0, queued: false, reason: expect.stringContaining('nobody has judged this commit yet') });
    await comment();
    expect(await nextMinute()).toMatchObject({ looks: 0, queued: false });
    await approve();
    expect(await pass()).toMatchObject({ looks: 1, queued: true });
  });

  it('a lost approval is found with the next pulse', async () => {
    await push(NEXT);
    await checks(RUNNING);
    expect(await pass()).toMatchObject({ looks: 0 });
    reviews.push({ state: 'APPROVED', commit: NEXT });
    pr.updatedAt = iso();
    await pulse();
    expect(await pass()).toMatchObject({ looks: 1, queued: true });
  });

  it('a lost approval that a later event covers is found when the checks end, and at the latest after 15 minutes', async () => {
    const lostBehindAComment = async () => { reviews.push({ state: 'APPROVED', commit: pr.sha! }); await vi.advanceTimersByTimeAsync(1_000); await comment(); };
    await push(NEXT);
    await checks(RUNNING);
    await lostBehindAComment();
    expect(await nextMinute()).toMatchObject({ looks: 0, queued: false });
    await vi.advanceTimersByTimeAsync(ISSUE_CHECK_MS);
    expect(await pass()).toMatchObject({ queued: true });

    await push('c'.repeat(40));
    await checks(RUNNING);
    await lostBehindAComment();
    expect(await nextMinute()).toMatchObject({ looks: 0, queued: false });
    await checks(GREEN);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(await nextMinute()).toMatchObject({ queued: true });
  });

  it('late and doubled events cost nothing more and hide nothing', async () => {
    const again = await push(NEXT, 2);
    await checks(RUNNING);
    await comment(2);
    expect(await pass()).toMatchObject({ looks: 0 });
    await approve(2);
    again(); // The push once more, after the approval of its commit.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await nextMinute()).toMatchObject({ queued: true });
  });

  it('an approved pull request stays so after a comment, without another look', async () => {
    await push(NEXT);
    await checks(RUNNING);
    await approve();
    expect(await nextMinute()).toMatchObject({ looks: 1, queued: true });
    await pulse(); // It names the time of the approval, which the look has seen.
    expect(await pass()).toMatchObject({ looks: 0, queued: true });
    await comment();
    await pulse();
    expect(await nextMinute()).toMatchObject({ looks: 0, queued: true });
    // The same without its event: then it is asked.
    pr.updatedAt = iso();
    await pulse();
    expect(await nextMinute()).toMatchObject({ looks: 1, queued: true });
  });

  it('an approval that comes while a look is on its way is not lost', async () => {
    await push(NEXT);
    await checks(RUNNING);
    pr.updatedAt = iso();
    await pulse(); // A change that no event explains, so it is asked.
    const early = answer();
    let arrive: (value: unknown) => void = () => undefined;
    look.mockImplementationOnce(() => new Promise((resolve) => { arrive = resolve; }));
    const asked = look.mock.calls.length;
    const slow = pass();
    // Before the look is asked there is nothing to answer, and the pass gets there by real work (PAN-7603).
    await eventually(() => expect(look.mock.calls.length).toBe(asked + 1), { advanceFakeTimers: false });
    await vi.advanceTimersByTimeAsync(5_000);
    await approve();
    await vi.advanceTimersByTimeAsync(30_000);
    arrive(early);
    expect(await slow).toMatchObject({ looks: 1, queued: false });
    await comment();
    await pulse();
    expect(await pass()).toMatchObject({ looks: 1, queued: true });
  });

  it('a pull request that is made ready is looked at in the next pass, and a draft is not', async () => {
    await push(NEXT);
    await checks(RUNNING);
    await approve();
    await change('pull_request', 'converted_to_draft', {}, 1, true);
    expect(await pass()).toMatchObject({ looks: 0, queued: false, reason: 'PR is a draft' });
    await change('pull_request', 'ready_for_review');
    expect(await pass()).toMatchObject({ looks: 1, queued: true });
  });

  it('a lost approval that a comment covers, after a look at the same commit, is found in the pass after the checks ended', async () => {
    await push(NEXT);
    await checks(RUNNING);
    pr.updatedAt = iso();
    await pulse(); // No event explains it, so there is a look before the approval.
    expect(await pass()).toMatchObject({ looks: 1, queued: false });
    await vi.advanceTimersByTimeAsync(MINUTE);
    reviews.push({ state: 'APPROVED', commit: NEXT });
    await comment();
    await checks(GREEN);
    await pulse();
    expect(await pass()).toMatchObject({ looks: 1, queued: true });
  });

  it('a finished pull request without an approval costs one look while nothing changes, and an approved one none', async () => {
    await push(NEXT);
    await checks(GREEN);
    await pulse();
    await pass();
    const before = look.mock.calls.length;
    for (let minute = 0; minute < 12; minute += 1) expect(await nextMinute()).toMatchObject({ queued: false });
    expect(look.mock.calls.length - before).toBe(0);
    await push('c'.repeat(40));
    await checks(RUNNING);
    await approve();
    expect(await nextMinute()).toMatchObject({ looks: 1, queued: true });
    await comment();
    await checks(GREEN);
    await pulse();
    expect(await nextMinute()).toMatchObject({ looks: 0 });
  });

  it('a label of the issue and the merge policy act in the next pass, without a look', async () => {
    await push(NEXT);
    await checks(RUNNING);
    await approve();
    expect(await nextMinute()).toMatchObject({ queued: true });
    labels = ['hold-for-uat'];
    expect(await nextMinute()).toMatchObject({ looks: 0, queued: false, reason: 'UAT is still required before merge' });
    labels = [];
    expect(await nextMinute()).toMatchObject({ looks: 0, queued: true });
    projectDefault = 'hold';
    expect(await nextMinute()).toMatchObject({ looks: 0, queued: false });
    labels = ['auto-merge'];
    expect(await nextMinute()).toMatchObject({ looks: 0, queued: true });
  });

  it('a conflict that ended acts in the next pass, without a look', async () => {
    await push(NEXT);
    await checks(RUNNING);
    await approve();
    expect(await nextMinute()).toMatchObject({ queued: true });
    pr.mergeable = false;
    await pulse();
    expect(await pass()).toMatchObject({ looks: 0, queued: false, reason: expect.stringContaining('conflicts') });
    pr.mergeable = true;
    await pulse();
    expect(await pass()).toMatchObject({ looks: 0, queued: true });
  });
});
