import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { runGh } = vi.hoisted(() => ({ runGh: vi.fn() }));
vi.mock('../../../../../lib/github-quota/run-gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/github-quota/run-gh.js')>()), runGh,
}));
vi.mock('../../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/projects.js')>()),
  listProjectsSync: () => [{ key: 'overdeck', config: { name: 'Overdeck', path: '/repo', github_repo: 'eltmon/overdeck' } }],
  listProjectsAsync: async () => [],
}));
vi.mock('../../../../../lib/activity-logger.js', () => ({ appendDomainEventAsync: vi.fn(async () => true) }));
vi.mock('../../tracker-config.js', () => ({ getGitHubConfig: () => null, webhookRepositoryRole: () => ({ code: false, tickets: false }) }));

import { handleCheckRun, handleCheckSuite } from '../../../../../lib/webhook-handlers.js';
import { githubStateChanges, repoChangeKey } from '../changes.js';
import { CI_CONFIRM_SPACING_MS, CI_HELD_REPAIR_MS, CI_IDLE_REPAIR_MS, CI_POLL_MS, resetCiReaderForTests } from '../ci-reader.js';
import { COMMIT_RING_SIZE, greenCommitsOf, readBranchRecord, recordCiCheck, recordCommitSuite, resetCommitRingForTests } from '../commit-ring.js';
import { ciWaitOutcome } from '../predicates.js';
import { setProjectCiReader } from '../project-ci-view.js';
import { ciInterestKey, ciJudgementOf, existingDataSource } from '../sources.js';

const REPO = 'eltmon/overdeck';
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const NOW = Date.parse('2026-12-19T17:00:00.000Z');
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const CI = '.github/workflows/ci.yml';
const GUARD = '.github/workflows/no-planning-on-main.yml';

interface Run { sha: string; id: number; path?: string; status?: string; conclusion?: string | null; created?: number; updated?: number }
const run = ({ sha, id, path = CI, status = 'completed', conclusion = null, created = -60_000, updated = created }: Run) => ({
  name: path === CI ? 'CI' : 'guard', path, head_sha: sha, check_suite_id: id, status, conclusion,
  html_url: `https://github.com/${REPO}/actions/runs/${id}`, created_at: at(created), updated_at: at(updated),
});

/** A fake Actions API: the CI workflow's runs, and every run of one commit. */
function fakeGh(runs: () => ReturnType<typeof run>[], options: { noCiWorkflow?: boolean } = {}) {
  return vi.fn(async (path: string) => {
    if (path.includes('/workflows/ci.yml/')) {
      if (options.noCiWorkflow) throw new Error('gh: Not Found (HTTP 404)');
      return { workflow_runs: runs().filter((candidate) => candidate.path === CI) };
    }
    const sha = /head_sha=([0-9a-f]+)/.exec(path)?.[1];
    return { workflow_runs: runs().filter((candidate) => !sha || candidate.head_sha === sha) };
  });
}

const source = (ghApi: ReturnType<typeof fakeGh>, covered = true) => existingDataSource({ ci: { ghApi, webhookCovered: async () => covered } });
const judge = async (from: ReturnType<typeof source>, sha: string) => {
  const view = await from.readCi(REPO, 'main', sha);
  const judgement = view && ciJudgementOf(view);
  return judgement ? ciWaitOutcome(judgement, Date.now()) : null;
};
const suiteEvent = (sha: string, id: number, conclusion: string, updated = 0) => handleCheckSuite({
  action: 'completed', repository: { full_name: REPO },
  check_suite: { id, status: 'completed', conclusion, head_branch: 'main', head_sha: sha, updated_at: at(updated), app: { slug: 'github-actions' }, pull_requests: [] },
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetCommitRingForTests();
  resetCiReaderForTests();
  setProjectCiReader(() => null);
  // `resolveCiHead` answers B: A is never the authoritative head.
  runGh.mockReset().mockResolvedValue({ stdout: JSON.stringify({ workflow_runs: [{ head_sha: B }] }) });
});
afterEach(() => { vi.useRealTimers(); });

