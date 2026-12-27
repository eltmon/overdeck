/** PAN-7593: which commits need no new review when a pull request is opened or leaves draft. */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));

import { saveAgentStateSync } from '../../agents.js';
import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { commitCoveredBy } from '../covered-commit.js';
import { verificationWorkerDir, writeEarlyReview } from '../early-review-admission.js';
import { appendPipelineEntry } from '../pipeline-journal.js';
import { appendReviewRunRecord } from '../review-run-records.js';

const ISSUE = 'PAN-7593';
const REVIEWER = 'agent-pan-7593-review';
const RUN = `${REVIEWER}-795262f4`;
const SENT = '2026-12-27T13:00:00.000Z';
let root: string;
let workspace: string;
let head8: string;
let alive: boolean;
let previousHome: string | undefined;

const verdict = (runId = RUN) => appendPipelineEntry(workspace, { type: 'review.verdict', issueId: ISSUE, source: 'pan-specialists-done', data: { runId, verdict: 'APPROVED' } });
const covered = (reviewState?: 'approved' | 'changes-requested' | 'none') =>
  commitCoveredBy(ISSUE, workspace, reviewState as never, { readRunHead8: async () => head8, isAlive: async () => ({ alive }) });

function reviewerSent(runId = RUN): void {
  appendReviewRunRecord({ issueId: ISSUE, runId, kind: 'dispatched', mode: 'quick', anchor: null, source: 'review-dispatch' });
  saveAgentStateSync({
    id: REVIEWER, issueId: ISSUE, workspace, harness: 'claude-code', role: 'review', status: 'running',
    startedAt: SENT, reviewRunId: runId, reviewDispatchedAt: SENT,
  } as never);
}
function report(at: string): void {
  const dir = join(workspace, '.pan', 'review', RUN);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'review.md'), 'APPROVED');
  utimesSync(join(dir, 'review.md'), new Date(at), new Date(at));
}
/** The review started beside a verification that ended like this; null while it runs. */
function verification(outcome: string | null): void {
  writeEarlyReview({ issueId: ISSUE, workspacePath: workspace, head: '795262f4b0ac' as never, runId: RUN, startedAt: SENT });
  const resultPath = join(verificationWorkerDir(ISSUE), 'result.json');
  if (outcome) writeFileSync(resultPath, JSON.stringify({ outcome }));
  writeFileSync(join(verificationWorkerDir(ISSUE), 'state.json'), JSON.stringify({ workspacePath: workspace, resultPath }));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'covered-commit-'));
  previousHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = join(root, 'home');
  workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  head8 = '795262f4';
  alive = true;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

describe('a commit with a verdict', () => {
  it.each(['approved', 'changes-requested'] as const)('is covered when the pull request carries it: %s', async (state) => {
    verdict();
    expect(await covered(state)).toBe('verdict');
  });

  it('is not covered when a new pull request for the same commit has no verdict', async () => {
    verdict();
    expect(await covered('none')).toBeNull();
    expect(await covered()).toBeNull();
  });

  it('does not cover a newer commit, although the pull request still shows the old verdict', async () => {
    verdict();
    head8 = '8e4f94ab';
    expect(await covered('changes-requested')).toBeNull();
  });
});

describe('a commit that is being reviewed', () => {
  it('is covered while its reviewer works, also when the review started beside its verification', async () => {
    reviewerSent();
    expect(await covered()).toBe('reviewer');
    verification('passed');
    expect(await covered()).toBe('reviewer');
  });

  it('is covered when only a report of an earlier review of the same commit is there', async () => {
    reviewerSent();
    report('2026-12-27T12:00:00Z');
    expect(await covered()).toBe('reviewer');
  });

  it('is not covered when the review ended without a recorded verdict (PAN-7428)', async () => {
    reviewerSent();
    report('2026-12-27T13:04:00Z');
    expect(await covered()).toBeNull();
  });

  it.each([['failed'], ['deferred'], [null]])('is not covered while its verification has not passed: %s', async (outcome) => {
    reviewerSent();
    verification(outcome);
    expect(await covered()).toBeNull();
  });

  it('is not covered when the reviewer is gone, or works on another commit', async () => {
    reviewerSent();
    alive = false;
    expect(await covered()).toBeNull();
    alive = true;
    reviewerSent(`${REVIEWER}-8e4f94ab`);
    expect(await covered()).toBeNull();
  });
});

it('covers nothing when the commit is not known, or the question fails', async () => {
  verdict();
  head8 = 'unknown';
  expect(await covered('approved')).toBeNull();
  expect(await commitCoveredBy(ISSUE, workspace, 'approved', { readRunHead8: async () => { throw new Error('git failed'); } })).toBeNull();
});
