/** PAN-7597: a merged issue closes when its tests passed, whatever another check did. */
import { describe, expect, it } from 'vitest';

import type { IssuePullRequestData } from '../../overdeck/pull-requests.js';
import { checkTestsRow } from '../dod-gate.js';

const MERGED = '2026-12-27T11:59:36Z';
type Row = { name: string; status?: string; conclusion?: string; startedAt?: string; completedAt?: string };
const check = (name: string, conclusion = 'SUCCESS', completedAt = '2026-12-27T11:55:00Z', startedAt = '2026-12-27T11:47:00Z'): Row =>
  ({ name, status: 'COMPLETED', conclusion, startedAt, completedAt });
const running = (name: string): Row => ({ name, status: 'IN_PROGRESS', conclusion: '', startedAt: '2026-12-27T11:47:00Z', completedAt: '0001-01-01T00:00:00Z' });
const AFTER = '2026-12-27T12:29:25Z';

const row = async (rows: Row[], testsOnCi: boolean) => {
  const { status, observed } = await checkTestsRow('PAN-7562', {
    readPullRequest: () => ({ number: 7569, state: 'MERGED', mergedAt: MERGED, statusCheckRollup: rows }) as unknown as IssuePullRequestData,
    readVerification: () => null,
    testsOnCi: () => testsOnCi,
  });
  return { status, observed };
};

const tests = [check('test', 'SUCCESS', '2026-12-27T11:58:51Z'), check('test-shard (1/4)'), check('test-shard (2/4)')];
/** The checks of #7569 that matter: `wsl` hung and was cancelled half an hour after the merge. */
const wsl = check('wsl', 'CANCELLED', AFTER, '2026-12-27T11:54:25Z');

describe('a project whose tests run on CI', () => {
  it('passes on its test job, and names the check that is not part of it (PAN-7562)', async () => {
    expect(await row([check('lint'), ...tests, check('CodeRabbit', 'CANCELLED', AFTER), wsl], true)).toEqual({
      status: 'pass',
      observed: 'PR #7569 checks: test job passed; not part of the tests: wsl cancelled after 35 min (ended after the merge)',
    });
  });

  it('passes with a failed or running check beside the tests, and names it', async () => {
    expect(await row([...tests, check('lint', 'FAILURE'), running('windows (pwsh)')], true)).toEqual({
      status: 'pass',
      observed: 'PR #7569 checks: test job passed; not part of the tests: lint failure after 8 min, windows (pwsh) still running',
    });
  });

  it.each<[string, Row[], RegExp]>([
    ['failed', [tests[0]!, check('test-shard (3/4)', 'FAILURE')], /test job not green: test-shard \(3\/4\) failure/],
    ['failed after the merge', [check('test', 'FAILURE', AFTER)], /test job not green: test failure after 42 min \(ended after the merge\)/],
    ['was cancelled', [check('test', 'CANCELLED')], /test job not green: test cancelled/],
    ['still runs', [running('test')], /test job not finished: test still running/],
    ['was skipped', [check('test', 'SKIPPED')], /the test job was skipped/],
    ['is missing', [check('lint')], /no test job reported/],
  ])('misses when the test job %s, however green the rest is', async (_name, rows, reason) => {
    const result = await row([check('build'), ...rows], true);
    expect(result.status).toBe('miss');
    expect(result.observed).toMatch(reason);
  });
});

describe('any other project', () => {
  it('counts every check, and says which one failed', async () => {
    expect(await row([...tests, check('unit', 'FAILURE')], false)).toEqual({
      status: 'miss',
      observed: 'PR #7569 checks: 1 of 4 check(s) not green: unit failure after 8 min',
    });
  });

  it('is not held by a check that ended after the merge without a verdict, but by one that failed or was cancelled before', async () => {
    expect(await row([check('unit'), wsl], false)).toEqual({
      status: 'pass',
      observed: 'PR #7569 checks: all 1 check(s) green; not counted: wsl cancelled after 35 min (ended after the merge)',
    });
    expect((await row([check('unit'), check('wsl', 'CANCELLED')], false)).status).toBe('miss');
    expect((await row([check('unit'), check('wsl', 'FAILURE', AFTER)], false)).status).toBe('miss');
  });

  it('does not pass when nothing is left to count', async () => {
    expect((await row([wsl], false)).status).toBe('miss');
  });
});