describe('commit ring (PAN-6698 D-16)', () => {
  it('keeps the result of a commit that is no longer the CI head, while the read model holds the new head', async () => {
    const runs = [run({ sha: A, id: 1, status: 'in_progress' }), run({ sha: B, id: 2, status: 'queued', created: -10_000 })];
    setProjectCiReader(() => ({ projectKey: 'overdeck', repo: REPO, branch: 'main', headSha: B, suites: {}, updatedAt: at(0) }));
    const from = source(fakeGh(() => runs));
    expect(await judge(from, A)).toBeNull();

    await suiteEvent(A, 1, 'success');
    const view = await from.readCi(REPO, 'main', A);
    expect(view).toMatchObject({ headSha: B, sha: A, suites: [{ name: 'CI', status: 'completed', conclusion: 'success', isCi: true }] });
    expect(await judge(from, A)).toEqual({ outcome: 'success', reason: 'ci-success' });
  });

  it('an empty ring after a restart is not a result', async () => {
    const from = source(vi.fn(async () => { throw new Error('rate limited'); }));
    expect(await judge(from, A)).toBeNull();
    expect(await from.readCi(REPO, 'main', A)).toMatchObject({ suites: [], hasCiWorkflow: null, verdict: null });
  });

  it('a green guard suite is not CI success, before or after CI appears', async () => {
    let runs = [run({ sha: A, id: 9, path: GUARD, conclusion: 'success' })];
    const from = source(fakeGh(() => runs));
    await suiteEvent(A, 9, 'success');
    expect(await judge(from, A)).toBeNull();

    runs = [...runs, run({ sha: A, id: 1, status: 'queued' })];
    await vi.advanceTimersByTimeAsync(CI_POLL_MS);
    expect(await judge(from, A)).toBeNull();
    await suiteEvent(A, 1, 'success', CI_POLL_MS);
    expect(await judge(from, A)).toEqual({ outcome: 'success', reason: 'ci-success' });
  });

  it('a bookkeeping commit, which starts no CI run, never becomes the CI head', async () => {
    const runs = [run({ sha: A, id: 1, status: 'in_progress' }), run({ sha: B, id: 9, path: GUARD, conclusion: 'success', created: -1_000 })];
    const from = source(fakeGh(() => runs));
    expect(await judge(from, B)).toBeNull();
    expect((await from.readCi(REPO, 'main', B))?.headSha).toBe(A);
    expect(await judge(from, A)).toBeNull();
  });

  it('a cancelled run is superseded once a fresh read shows the newer head', async () => {
    let runs = [run({ sha: A, id: 1, status: 'queued' })];
    const ghApi = fakeGh(() => runs);
    const from = source(ghApi);
    expect(await judge(from, A)).toBeNull();

    await vi.advanceTimersByTimeAsync(CI_CONFIRM_SPACING_MS);
    runs = [run({ sha: A, id: 1, conclusion: 'cancelled', updated: 10_000 }), run({ sha: B, id: 2, status: 'queued', created: 10_000 })];
    await suiteEvent(A, 1, 'cancelled', 10_000);
    expect(await judge(from, A)).toEqual({ outcome: 'superseded', reason: 'ci-superseded', supersededBy: B });
  });

  it('the verdict is the newest decisive commit, not a running or cancelled head (PAN-6765)', async () => {
    const runs = [
      run({ sha: B, id: 3, status: 'in_progress', created: -1_000 }),
      run({ sha: 'c'.repeat(40), id: 2, conclusion: 'cancelled', created: -2_000 }),
      run({ sha: A, id: 1, conclusion: 'failure', created: -3_000 }),
      run({ sha: 'd'.repeat(40), id: 4, conclusion: 'success', created: -4_000 }),
    ];
    const view = await source(fakeGh(() => runs)).readCi(REPO, 'main');
    expect(view).toMatchObject({ headSha: B, sha: B, verdict: { sha: A, conclusion: 'failure', url: `https://github.com/${REPO}/actions/runs/1` } });
  });

  it('in a repository without a CI workflow, every suite counts once a read by commit lists them all', async () => {
    const runs = [run({ sha: A, id: 1, path: GUARD, conclusion: 'success' }), run({ sha: A, id: 2, path: '.github/workflows/build.yml', status: 'in_progress' })];
    const from = source(fakeGh(() => runs, { noCiWorkflow: true }));
    expect(await judge(from, A)).toBeNull();
    runs[1] = run({ sha: A, id: 2, path: '.github/workflows/build.yml', conclusion: 'success', updated: 1_000 });
    await vi.advanceTimersByTimeAsync(CI_IDLE_REPAIR_MS);
    expect(await judge(from, A)).toEqual({ outcome: 'success', reason: 'ci-success' });
  });

  it('an older delivery never replaces a newer one, and a started run marks its suite running', async () => {
    const statusOf = () => readBranchRecord(REPO, 'main')?.commits.get(A)?.suites.get('1')?.status;
    const started = (offset: number) => handleCheckRun({
      action: 'created', repository: { full_name: REPO },
      check_run: { name: 'test', status: 'in_progress', head_sha: A, started_at: at(offset), app: { slug: 'github-actions' }, check_suite: { id: 1, head_branch: 'main', head_sha: A } },
    });
    await started(0);
    expect(statusOf()).toBe('in_progress');
    await suiteEvent(A, 1, 'success', 60_000);
    await started(30_000);
    expect(statusOf()).toBe('completed');
    await started(90_000);
    expect(statusOf()).toBe('in_progress');
  });

  it('keeps the newest commits with CI even when bookkeeping commits outnumber them', () => {
    const sha = (prefix: string, n: number) => prefix + String(n).padStart(40 - prefix.length, '0');
    recordCiCheck(REPO, 'main', { hasCiWorkflow: true, at: NOW });
    for (let n = 0; n < COMMIT_RING_SIZE + 5; n += 1) {
      recordCommitSuite(REPO, 'main', sha('c', n), { id: `ci${n}`, workflowPath: CI, status: 'completed', conclusion: 'success', createdAt: at(n * 1_000) });
      for (let extra = 0; extra < 3; extra += 1) {
        recordCommitSuite(REPO, 'main', sha(`f${extra}f`, n), { id: `g${n}-${extra}`, workflowPath: GUARD, status: 'completed', conclusion: 'success', createdAt: at(n * 1_000 + 1 + extra) });
      }
    }
    const commits = readBranchRecord(REPO, 'main')!.commits;
    expect(commits.size).toBe(2 * COMMIT_RING_SIZE);
    expect(commits.has(sha('c', 4))).toBe(false);
    expect(commits.has(sha('c', 5))).toBe(true);
  });

  it('counts a CI run whose workflow path carries a ref (PAN-6867)', async () => {
    const from = source(fakeGh(() => [run({ sha: A, id: 1, path: `${CI}@main`, conclusion: 'success' })]));
    expect((await from.readCi(REPO, 'main', A))?.suites).toMatchObject([{ isCi: true }]);
  });

  it('wakes waits on a change and stays silent on a repeat', () => {
    const listener = vi.fn();
    githubStateChanges.on(repoChangeKey(REPO), listener);
    const suite = { id: '1', status: 'completed', conclusion: 'success', updatedAt: at(0) };
    recordCommitSuite(REPO, 'main', A, suite);
    recordCommitSuite(REPO, 'main', A, suite);
    expect(listener).toHaveBeenCalledTimes(1);
    githubStateChanges.off(repoChangeKey(REPO), listener);
  });
});

