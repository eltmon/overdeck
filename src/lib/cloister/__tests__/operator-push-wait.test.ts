/**
 * PAN-7128 WI-11: the operator-push wait is derived from the pipeline journal.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { appendPipelineEntry, type PipelineJournalEntry, type PipelineJournalEntryType } from '../pipeline-journal.js';
import { deriveOperatorPushWait, operatorPushCommand, operatorPushFix, readOperatorPushWait, type OperatorPushRepo } from '../operator-push-wait.js';

const ISSUE = 'PAN-7';

function repo(repoKey: string, extra: Partial<OperatorPushRepo> = {}): OperatorPushRepo {
  return {
    repoKey,
    dir: `/ws/${repoKey}`,
    branch: 'feature/pan-7',
    targetBranch: 'main',
    head: `${repoKey}-head`,
    remoteTip: null,
    commitCount: 2,
    commits: [{ sha: `${repoKey}-head`, subject: 'feat: x' }],
    planFiles: [],
    ...extra,
  };
}

let clock = 0;
function entry(type: PipelineJournalEntryType, data?: Record<string, unknown>): PipelineJournalEntry {
  clock += 1;
  return { at: `2026-12-23T00:00:${String(clock).padStart(2, '0')}Z`, type, issueId: ISSUE, ...(data ? { data } : {}) };
}

describe('deriveOperatorPushWait (PAN-7128)', () => {
  it('returns null with no push request', () => {
    expect(deriveOperatorPushWait([entry('verification.started')])).toBeNull();
  });

  it('keeps status push with the repository not yet observed (ac1)', () => {
    const wait = deriveOperatorPushWait([
      entry('operator.push-requested', { repos: [repo('fe'), repo('api')] }),
      entry('operator.push-observed', { repos: [{ repoKey: 'fe', remoteTip: 'abc', aligned: true }] }),
    ]);
    expect(wait?.status).toBe('push');
    expect(wait?.repos.map((r) => r.repoKey)).toEqual(['api']);
  });

  it('turns into a pull-request wait once every repository is observed, closed by a later review request (ac2)', () => {
    const entries = [
      entry('operator.push-requested', { repos: [repo('fe')] }),
      entry('operator.push-observed', { repos: [{ repoKey: 'fe', remoteTip: 'abc', aligned: true }] }),
    ];
    expect(deriveOperatorPushWait(entries)).toMatchObject({ status: 'pull-request', repos: [] });
    expect(deriveOperatorPushWait([...entries, entry('review.requested')])).toBeNull();
  });

  it('keeps a push wait open across a review request (ac3)', () => {
    const wait = deriveOperatorPushWait([entry('operator.push-requested', { repos: [repo('fe')] }), entry('review.requested')]);
    expect(wait?.status).toBe('push');
  });

  it('answers nothing-to-push for a request with no repositories (ac4)', () => {
    expect(deriveOperatorPushWait([entry('operator.push-requested', { repos: [] })])).toMatchObject({ status: 'nothing-to-push', repos: [] });
  });

  it('replaces an older request with the newer one after review feedback (ac5)', () => {
    const wait = deriveOperatorPushWait([
      entry('operator.push-requested', { repos: [repo('fe')] }),
      entry('operator.push-observed', { repos: [{ repoKey: 'fe' }] }),
      entry('review.requested'),
      entry('review.verdict', { verdict: 'changes-requested' }),
      entry('operator.push-requested', { repos: [repo('fe', { head: 'second-head' })] }),
    ]);
    expect(wait?.status).toBe('push');
    expect(wait?.repos.map((r) => r.head)).toEqual(['second-head']);
  });

  it('closes any wait on merge.completed', () => {
    expect(deriveOperatorPushWait([entry('operator.push-requested', { repos: [repo('fe')] }), entry('merge.completed')])).toBeNull();
  });

  it('drops a malformed repository from a request', () => {
    const wait = deriveOperatorPushWait([entry('operator.push-requested', { repos: [{ repoKey: 'fe' }, repo('api')] })]);
    expect(wait?.repos.map((r) => r.repoKey)).toEqual(['api']);
  });
});

describe('readOperatorPushWait (PAN-7128)', () => {
  it('reads the wait from the workspace journal, and null from a workspace without one', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'operator-push-wait-'));
    try {
      expect(readOperatorPushWait(workspace)).toBeNull();
      appendPipelineEntry(workspace, { type: 'operator.push-requested', issueId: ISSUE, data: { repos: [repo('fe')] } });
      expect(readOperatorPushWait(workspace)?.status).toBe('push');
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe('operatorPushFix (PAN-7128)', () => {
  it('leases the push on the remote tip pan done saw, so a later push to the branch is never overwritten', () => {
    expect(operatorPushCommand(repo('fe', { remoteTip: 'tip123' })))
      .toBe('git -C /ws/fe push --force-with-lease=feature/pan-7:tip123 origin HEAD:feature/pan-7');
  });

  it('tells the operator what to push and which plan files to leave out', () => {
    const text = operatorPushFix(ISSUE, { status: 'push', at: 'x', repos: [repo('fe', { planFiles: ['.pan/specs/a.json', '.pan/continues/PAN-7.xbrief.json'] })] });
    // No branch on origin yet: the lease expects none, so a branch someone created since is not overwritten.
    expect(text).toBe(
      'Ready, waiting for your push: 2 commit(s) on feature/pan-7 in /ws/fe. Squash them if you want, then run git -C /ws/fe push --force-with-lease=feature/pan-7: origin HEAD:feature/pan-7 '
        + 'and open the pull request. Overdeck links it and starts the review.\n'
        + 'Leave these Overdeck files out of your commit: .pan/specs/a.json, .pan/continues/PAN-7.xbrief.json.',
    );
  });

  it('asks for the pull request after the push, and names the commitless close', () => {
    expect(operatorPushFix(ISSUE, { status: 'pull-request', at: 'x', repos: [] }))
      .toBe('Your push of feature/pan-7 arrived. Open the pull request; Overdeck links it and starts the review.');
    expect(operatorPushFix(ISSUE, { status: 'nothing-to-push', at: 'x', repos: [] }))
      .toBe('Every item is closed with evidence and there is nothing to push. Read the results in pan task show, then close the issue.');
  });
});
