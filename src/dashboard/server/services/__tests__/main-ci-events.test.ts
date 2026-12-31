/**
 * PAN-7576: the runs of main have one list. The state reader fills it behind the real service; the real watch of main and
 * the real fill of the projects' CI state look at it. Every request of the last two is counted.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { runGh, committed } = vi.hoisted(() => ({ runGh: vi.fn(), committed: new Map<string, string>() }));
vi.mock('../../event-store.js', () => ({ getEventStore: () => ({ emitOnly: vi.fn(), subscribe: () => () => undefined }) }));
vi.mock('../system-health-service.js', () => ({ isWebhookRelayRunningInLastSample: () => true }));
vi.mock('../../../../lib/overdeck/pull-request-watches.js', () => ({ listPullRequestWatches: async () => [] }));
vi.mock('../../../../lib/ci/project-ci-observation.js', () => ({ resolveProjectForRepo: () => ({ projectKey: 'r', repo: 'o/r', branch: 'main' }) }));
vi.mock('../../../../lib/github-quota/github-rest.js', () => ({
  githubRest: () => { throw new Error('the test injects it'); },
  commitEtags: (entries: Array<{ etagKey: string; etag: string }>) => entries.forEach(({ etagKey, etag }) => committed.set(etagKey, etag)),
  forgetEtags: (keys: string[]) => keys.forEach((key) => committed.delete(key)),
}));
vi.mock('../../../../lib/github-quota/run-gh.js', () => ({ runGh }));
vi.mock('../../../../lib/boot-gates.js', () => ({ isPeerDashboardProcess: () => false }));
vi.mock('../../../../lib/shutdown/drain-record.js', () => ({ isShutdownDrainingSync: () => false }));
vi.mock('../../../../lib/activity-logger.js', () => ({ appendDomainEventAsync: vi.fn(), clearStaleActivity: vi.fn(), emitActivityEntryOncePortable: vi.fn() }));

import { flushLedgerWrites } from '../../../../lib/github-quota/ledger.js';
import { resetMainRunsForTests } from '../../../../lib/ci/main-runs.js';
import { resetCheckPlansForTests, setCheckPlans } from '../../../../lib/github-state/check-plans.js';
import { SimulatedGitHub, type SimulatedRepository, type SimulatedRun } from '../../../../lib/github-state/__tests__/simulated-github.js';
import { noteGitHubWebhook } from '../../../../lib/github-state/active.js';
import { gitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { resetBreakersForTests } from '../../../../lib/network/breaker.js';
import { resetNetworkCallsForTests } from '../../../../lib/network/network-call.js';
import { createProjectCiFillState, fillAllProjectCi } from '../../../../lib/overdeck/project-ci-fill.js';
import { liveRing, pushedSuites, resetCommitRingForTests } from '../github-wait/commit-ring.js';
import { githubStateSource } from '../github-wait/sources.js';
import { startGitHubStateService, type GitHubStateServiceDeps } from '../github-state-service.js';
import { _resetRedMainForTests, redMainHold, runRedMainTick, type RedMainTickDeps } from '../red-main.js';

const MINUTE = 60_000;
const [OLD, NEW] = ['a'.repeat(40), 'b'.repeat(40)];
const project = { key: 'r', path: '/repos/r', repo: 'o/r', ticketsRepo: 'o/r', branch: 'main', role: 'act' as const, filesIssues: false };
const iso = () => new Date(Date.now()).toISOString();

let home: string;
let github: SimulatedGitHub;
let main: SimulatedRepository;
let stop: () => void;
let fillState: ReturnType<typeof createProjectCiFillState>;
const announce = vi.fn(async (): Promise<'new'> => 'new');
const append = vi.fn(async (_event: { payload: unknown }) => true);
const previousHome = process.env.OVERDECK_HOME;

function run(sha: string, status: string, conclusion: string | null, workflow = 'ci'): SimulatedRun {
  const id = (sha === OLD ? 100 : 200) + (workflow === 'ci' ? 1 : 2);
  return { id, check_suite_id: id, head_sha: sha, path: `.github/workflows/${workflow}.yml`, name: workflow, status, conclusion, run_attempt: 1, html_url: `https://github.com/o/r/actions/runs/${id}`, created_at: iso(), updated_at: iso() };
}
/** What GitHub knows of a commit of main from now on. */
function onGitHub(sha: string, ...runs: SimulatedRun[]): void {
  main.runs = [...runs, ...(main.runs ?? []).filter((old) => old.head_sha !== sha)];
  const running = runs.some(({ status }) => status !== 'completed');
  main.head = { sha, rollup: running ? 'PENDING' : runs.some(({ conclusion }) => conclusion === 'failure') ? 'FAILURE' : 'SUCCESS' };
}
const settle = () => vi.advanceTimersByTimeAsync(1_000);
const pushed = async (sha: string) => { noteGitHubWebhook('push', { repository: { full_name: 'O/R' }, ref: 'refs/heads/main', after: sha } as never); await settle(); };
const told = async (one: SimulatedRun, times = 1) => {
  for (let time = 0; time < times; time += 1) noteGitHubWebhook('workflow_run', { action: one.status, repository: { full_name: 'O/R' }, workflow_run: { ...one, event: 'push', head_branch: 'main' } } as never);
  await settle();
};
const pulse = async () => { void gitHubLocalState()!.refresh(); await vi.advanceTimersByTimeAsync(35_000); };

