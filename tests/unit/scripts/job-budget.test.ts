import { describe, expect, it } from 'vitest';

import { jobTimes, table } from '../../../scripts/ci/job-budget.mjs';

const START = Date.parse('2026-12-24T03:00:00Z');
const job = (name: string, seconds: number, conclusion = 'success') => ({
  name,
  conclusion,
  started_at: new Date(START).toISOString(),
  completed_at: new Date(START + seconds * 1000).toISOString(),
});

describe('job-budget (PAN-7199)', () => {
  it('judges a job by its median, slowest first, so one slow runner is not over budget', () => {
    const runs = [
      [job('lint', 100), job('test-e2e-shard (1/4)', 500), job('bare-host-linux', 500)],
      [job('lint', 900), job('test-e2e-shard (1/4)', 510), job('bare-host-linux', 510)],
      [job('lint', 110), job('test-e2e-shard (1/4)', 520), job('bare-host-linux', 520)],
    ];

    const times = jobTimes(runs);

    expect(times.map((row) => [row.name, row.seconds])).toEqual([['test-e2e-shard (1/4)', 510], ['bare-host-linux', 510], ['lint', 110]]);
    expect(times.filter((row) => row.seconds > row.budget).map((row) => row.name)).toEqual(['test-e2e-shard (1/4)']);
    expect(table(times)).toContain('| test-e2e-shard (1/4) | 510 | 480 |');
  });

  it('leaves out skipped jobs', () => {
    expect(jobTimes([[job('bare-host-macos', 0, 'skipped')]])).toEqual([]);
  });
});
