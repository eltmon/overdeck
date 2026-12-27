/** PAN-7425: CodeRabbit cancels its check when the pull request merges. That is no verdict on the code. */
import { describe, expect, it } from 'vitest';

import { summarizeCheckRuns, type IssuePullRequestData } from '../../overdeck/pull-requests.js';
import { checksOutcome } from '../dod-checks-outcome.js';

const green = Array.from({ length: 25 }, (_, i) => ({ name: `job ${i}`, status: 'COMPLETED', conclusion: 'SUCCESS' }));
const skipped = Array.from({ length: 4 }, (_, i) => ({ name: `rare ${i}`, status: 'COMPLETED', conclusion: 'SKIPPED' }));
const rabbit = (conclusion: string) => ({ name: 'CodeRabbit', status: 'COMPLETED', conclusion });
const outcome = (rows: object[]) => checksOutcome({ statusCheckRollup: rows } as IssuePullRequestData);
const summary = (rows: Array<{ name: string; status: string; conclusion: string }>) =>
  summarizeCheckRuns(rows.map((row, id) => ({ id, name: row.name, status: row.status.toLowerCase(), conclusion: row.conclusion.toLowerCase() as 'success' })));

describe.each(['CANCELLED', 'FAILURE', 'TIMED_OUT'])('an advisory check that ended with %s', (conclusion) => {
  it('does not hold the close-out, and is no failure on the page', () => {
    const rows = [...green, ...skipped, rabbit(conclusion)];
    expect(outcome(rows)).toEqual({ state: 'green', detail: `all 29 check(s) green; not counted: CodeRabbit ${conclusion.toLowerCase().replaceAll('_', ' ')}` });
    expect(summary(rows)).toMatchObject({ total: 30, passed: 25, failed: 0, cancelled: 0, skipped: 5 });
  });

  it('does not hide a red check of the project', () => {
    const rows = [...green, { name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }, rabbit(conclusion)];
    expect(outcome(rows).state).toBe('red');
    expect(summary(rows).failed).toBe(1);
  });
});

it('one that passed counts as before, also as the only check', () => {
  expect(outcome([rabbit('SUCCESS')])).toEqual({ state: 'green', detail: 'all 1 check(s) green' });
});

it('a commit status of the same name counts as advisory too', () => {
  expect(outcome([...green, { context: 'CodeRabbit', state: 'ERROR' }]).state).toBe('green');
});
