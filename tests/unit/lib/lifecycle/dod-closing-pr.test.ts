/**
 * PAN-5999: close-out of an issue whose fix shipped in another issue's merged
 * PR. The merge proof runs against real throwaway git repositories.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { applyFinishingMerge, readClosingPullRequest, type ClosingPullRequest, type ClosingPullRequestDeps, type ClosingPullRequestRef } from '../../../../src/lib/lifecycle/dod-closing-pr.js';
import { checkMergedRow, checkReviewRow, checkTestsRow, evaluateDodGate } from '../../../../src/lib/lifecycle/dod-gate.js';
import { BRANCH_ABSENT_MERGE_ERROR, dodRowResult } from '../../../../src/lib/lifecycle/dod.js';
import { PR_READ_PAUSE_MS } from '../../../../src/lib/lifecycle/dod-pr-read.js';
import { stepFailed, stepOk } from '../../../../src/lib/lifecycle/types.js';
import type { IssuePullRequestData } from '../../../../src/lib/overdeck/pull-requests.js';
import type { IssueBranchContainment } from '../../../../src/lib/pipeline-membership-gather.js';
import type { ResolvedProjectRepo } from '../../../../src/lib/project-repos.js';

const issueId = 'PAN-5963';
let root: string;
let clone: string;
let onMain: string;
let offMain: string;

function git(args: string[], cwd: string): string {
  return execFileSync('git', [
    '-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args,
  ], { cwd, encoding: 'utf8' }).trim();
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'overdeck-closing-pr-')));
  const origin = join(root, 'origin.git');
  clone = join(root, 'clone');
  git(['init', '--bare', '-q', '-b', 'main', origin], root);
  git(['clone', '-q', origin, clone], root);
  git(['commit', '-q', '--allow-empty', '-m', 'merged'], clone);
  onMain = git(['rev-parse', 'HEAD'], clone);
  git(['push', '-q', 'origin', 'HEAD:main'], clone);
  git(['commit', '-q', '--allow-empty', '-m', 'elsewhere'], clone);
  offMain = git(['rev-parse', 'HEAD'], clone);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const repoAt = (repoKey: string) => ({ repoKey, repoPath: clone, targetBranch: 'main', required: true }) as ResolvedProjectRepo;
const context = () => ({ issueId, projectPath: clone, github: { owner: 'eltmon', repo: 'overdeck', number: 5963 } });

function closer(number: number, overrides: Partial<ClosingPullRequestRef> = {}): ClosingPullRequestRef {
  return { number, state: 'MERGED', mergedAt: '2026-12-04T01:31:01Z', repository: { nameWithOwner: 'eltmon/overdeck' }, ...overrides };
}

function pullRequest(overrides: Partial<IssuePullRequestData> = {}): IssuePullRequestData {
  return {
    number: 5991, state: 'MERGED', mergedAt: '2026-12-04T01:31:01Z', mergeCommit: { oid: onMain },
    baseRefName: 'main', headRefName: 'feature/pan-5964', headRefOid: 'a'.repeat(40), isCrossRepository: false,
    reviewDecision: 'APPROVED', statusCheckRollup: [{ name: 'test', conclusion: 'SUCCESS' }],
    ...overrides,
  } as IssuePullRequestData;
}

function lookup(refs: ClosingPullRequestRef[], prs: IssuePullRequestData[], repos = [repoAt('overdeck')]): ClosingPullRequestDeps {
  return {
    listClosingPullRequests: vi.fn(async () => refs),
    fetchPullRequest: vi.fn(async (id, _repo, number) => ({ issueId: id, pr: prs.find(pr => pr.number === number) ?? null })),
    resolveRepos: () => repos,
  };
}

describe('readClosingPullRequest (PAN-5999)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('returns the merged same-repo PR that closes the issue, and names it', async () => {
    const found = await readClosingPullRequest(context(), lookup([closer(5991)], [pullRequest()]));

    expect(found.pr?.number).toBe(5991);
    expect(found.note).toBe('PR #5991 (feature/pan-5964) closes PAN-5963 by reference');
  });

  it.each([
    ['a fork PR', () => ({ isCrossRepository: true }), 'comes from another repository (a fork)'],
    ['a PR that does not say where its head lives', () => ({ isCrossRepository: undefined }), 'does not say whether'],
    ['a PR merged into another base', () => ({ baseRefName: 'release' }), 'was merged into release, not main'],
    ['a PR whose merge commit is not on the target', () => ({ mergeCommit: { oid: offMain } }), 'is not on origin/main'],
  ])('refuses %s', async (_name, overrides, reason) => {
    const found = await readClosingPullRequest(context(), lookup([closer(5991)], [pullRequest(overrides())]));

    expect(found.pr).toBeNull();
    expect(found.note).toContain('closing pull request refused');
    expect(found.note).toContain(reason);
  });

  it('ignores a closing PR in another repository and one that is not merged', async () => {
    const deps = lookup([closer(1, { repository: { nameWithOwner: 'other/overdeck' } }), closer(2, { state: 'CLOSED' })], []);

    await expect(readClosingPullRequest(context(), deps)).resolves.toEqual({ pr: null });
    expect(deps.fetchPullRequest).not.toHaveBeenCalled();
  });

  it('uses the newest proven PR when several close the issue', async () => {
    const refs = [closer(1, { mergedAt: '2026-12-01T00:00:00Z' }), closer(2, { mergedAt: '2026-12-02T00:00:00Z' }), closer(3, { mergedAt: '2026-12-03T00:00:00Z' })];
    const prs = [pullRequest({ number: 1 }), pullRequest({ number: 2 }), pullRequest({ number: 3, baseRefName: 'release' })];

    expect((await readClosingPullRequest(context(), lookup(refs, prs))).pr?.number).toBe(2);
  });

  it('never lets one PR stand for a polyrepo issue', async () => {
    const deps = lookup([closer(5991)], [pullRequest()], [repoAt('fe'), repoAt('api')]);

    await expect(readClosingPullRequest(context(), deps)).resolves.toEqual({ pr: null });
    expect(deps.listClosingPullRequests).not.toHaveBeenCalled();
  });

  it('reports a read that fails twice instead of "no PR"', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = { ...lookup([], []), listClosingPullRequests: vi.fn(async () => { throw new Error('gh timeout'); }) };

    const pending = readClosingPullRequest(context(), deps);
    await vi.advanceTimersByTimeAsync(PR_READ_PAUSE_MS);

    await expect(pending).resolves.toEqual({
      pr: null,
      readError: 'closing pull request read failed on the forge after 2 attempts: gh timeout',
    });
    expect(deps.listClosingPullRequests).toHaveBeenCalledTimes(2);
  });
});

describe('the Definition-of-Done gate with a closing PR (PAN-5999)', () => {
  const noStoredVerdict = { readPullRequest: async () => null, readVerification: async () => null };

  function gate(closing: ClosingPullRequest | Error, opts: { verified?: boolean; verifyError?: string; ownPr?: IssuePullRequestData | Error; containment?: () => Promise<IssueBranchContainment> } = {}) {
    const orThrow = <T>(value: T | Error): T => { if (value instanceof Error) throw value; return value; };
    const readClosing = vi.fn(async () => orThrow(closing));
    const mainVerify = vi.fn(async () => dodRowResult('main-verify', 'pass', 'green'));
    const verdictDeps = { ...noStoredVerdict, readPullRequest: async () => orThrow(opts.ownPr ?? null) };
    const evaluated = evaluateDodGate(context(), {}, {
      merged: ctx => checkMergedRow(ctx, {
        verifyMerged: async () => (opts.verified
          ? stepOk('close-out:verify-merged', ['All commits merged to main'])
          : stepFailed('close-out:verify-merged', opts.verifyError ?? BRANCH_ABSENT_MERGE_ERROR)),
        readPullRequest: async () => orThrow(opts.ownPr ?? {}),
        readClosingPullRequest: readClosing,
        readBranchContainment: opts.containment ?? (async () => ({ unmergedRefs: [], mergedWorkRefs: [], pointerRefs: [] })),
      }),
      review: (id, settlement, landing) => checkReviewRow(id, verdictDeps, settlement, landing),
      tests: (id, settlement, landing) => checkTestsRow(id, verdictDeps, settlement, landing),
      verification: async () => dodRowResult('verification', 'pass', 'ok'),
      postMerge: async () => dodRowResult('post-merge', 'pass', 'ok'),
      mainVerify,
      ship: async () => dodRowResult('ship', 'skip', 'ok'),
      deploy: async () => dodRowResult('deploy', 'pass', 'ok'),
      // Open on the tracker, so no row settles by tracker closure: the PR's own evidence must carry them.
      trackerClosed: async () => false,
      openEpic: async () => false,
      now: () => '2026-12-19T00:00:00Z',
    });
    return { evaluated, readClosing, mainVerify };
  }

  it('passes on the other issue\'s merged PR, its review, checks and merge commit', async () => {
    const closing = await readClosingPullRequest(context(), lookup([closer(5991)], [pullRequest()]));
    const { evaluated, mainVerify } = gate(closing);
    const result = await evaluated;

    expect(result).toMatchObject({ passed: true, misses: [] });
    expect(result.rows.find(row => row.id === 'review')).toMatchObject({
      status: 'pass', observed: 'PR #5991 (feature/pan-5964) closes PAN-5963 by reference; reviewDecision: APPROVED',
    });
    expect(result.rows.find(row => row.id === 'tests')).toMatchObject({ status: 'pass' });
    expect(result.rows.find(row => row.id === 'merged')?.observed).toContain('closes PAN-5963 by reference, merged at 2026-12-04T01:31:01Z');
    expect(mainVerify).toHaveBeenCalledWith(expect.anything(), onMain, null);
    // The rows are serialized for `pan close --json` and the dashboard: no whole PR in them.
    expect(result.rows.find(row => row.id === 'merged')).not.toHaveProperty('closing');
  });

  it('misses review, tests and merged when the only closing PR is refused', async () => {
    const closing = await readClosingPullRequest(context(), lookup([closer(5991)], [pullRequest({ isCrossRepository: true })]));
    const result = await gate(closing).evaluated;

    expect(result.misses).toEqual(['review', 'tests', 'merged']);
    expect(result.rows.find(row => row.id === 'merged')?.observed).toContain('comes from another repository (a fork)');
  });

  it('still misses the merged row when the issue\'s own branch holds unmerged work', async () => {
    const result = await gate({ pr: pullRequest(), note: 'closes' }, { verifyError: '2 unmerged commit(s) on feature/pan-5963.' }).evaluated;

    expect(result).toMatchObject({ passed: false, misses: ['merged'] });
  });

  it('does not let a red closing PR pass the tests row', async () => {
    const closing = { pr: pullRequest({ statusCheckRollup: [{ name: 'test', conclusion: 'FAILURE' }] }), note: 'closes' };

    expect((await gate(closing).evaluated).misses).toEqual(['tests']);
  });

  it('reports a failed closing lookup on the verdict rows', async () => {
    const result = await gate({ pr: null, readError: 'closing pull request read failed' }).evaluated;

    expect(result.misses).toEqual(['review', 'tests', 'merged']);
    expect(result.rows.find(row => row.id === 'review')?.observed).toBe('closing pull request read failed');
  });

  it('uses a later landing without a PR, not an older closing PR (PAN-6837)', async () => {
    const strike = 'overdeck:strike/pan-5963';
    const { evaluated, readClosing, mainVerify } = gate({ pr: pullRequest(), note: 'closes' }, {
      containment: async () => ({
        unmergedRefs: [], mergedWorkRefs: [strike], pointerRefs: [], mergedWorkHeads: [{ ref: strike, head: offMain }],
      }),
    });
    const result = await evaluated;

    expect(readClosing).not.toHaveBeenCalled();
    expect(result.rows.find(row => row.id === 'merged')).toMatchObject({ status: 'pass', evidence: 'branch-containment' });
    expect(result.rows.find(row => row.id === 'review')).toMatchObject({ status: 'miss', observed: expect.stringContaining('landed without a pull request') });
    expect(mainVerify).toHaveBeenCalledWith(expect.anything(), undefined, null);
  });

  it('uses no closing PR when branch containment cannot be read (PAN-6837)', async () => {
    const { evaluated, readClosing } = gate({ pr: pullRequest(), note: 'closes' }, {
      containment: async () => { throw new Error('git failed'); },
    });

    expect((await evaluated).misses).toEqual(['review', 'tests', 'merged']);
    expect(readClosing).not.toHaveBeenCalled();
  });

  it('misses the merged row of a verified branch with no PR when containment cannot be read (PAN-6841)', async () => {
    const { evaluated, readClosing } = gate({ pr: pullRequest(), note: 'closes' }, {
      verified: true, containment: async () => { throw new Error('git failed'); },
    });

    expect((await evaluated).rows.find(row => row.id === 'merged')).toMatchObject({
      status: 'miss', observed: expect.stringContaining('branch containment evidence unavailable: git failed'),
    });
    expect(readClosing).not.toHaveBeenCalled();
  });

  it.each([
    ['could not be read', new Error('gh timed out')],
    ['is open', pullRequest({ number: 7, state: 'OPEN' })],
  ])('keeps a verified merged row when containment cannot be read and the issue\'s own PR %s (PAN-6841)', async (_case, ownPr) => {
    const { evaluated } = gate({ pr: null }, { verified: true, ownPr, containment: async () => { throw new Error('git failed'); } });

    expect((await evaluated).rows.find(row => row.id === 'merged')).toMatchObject({ status: 'pass' });
  });

  it('records an unexpected closing-PR error in the rows instead of rejecting the gate (PAN-6841)', async () => {
    const result = await gate(new Error('projects.yaml is malformed')).evaluated;
    const observed = (id: string) => result.rows.find(row => row.id === id)?.observed;

    expect(result.misses).toEqual(['review', 'tests', 'merged']);
    expect(observed('merged')).toContain('closing pull request read failed: projects.yaml is malformed');
    // A failed read is never "no pull request found" (PAN-4821).
    expect(observed('review')).toBe('closing pull request read failed: projects.yaml is malformed');
    expect(observed('tests')).toBe('closing pull request read failed: projects.yaml is malformed');
  });

  it('never looks for a closing PR when the issue has its own', async () => {
    const { evaluated, readClosing } = gate({ pr: null }, { ownPr: pullRequest({ number: 7 }) });

    expect((await evaluated).passed).toBe(true);
    expect(readClosing).not.toHaveBeenCalled();
  });
});

describe('applyFinishingMerge (PAN-7265)', () => {
  const own = { status: 'pass', observed: 'PR #1 MERGED', mergedAt: '2026-12-24T05:00:00Z', mergeCommit: 'aaa' };
  const read = (finishingMerge: { mergedAt: string; mergeCommit?: string } | undefined, row = own) => {
    const merged = { ...row };
    applyFinishingMerge({ issueId: 'PAN-1', projectPath: '/repo', finishingMerge }, merged);
    return merged;
  };

  it('uses a later merge of a proven row, and nothing else', () => {
    const later = { mergedAt: '2026-12-24T06:00:00Z', mergeCommit: 'bbb' };
    expect(read(later)).toMatchObject({ ...later, observed: 'PR #1 MERGED; finished by a later merge at 2026-12-24T06:00:00Z' });
    expect(read(undefined)).toEqual(own);
    expect(read({ mergedAt: later.mergedAt })).toEqual(own);
    expect(read({ mergedAt: own.mergedAt, mergeCommit: 'aaa' })).toEqual(own);
    expect(read(later, { ...own, status: 'miss' })).toMatchObject({ mergeCommit: 'aaa' });
  });
});
