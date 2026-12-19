/**
 * PAN-6339: `gh pr view --json statusCheckRollup` rows of real pushes to
 * eltmon/overdeck, in the order a watcher meets them. The first four follow
 * run 50543675642 (f2130dd978); the last is run 50539694943 (9f39137111),
 * which a newer push cancelled.
 */
import type { CheckRow } from '../checks-rule.js';

const job = (name: string, startedAt: string, conclusion: string | null = 'SUCCESS', status = 'COMPLETED'): CheckRow => ({
  name, startedAt: `2026-12-19T${startedAt}Z`, status, conclusion: conclusion ?? '',
});
const queued = (name: string): CheckRow => ({ name, startedAt: '0001-01-01T00:00:00Z', status: 'QUEUED', conclusion: '' });
const status = (context: string, startedAt: string, state = 'SUCCESS'): CheckRow => ({ context, startedAt: `2026-12-19T${startedAt}Z`, state });

/** 21:45:42: an app's skipped check. GitHub has not created the CI run. */
export const BEFORE_CI: readonly CheckRow[] = [job('Mintlify Deployment', '21:45:42', 'SKIPPED')];

const FIRST_JOBS = [
  'build (22)', 'bare-host-changes', 'lint-group (core)', 'lint-group (effect)', 'lint-group (skills)', 'lint-group (state)',
  'Prompt change trailer gate', 'test-shard (1/4)', 'test-shard (2/4)', 'test-shard (3/4)', 'test-shard (4/4)', 'test-frontend',
  'test-e2e', 'test-browser', 'mobile-android', 'integrations', 'Non-blocking flake lane', 'Clean install + server smoke test',
];

/** 21:45:44: the CI run exists and its first jobs are queued. */
export const CI_QUEUED: readonly CheckRow[] = [...BEFORE_CI, ...FIRST_JOBS.map(queued)];

/** Every job created so far has passed; GitHub has yet to create `test`, which needs them. */
export const BEFORE_AGGREGATES: readonly CheckRow[] = [
  ...BEFORE_CI, ...FIRST_JOBS.map((name) => job(name, '21:45:50')), job('bare-host-macos-known-bad', '21:46:15', 'SKIPPED'),
  job('bare-host-linux', '21:53:38'), job('bare-host-macos', '21:53:34'), job('lint', '21:53:48'), status('CodeRabbit', '21:45:49'),
];

/** 22:01:20: the run is over. */
export const FINISHED_CI: readonly CheckRow[] = [...BEFORE_AGGREGATES, job('test', '21:59:45')];

/** A cancelled run: its `if: always()` aggregates `lint` and `test` conclude FAILURE. */
export const CANCELLED_CI: readonly CheckRow[] = [
  job('build (22)', '21:06:57', 'CANCELLED'), job('bare-host-changes', '21:06:56'),
  job('lint-group (core)', '21:06:57', 'CANCELLED'), job('lint-group (effect)', '21:06:57', 'CANCELLED'),
  job('lint-group (skills)', '21:06:57'), job('lint-group (state)', '21:06:56'), job('Prompt change trailer gate', '21:06:57'),
  job('test-shard (1/4)', '21:06:57', 'CANCELLED'), job('test-shard (2/4)', '21:07:09', 'CANCELLED'),
  job('test-shard (3/4)', '21:06:59', 'CANCELLED'), job('test-shard (4/4)', '21:06:57', 'CANCELLED'),
  job('test-frontend', '21:06:56', 'CANCELLED'), job('test-e2e', '21:06:56', 'CANCELLED'), job('test-browser', '21:06:57'),
  job('mobile-android', '21:06:58'), job('integrations', '21:06:56'), job('Non-blocking flake lane', '21:06:57', 'CANCELLED'),
  job('Clean install + server smoke test', '21:07:08'), job('bare-host-linux', '21:12:45', 'CANCELLED'),
  job('bare-host-linux-spawner-canary', '21:12:45', 'CANCELLED'), job('bare-host-macos', '21:12:45', 'CANCELLED'),
  job('bare-host-macos-known-bad', '21:07:13', 'SKIPPED'), job('lint', '21:12:50', 'FAILURE'), job('test', '21:12:52', 'FAILURE'),
  job('Mintlify Deployment', '21:06:05', 'SKIPPED'), status('overdeck/test', '21:06:10'),
];
