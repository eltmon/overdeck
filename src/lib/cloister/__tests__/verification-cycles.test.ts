import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { writeVerificationArtifact } from '../verification-artifact.js';
import { isFinalVerificationAttempt, readCiTestFailureStreak } from '../verification-cycles.js';

let workspace: string;
let clock = Date.parse('2026-12-07T02:00:00.000Z');

/** Record a CI test-job result for `head8`, as ci-failure-feedback does. */
function ciRun(head8: string, outcome: 'failed' | 'passed', ciFailedChecks?: string[]): void {
  clock += 60_000;
  writeVerificationArtifact(workspace, 'PAN-1801', [
    { name: 'test', passed: outcome === 'passed', required: true, durationMs: 0, output: '' },
  ], { ranAt: new Date(clock).toISOString(), head8, via: 'ci', updateLatest: false, ...(ciFailedChecks ? { ciFailedChecks } : {}) });
}

/** The attempt number the CI test gate assigns a new red head failing on `current`. */
function attemptFor(current: string[]): number {
  return readCiTestFailureStreak(workspace, current).cycleCount + 1;
}

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'verification-cycles-'));
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe('readCiTestFailureStreak (PAN-6338)', () => {
  it('three red heads that each fail on a different check are progress, not a stuck agent', () => {
    // PR #6265: each head failed on different shards, and each was fixed.
    ciRun('a35fe560', 'failed', ['test-shard (3/4)', 'test-shard (4/4)']);
    ciRun('9a0e8906', 'failed', ['test-shard (2/4)']);

    const attempt = attemptFor(['test-e2e', 'test-shard (3/4)']);

    expect(attempt).toBe(1);
    expect(isFinalVerificationAttempt(attempt)).toBe(false);
  });

  it('the same check failing on three consecutive heads still exhausts the budget', () => {
    ciRun('aaaaaaaa', 'failed', ['test-shard (2/4)']);
    ciRun('bbbbbbbb', 'failed', ['test-shard (2/4)']);

    const attempt = attemptFor(['test-shard (2/4)']);

    expect(attempt).toBe(3);
    expect(isFinalVerificationAttempt(attempt)).toBe(true);
  });

  it('counts a head that shares one failing check with the current failure', () => {
    ciRun('aaaaaaaa', 'failed', ['test-shard (1/4)', 'test-shard (2/4)']);
    ciRun('bbbbbbbb', 'failed', ['test-shard (2/4)']);

    expect(attemptFor(['test-shard (2/4)', 'test-e2e'])).toBe(3);
  });

  it('stops at the first earlier head that failed on other checks', () => {
    ciRun('aaaaaaaa', 'failed', ['test-shard (2/4)']);
    ciRun('bbbbbbbb', 'failed', ['test-shard (3/4)']);
    ciRun('cccccccc', 'failed', ['test-shard (2/4)']);

    expect(attemptFor(['test-shard (2/4)'])).toBe(2);
  });

  it('treats a missing check list on either side as the same failure', () => {
    ciRun('aaaaaaaa', 'failed');
    ciRun('bbbbbbbb', 'failed', ['test-shard (3/4)']);

    expect(attemptFor(['test-shard (3/4)'])).toBe(3);
    expect(attemptFor([])).toBe(3);
    expect(readCiTestFailureStreak(workspace).cycleCount).toBe(2);
  });

  it('still resets on a green CI test job', () => {
    ciRun('aaaaaaaa', 'failed', ['test-shard (2/4)']);
    ciRun('bbbbbbbb', 'passed');
    ciRun('cccccccc', 'failed', ['test-shard (2/4)']);

    expect(attemptFor(['test-shard (2/4)'])).toBe(2);
  });
});