/** How many requests `work` sent, apart from those of the service. */
async function asks(work: () => Promise<unknown>): Promise<number> {
  const before = runGh.mock.calls.length;
  await work();
  return runGh.mock.calls.length - before;
}
const watch = () => runRedMainTick({
  projects: () => [project], repairs: async () => [], failedTests: async () => [], merges: async () => [], announce, repeat: async () => true, clear: async () => true, tell: async () => true,
  rerunFailedJobs: async () => undefined, recordFlaky: async () => 'written', localLog: async () => [],
} as RedMainTickDeps);
const fill = () => fillAllProjectCi({ projects: [{ key: 'r', config: { name: 'R', path: '/repos/r', github_repo: 'o/r' } as never }], state: fillState, append: append as never, suitesFromEvents: pushedSuites });
const saidRed = () => announce.mock.calls.length > 0;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'main-ci-'));
  process.env.OVERDECK_HOME = home;
  vi.useFakeTimers({ now: Date.parse('2026-12-27T12:00:00Z') });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  committed.clear();
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  resetMainRunsForTests();
  resetCommitRingForTests();
  _resetRedMainForTests();
  fillState = createProjectCiFillState();
  announce.mockClear();
  append.mockClear();
  runGh.mockReset().mockImplementation(async (args: string[]) => {
    const path = args.find((arg) => arg.startsWith('repos/'))!;
    if (path.includes('/attempts/')) return { stdout: JSON.stringify({ conclusion: 'failure' }), stderr: '' };
    return { stdout: JSON.stringify(github.answerRest('o/r', path)!.body), stderr: '' };
  });
  github = new SimulatedGitHub(committed);
  main = github.add('o/r', { prs: [{ number: 7 }] });
  onGitHub(OLD, run(OLD, 'completed', 'success'));
  // An agent works in the project (PAN-7683).
  setCheckPlans(new Map([['o/r', { kind: 'work', reason: 'agent', everyMs: 15 * MINUTE }]]), 24 * 60 * MINUTE);
  stop = startGitHubStateService({ isPeerDashboard: false }, {
    graphql: github.graphql, rest: github.rest as unknown as NonNullable<GitHubStateServiceDeps['rest']>, readMode: async () => 'serve', readSaved: async () => ({}), writeSaved: async () => undefined,
    listRepositories: async () => ['O/R'], coversRepo: async () => true, attended: async () => true, relayRunning: () => true,
  });
  await settle();
  await Promise.all([githubStateSource().readCi('o/r', 'main'), settle()]);
  await vi.advanceTimersByTimeAsync(10_000);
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