describe('greenCommitsOf (PAN-7036)', () => {
  const identifyCiWorkflow = () => recordCiCheck(REPO, 'main', { hasCiWorkflow: true, at: NOW });

  it.each([
    ['cancelled', { status: 'completed', conclusion: 'cancelled' }],
    ['running', { status: 'in_progress', conclusion: null }],
    ['red', { status: 'completed', conclusion: 'failure' }],
  ])('greenCommits lists every passed commit newest first behind a %s tip (PAN-7036)', (_label, tip) => {
    identifyCiWorkflow();
    const g1 = 'c'.repeat(40);
    const g2 = 'd'.repeat(40);
    const headSha = 'e'.repeat(40);
    recordCommitSuite(REPO, 'main', g1, { id: '1', workflowPath: CI, status: 'completed', conclusion: 'success', createdAt: at(-30_000) });
    recordCommitSuite(REPO, 'main', g2, { id: '2', workflowPath: CI, status: 'completed', conclusion: 'success', createdAt: at(-20_000) });
    recordCommitSuite(REPO, 'main', headSha, { id: '3', workflowPath: CI, createdAt: at(-10_000), ...tip });
    expect(greenCommitsOf(readBranchRecord(REPO, 'main'))).toEqual([g2, g1]);
  });

  it('greenCommits leaves out a commit whose newest CI run was cancelled or whose run was skipped (PAN-7036)', () => {
    identifyCiWorkflow();
    const cancelledSha = 'c'.repeat(40);
    recordCommitSuite(REPO, 'main', cancelledSha, { id: '1', workflowPath: CI, status: 'completed', conclusion: 'success', createdAt: at(-30_000) });
    recordCommitSuite(REPO, 'main', cancelledSha, { id: '2', workflowPath: CI, status: 'completed', conclusion: 'cancelled', createdAt: at(-30_000), updatedAt: at(-10_000) });
    const skippedSha = 'd'.repeat(40);
    recordCommitSuite(REPO, 'main', skippedSha, { id: '3', workflowPath: CI, status: 'completed', conclusion: 'skipped', createdAt: at(-20_000) });
    expect(greenCommitsOf(readBranchRecord(REPO, 'main'))).toEqual([]);
  });

  it('greenCommits is empty before a read identified the CI workflow, and without one (PAN-7036)', () => {
    const sha = 'c'.repeat(40);
    recordCommitSuite(REPO, 'main', sha, { id: '1', workflowPath: CI, status: 'completed', conclusion: 'success' });
    expect(greenCommitsOf(readBranchRecord(REPO, 'main'))).toEqual([]);

    recordCiCheck(REPO, 'main', { hasCiWorkflow: false, at: NOW });
    expect(greenCommitsOf(readBranchRecord(REPO, 'main'))).toEqual([]);
  });

  it('greenCommits lists a commit once after a restart whose refill returns two CI runs of it (PAN-7036)', () => {
    identifyCiWorkflow();
    const sha = 'c'.repeat(40);
    recordCommitSuite(REPO, 'main', sha, { id: '1', workflowPath: CI, status: 'completed', conclusion: 'success', createdAt: at(-10_000) });
    recordCommitSuite(REPO, 'main', sha, { id: '2', workflowPath: CI, status: 'completed', conclusion: 'success', createdAt: at(-10_000) });
    expect(greenCommitsOf(readBranchRecord(REPO, 'main'))).toEqual([sha]);
  });

  it('greenCommits drops a commit whose CI re-run failed (PAN-7036)', () => {
    identifyCiWorkflow();
    const sha = 'c'.repeat(40);
    recordCommitSuite(REPO, 'main', sha, { id: '1', workflowPath: CI, status: 'completed', conclusion: 'success', createdAt: at(-30_000) });
    recordCommitSuite(REPO, 'main', sha, { id: '2', workflowPath: CI, status: 'completed', conclusion: 'failure', createdAt: at(-30_000), updatedAt: at(-10_000) });
    expect(greenCommitsOf(readBranchRecord(REPO, 'main'))).toEqual([]);
  });
});

