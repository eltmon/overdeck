import { describe, expect, it, vi } from 'vitest';

import { ciWaitOutcome, prWaitOutcome } from '../../../dashboard/server/services/github-wait/predicates.js';
import { toChecksState } from '../../overdeck/derived-issue-state.js';
import { CI_NEVER_STARTED_MS, isCiWorkflow, type CheckRow, type HeadRun, type HeadRuns } from '../checks-rule.js';
import { confirmedChecksState } from '../head-checks.js';
import { BEFORE_AGGREGATES, BEFORE_CI, CANCELLED_CI, CI_QUEUED, FINISHED_CI } from './check-rows.fixture.js';

const CI = '.github/workflows/ci.yml';
const PUSHED = Date.parse('2026-12-19T21:45:42Z');
const ciRun = (status: string, conclusion: string | null = null, id = 1): HeadRun => ({ id, workflow: CI, status, conclusion });
const head = (runs: HeadRun[], overrides: Partial<HeadRuns> = {}): HeadRuns => ({ runs, expects: 'ci', mergeable: true, nowMs: PUSHED + 1_000, ...overrides });

describe('toChecksState by the shared rule (PAN-6339)', () => {
  it.each([
    ['before GitHub created the CI run', BEFORE_CI, []],
    ['with one finished job and the CI run still queued', BEFORE_CI, [ciRun('queued')]],
    ['with the main jobs queued', CI_QUEUED, [ciRun('queued')]],
    ['between the last job and the aggregate that needs it', BEFORE_AGGREGATES, [ciRun('in_progress')]],
    ['after the run was cancelled', CANCELLED_CI, [ciRun('completed', 'cancelled')]],
  ])('is pending %s', (_when, rows, runs) => {
    expect(toChecksState(rows, head(runs))).toBe('pending');
  });

  it('is green once the CI run has finished', () => {
    expect(toChecksState(FINISHED_CI, head([ciRun('completed', 'success')]))).toBe('green');
  });

  it('a cancelled job with the rest green is pending, not red and not green', () => {
    const rows = FINISHED_CI.map((row) => (row.name === 'test-e2e' ? { ...row, conclusion: 'CANCELLED' } : row));
    expect(toChecksState(rows)).toBe('pending');
    expect(toChecksState(rows, head([ciRun('completed', 'success')]))).toBe('pending');
  });

  it('a job that really failed is red, also in a run that was cancelled afterwards', () => {
    const rows = CANCELLED_CI.map((row) => (row.name === 'test-shard (2/4)' ? { ...row, conclusion: 'FAILURE' } : row));
    expect(toChecksState(rows)).toBe('red');
    expect(toChecksState(rows, head([ciRun('completed', 'cancelled')]))).toBe('red');
  });

  it('reads an aggregate of an aggregate by the jobs at the bottom (PAN-7199)', () => {
    const rows = (shard: string): CheckRow[] => [
      { name: 'test-e2e-shard (1/4)', status: 'COMPLETED', conclusion: shard },
      { name: 'test-e2e', status: 'COMPLETED', conclusion: 'FAILURE' },
      { name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' },
    ];
    expect(toChecksState(rows('CANCELLED'))).toBe('pending');
    expect(toChecksState(rows('FAILURE'))).toBe('red');
  });

  it('a later run of the same commit replaces the cancelled one', () => {
    const rows = [...CANCELLED_CI, ...FINISHED_CI, { name: 'bare-host-linux-spawner-canary', startedAt: '2026-12-19T21:53:32Z', status: 'COMPLETED', conclusion: 'SKIPPED' }];
    expect(toChecksState(rows, head([ciRun('completed', 'cancelled', 1), ciRun('completed', 'success', 2)]))).toBe('green');
    expect(toChecksState(rows, head([ciRun('completed', 'success', 1), ciRun('completed', 'cancelled', 2)]))).toBe('pending');
  });

  it('gives up on a CI run that never starts after ten minutes, unless the PR conflicts', () => {
    const at = (age: number, overrides: Partial<HeadRuns> = {}) => toChecksState(BEFORE_CI, head([], { nowMs: PUSHED + age, ...overrides }));
    expect(at(CI_NEVER_STARTED_MS - 1)).toBe('pending');
    expect(at(CI_NEVER_STARTED_MS)).toBe('green');
    expect(at(CI_NEVER_STARTED_MS, { mergeable: false })).toBe('pending');
    expect(at(0, { expects: 'none' })).toBe('green');
    expect(at(0, { expects: 'any' })).toBe('pending');
  });

  it('knows the CI workflow by its file, with or without a ref (PAN-6867)', () => {
    expect([CI, `${CI}@main`, `${CI}@refs/pull/7/merge`].map(isCiWorkflow)).toEqual([true, true, true]);
    expect(['.github/workflows/guard.yml', '.github/workflows/guard.yml@x/ci.yml', '.github/workflows/not-ci.yml'].map(isCiWorkflow)).toEqual([false, false, false]);
    expect(toChecksState(FINISHED_CI, head([{ ...ciRun('completed', 'success'), workflow: `${CI}@main` }]))).toBe('green');
  });

  it('never turns a state the merge path read as red or pending into green', () => {
    // Without the head's runs, as the scheduler, strike review and boards call it.
    for (const rows of [CANCELLED_CI, CI_QUEUED, [...CANCELLED_CI, ...FINISHED_CI]]) expect(toChecksState(rows)).not.toBe('green');
  });
});

describe('a cancelled check of an optional workflow (PAN-8242)', () => {
  const TRIAL = '.github/workflows/windows-conversation.yml';
  const link = (run: number) => `https://github.com/eltmon/overdeck/actions/runs/${run}/job/9`;
  const row = (name: string, run: number, conclusion: string | null = 'SUCCESS'): CheckRow => ({
    name, detailsUrl: link(run), status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED', conclusion: conclusion ?? '',
  });
  const ci = [row('lint', 1), row('test', 1)];
  const runs = (trial: string | null, status = 'completed'): HeadRun[] => [ciRun('completed', 'success', 1), { id: 2, workflow: TRIAL, status, conclusion: trial }];

  it.each(['CANCELLED', 'STALE'])('beside green CI is green, with and without the runs of the head: %s', (conclusion) => {
    const rows = [...ci, row('installer', 2, conclusion)];
    expect(toChecksState(rows)).toBe('green');
    expect(toChecksState(rows, head(runs(conclusion.toLowerCase())))).toBe('green');
  });

  it('is left out by the check suite of a row too', () => {
    expect(toChecksState([{ name: 'test', suiteId: 1, status: 'completed', conclusion: 'success' }, { name: 'installer', suiteId: 2, status: 'completed', conclusion: 'cancelled' }])).toBe('green');
  });

  it('of the CI run itself still holds, also beside a green trial', () => {
    const rows = [row('lint', 1, 'CANCELLED'), row('test', 1), row('installer', 2)];
    expect(toChecksState(rows)).toBe('pending');
    expect(toChecksState([row('test', 1, 'CANCELLED'), row('installer', 2)])).toBe('pending');
  });

  it('does not hide a trial that failed or still runs', () => {
    expect(toChecksState([...ci, row('installer', 2, 'FAILURE')], head(runs('failure')))).toBe('red');
    expect(toChecksState([...ci, row('installer', 2, null)], head(runs(null, 'in_progress')))).toBe('pending');
    // The run is still going, and its rows so far were cancelled.
    expect(toChecksState([...ci, row('installer', 2, 'CANCELLED')], head(runs(null, 'in_progress')))).toBe('pending');
  });

  it.each<[string, CheckRow[]]>([
    ['the cancelled row names no run', [...ci, { name: 'installer', status: 'COMPLETED', conclusion: 'CANCELLED' }]],
    ['the test job names no run', [{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }, row('installer', 2, 'CANCELLED')]],
    ['the head has no test job', [row('lint', 1), row('installer', 2, 'CANCELLED')]],
  ])('counts as before when %s', (_why, rows) => {
    expect(toChecksState(rows)).toBe('pending');
  });
});

describe('the PR wait and the CI wait agree on one head (PAN-6339)', () => {
  it.each<[string, readonly CheckRow[], HeadRun[], string | undefined]>([
    ['queued', BEFORE_CI, [ciRun('queued')], undefined],
    ['running', BEFORE_AGGREGATES, [ciRun('in_progress')], undefined],
    ['cancelled', CANCELLED_CI, [ciRun('completed', 'cancelled')], undefined],
    ['passed', FINISHED_CI, [ciRun('completed', 'success')], 'success'],
    ['failed', FINISHED_CI.map((row) => (row.name === 'test' ? { ...row, conclusion: 'FAILURE' } : row)), [ciRun('completed', 'failure')], 'failure'],
  ])('%s', (_name, rows, runs, outcome) => {
    const checks = toChecksState(rows, head(runs));
    expect(prWaitOutcome('checks', { state: 'open', checks, reviewState: 'none', mergeable: true })?.outcome).toBe(outcome);
    const sha = 'a';
    expect(ciWaitOutcome({ sha, ciSuites: runs, firstSeenAt: PUSHED, head: { sha, firstSeenAt: PUSHED }, confirmed: true, hasCiWorkflow: true }, PUSHED)?.outcome).toBe(outcome);
  });
});

describe('confirmedChecksState (PAN-6339)', () => {
  const HEAD = { repository: 'eltmon/overdeck', number: 42, sha: 'f2130dd978', mergeable: true };
  /** GitHub's lists, 100 to a page, and the PR's current head. */
  const api = (runs: unknown[], workflows: unknown[], headNow = HEAD.sha) => vi.fn(async (path: string): Promise<unknown> => {
    if (path === 'repos/eltmon/overdeck/pulls/42') return { head: { sha: headNow } };
    const page = Number(new URLSearchParams(path.split('?')[1]).get('page') ?? 1);
    const slice = (list: unknown[]) => list.slice((page - 1) * 100, page * 100);
    return path.includes('/actions/runs?') ? { workflow_runs: slice(runs) } : { workflows: slice(workflows) };
  });

  it('reads GitHub only when the rows alone would pass', async () => {
    const ghApi = api([], []);
    expect(await confirmedChecksState(CI_QUEUED, HEAD, ghApi, PUSHED)).toBe('pending');
    expect(await confirmedChecksState(CANCELLED_CI, HEAD, ghApi, PUSHED)).toBe('pending');
    expect(await confirmedChecksState([{ status: 'COMPLETED', conclusion: 'FAILURE' }], HEAD, ghApi, PUSHED)).toBe('red');
    expect(ghApi).not.toHaveBeenCalled();
  });

  it('tells a CI run that is not there yet from a repository that has none', async () => {
    const guard = { id: 1, path: '.github/workflows/guard.yml', status: 'completed', conclusion: 'success' };
    const workflow = (path: string, state = 'active') => ({ path, state });
    expect(await confirmedChecksState(BEFORE_CI, HEAD, api([guard], [workflow(CI), workflow(guard.path)]), PUSHED)).toBe('pending');
    expect(await confirmedChecksState(BEFORE_CI, HEAD, api([guard], [workflow(guard.path)]), PUSHED)).toBe('green');
    expect(await confirmedChecksState(BEFORE_CI, HEAD, api([], [workflow('dynamic/pages/pages-build-deployment'), workflow(CI, 'disabled_manually')]), PUSHED)).toBe('green');
  });

  it('is pending when a push replaced the head while its runs were read (PAN-6867)', async () => {
    const passed = { id: 1, path: CI, status: 'completed', conclusion: 'success' };
    expect(await confirmedChecksState(FINISHED_CI, HEAD, api([passed], []), PUSHED)).toBe('green');
    expect(await confirmedChecksState(FINISHED_CI, HEAD, api([passed], [], 'a-new-head'), PUSHED)).toBe('pending');
  });

  it('reads every page of runs and workflows, and fails when one cannot be read (PAN-6867)', async () => {
    const guards = Array.from({ length: 100 }, (_, index) => ({ id: 1_000 - index, path: `.github/workflows/guard-${index}.yml`, status: 'completed', conclusion: 'success' }));
    const ci = { id: 1, path: CI, status: 'completed', conclusion: 'success' };
    const slow = { id: 2, path: '.github/workflows/slow.yml', status: 'in_progress', conclusion: null };
    expect(await confirmedChecksState(FINISHED_CI, HEAD, api([...guards.slice(1), ci, slow], []), PUSHED)).toBe('pending');

    const workflows = [...guards.map(({ path }) => ({ path, state: 'active' })), { path: CI, state: 'active' }];
    expect(await confirmedChecksState(BEFORE_CI, HEAD, api([guards[0]], workflows), PUSHED)).toBe('pending');

    const whole = api([...guards, ci], []);
    const brokenSecondPage = async (path: string) => {
      if (path.includes('page=2')) throw new Error('HTTP 502');
      return whole(path);
    };
    await expect(confirmedChecksState(FINISHED_CI, HEAD, brokenSecondPage, PUSHED)).rejects.toThrow('502');
  });

  it('never answers green without a head or a readable GitHub', async () => {
    expect(await confirmedChecksState(FINISHED_CI, { ...HEAD, sha: null }, api([], []), PUSHED)).toBe('pending');
    await expect(confirmedChecksState(FINISHED_CI, HEAD, async () => { throw new Error('HTTP 502'); }, PUSHED)).rejects.toThrow('502');
  });
});