describe('the runs of main', () => {
  it('the watch takes the list that the state reader read after the start, and a merge reads GitHub', async () => {
    await vi.advanceTimersByTimeAsync(50_000);
    expect(await asks(watch)).toBe(0);
    expect(await asks(() => redMainHold('PAN-1', 7, { project: () => project }))).toBeGreaterThan(0);
  });

  it('a list that is older than two minutes is no first answer after a start', async () => {
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(await asks(watch)).toBe(1);
  });

  it('a red is read before anybody hears of it, and so is its end', async () => {
    onGitHub(NEW, run(NEW, 'completed', 'failure'));
    await pushed(NEW);
    await told(run(NEW, 'completed', 'failure'));
    await pulse();
    expect(await asks(watch)).toBeGreaterThan(0);
    expect(saidRed()).toBe(true);
    onGitHub(NEW, { ...run(NEW, 'completed', 'success'), run_attempt: 2 });
    await told({ ...run(NEW, 'completed', 'success'), run_attempt: 2 });
    await pulse();
    expect(await asks(watch)).toBeGreaterThan(0);
  });

  it('the end of a red is read again although the state reader has a list that says green', async () => {
    const failedTwice = { ...run(NEW, 'completed', 'failure'), run_attempt: 2 }; // It failed twice, so it is not run again.
    onGitHub(NEW, failedTwice);
    await pulse();
    await watch();
    expect(await asks(watch)).toBe(0);
    await vi.advanceTimersByTimeAsync(MINUTE);
    const listed = github.restPaths().length;
    onGitHub(NEW, { ...run(NEW, 'completed', 'success'), run_attempt: 3 });
    await pulse();
    expect(github.restPaths().length).toBeGreaterThan(listed); // The state reader read the list.
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await asks(watch)).toBe(1);
    expect(await asks(watch)).toBe(0);
  });

  it('a lost failure shows with the pulse', async () => {
    expect(await asks(watch)).toBe(0);
    onGitHub(NEW, run(NEW, 'completed', 'failure'));
    await pulse();
    expect(await asks(watch)).toBeGreaterThan(0);
    expect(saidRed()).toBe(true);
  });

  it('late and doubled events hide no failure', async () => {
    expect(await asks(watch)).toBe(0);
    onGitHub(NEW, run(NEW, 'completed', 'failure'));
    await pushed(NEW);
    await told(run(NEW, 'completed', 'failure'), 2);
    await told({ ...run(NEW, 'in_progress', null), updated_at: '2026-12-27T12:00:01Z' }); // Sent before the end, and late.
    await pulse();
    expect(await asks(watch)).toBeGreaterThan(0);
    expect(saidRed()).toBe(true);
  });

  it('late and doubled events of a green run cost one read at most', async () => {
    expect(await asks(watch)).toBe(0);
    onGitHub(NEW, run(NEW, 'completed', 'success'));
    await pushed(NEW);
    await told(run(NEW, 'completed', 'success'), 2);
    await told({ ...run(NEW, 'in_progress', null), updated_at: '2026-12-27T12:00:01Z' });
    await pulse();
    expect(await asks(watch)).toBeLessThanOrEqual(1);
    await told(run(NEW, 'completed', 'success'));
    for (let minute = 0; minute < 4; minute += 1) {
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(await asks(watch)).toBe(0);
    }
    expect(saidRed()).toBe(false);
  });
});

describe('the CI state of a project', () => {
  const suites = () => Object.keys((append.mock.calls.at(-1)![0].payload as { suites: object }).suites);

  it('comes from the events when the push came as one and the pulse agrees', async () => {
    const [ci, other] = [run(NEW, 'completed', 'success'), run(NEW, 'completed', 'success', 'guard')];
    onGitHub(NEW, ci, other);
    await pushed(NEW);
    await told(ci);
    await told(other);
    await pulse();
    expect(await asks(fill)).toBe(0);
    expect(append.mock.calls.at(-1)![0].payload).toMatchObject({ projectKey: 'r', repo: 'o/r', branch: 'main', headSha: NEW });
    expect(suites()).toEqual(['201', '202']);
  });

  it('is right when the end of a run was lost: the pulse shows it, and the state reader reads the list', async () => {
    onGitHub(NEW, run(NEW, 'completed', 'failure'));
    await pushed(NEW);
    await told(run(NEW, 'in_progress', null));
    await pulse();
    await fill();
    expect(append.mock.calls.at(-1)![0].payload).toMatchObject({ headSha: NEW, suites: { 201: { status: 'completed', conclusion: 'failure' } } });
  });

  it.each([
    ['the push was lost', async (ci: SimulatedRun) => { await told(ci); }],
    ['events may be missing', async (ci: SimulatedRun) => { await pushed(NEW); await told(ci); for (const record of liveRing.values()) for (const commit of record.commits.values()) delete commit.pushed; }],
  ])('is read when %s', async (_what, events) => {
    const ci = run(NEW, 'completed', 'success');
    onGitHub(NEW, ci);
    await events(ci);
    await pulse();
    expect(await asks(fill)).toBeGreaterThan(0);
    expect(suites()).toEqual(['201']);
  });
});