describe('the verdict with no wait held', () => {
  const green = run({ sha: A, id: 1, conclusion: 'success' });
  const red = run({ sha: B, id: 2, conclusion: 'failure', created: 60_000, updated: 120_000 });
  const verdictOf = async (from: ReturnType<typeof source>) => (await from.readCi(REPO, 'main'))?.verdict?.sha;

  it('follows a failed run as soon as its webhook arrives, with one read', async () => {
    let runs = [green];
    const ghApi = fakeGh(() => runs);
    const from = source(ghApi);
    expect(await verdictOf(from)).toBe(A);
    await vi.advanceTimersByTimeAsync(120_000);
    runs = [red, green];
    await suiteEvent(B, 2, 'failure', 120_000);
    expect(await from.readCi(REPO, 'main')).toMatchObject({ headSha: B, verdict: { sha: B, conclusion: 'failure' } });
    expect(ghApi).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(CI_POLL_MS);
    await from.readCi(REPO, 'main');
    expect(ghApi).toHaveBeenCalledTimes(2);
  });

  it('a guard suite that is not CI costs one read, not one per status read', async () => {
    const ghApi = fakeGh(() => [green]);
    const from = source(ghApi);
    await from.readCi(REPO, 'main');
    await vi.advanceTimersByTimeAsync(120_000);
    await suiteEvent(B, 9, 'success', 120_000);
    for (let n = 0; n < 5; n += 1) {
      expect(await verdictOf(from)).toBe(A);
      await vi.advanceTimersByTimeAsync(CI_CONFIRM_SPACING_MS);
    }
    expect(ghApi).toHaveBeenCalledTimes(2);
  });

  it('is at most a minute old when no webhook can be relied on', async () => {
    let runs = [green];
    const from = source(fakeGh(() => runs), false);
    expect(await verdictOf(from)).toBe(A);
    runs = [red, green];
    await vi.advanceTimersByTimeAsync(CI_POLL_MS);
    expect(await verdictOf(from)).toBe(B);
  });

  it('a failed repair read is tried again after a minute, not at the next repair', async () => {
    let runs = [green];
    let failing = false;
    const answer = fakeGh(() => runs);
    const ghApi = vi.fn(async (path: string) => {
      if (failing) throw new Error('HTTP 502');
      return answer(path);
    });
    const from = source(ghApi as typeof answer);
    expect(await verdictOf(from)).toBe(A);
    runs = [red, green];
    failing = true;
    await vi.advanceTimersByTimeAsync(CI_IDLE_REPAIR_MS);
    expect(await verdictOf(from)).toBe(A);
    failing = false;
    await vi.advanceTimersByTimeAsync(CI_POLL_MS);
    expect(await verdictOf(from)).toBe(B);
  });
});

describe('CI reads while a wait is held', () => {
  const held = async (covered: boolean, ms: number) => {
    const ghApi = fakeGh(() => [run({ sha: A, id: 1, status: 'in_progress' })]);
    const from = source(ghApi, covered);
    await from.readCi(REPO, 'main', A);
    const seeded = ghApi.mock.calls.length;
    const releases = [1, 2, 3].map(() => from.holdInterest(ciInterestKey(REPO, 'main', A)));
    await vi.advanceTimersByTimeAsync(ms);
    releases.forEach((release) => release());
    const reads = ghApi.mock.calls.length - seeded;
    await vi.advanceTimersByTimeAsync(CI_IDLE_REPAIR_MS);
    expect(ghApi.mock.calls.length - seeded).toBe(reads);
    return { seeded, reads };
  };

  it('three waits share one read a minute without webhooks', async () => {
    expect(await held(false, 5 * CI_POLL_MS)).toEqual({ seeded: 1, reads: 5 });
  });

  it('with webhooks and the CI suite identified, reads only to repair', async () => {
    expect(await held(true, CI_HELD_REPAIR_MS - CI_CONFIRM_SPACING_MS)).toEqual({ seeded: 1, reads: 0 });
  });
});
