/**
 * PAN-8021 WI-3: the state of an issue without a pull request, from the server's records and the local branches.
 * Real git and a real database, through the loader every route uses.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { commitFile, git, makeMarkerBin, makeRepo, type MarkerBin } from '../../../helpers/stays-local-repo.js';

// The registry's path is fixed when its module loads.
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/pan-8021-state-${process.pid}`;
  process.env.OVERDECK_HOME = dir;
  return dir;
});

import { appendLocalPipelineRecord } from '../../../../src/lib/cloister/local-pipeline-records.js';
import { appendReviewRunRecord } from '../../../../src/lib/cloister/review-run-records.js';
import { getDerivedIssueState, type IssueStateLoaderDeps } from '../../../../src/lib/overdeck/derived-issue-state.js';
import { closeOverdeckDatabase } from '../../../../src/lib/overdeck/infra.js';
import { invalidateProjectsConfigCache } from '../../../../src/lib/projects.js';

const ISSUE = 'ACME-1';
let root: string;
let repo: string;
let workspace: string;
let head: string;
let clock: number;

function policy(push_policy: 'never' | 'agent'): void {
  writeFileSync(join(home, 'projects.yaml'), JSON.stringify({ projects: { acme: { name: 'acme', path: repo, issue_prefix: 'ACME', push_policy } } }));
  invalidateProjectsConfigCache();
}

const tick = (): number => { clock += 1_000; vi.setSystemTime(clock); return clock; };
const record = (kind: 'requested' | 'verified' | 'merged', commit = head) =>
  appendLocalPipelineRecord({ issueId: ISSUE, kind, head: commit, targetBranch: 'main', recordedAt: tick() });
/** One review round of a commit, as the server records it. */
function review(verdict: 'APPROVED' | 'CHANGES_REQUESTED', commit = head): void {
  const runId = `agent-acme-1-review-${commit.slice(0, 8)}`;
  tick();
  appendReviewRunRecord({ issueId: ISSUE, runId, kind: 'dispatched', mode: 'quick', anchor: commit, source: 'review-dispatch' });
  tick();
  appendReviewRunRecord({ issueId: ISSUE, runId, kind: 'verdict', verdict, ...(verdict === 'APPROVED' ? { anchor: commit } : {}), source: 'verdict-route' });
}

const deps = (over: IssueStateLoaderDeps = {}): IssueStateLoaderDeps => ({
  panes: [], issue: { open: true, labels: [] } as never, readPr: async () => null, isDeftPipeline: async () => false, ...over,
});
const state = (over?: IssueStateLoaderDeps) => getDerivedIssueState(ISSUE, deps(over));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  clock = Date.now();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'local-state-')));
  repo = join(root, 'acme');
  workspace = join(repo, 'workspaces', 'feature-acme-1');
  mkdirSync(home, { recursive: true });
  policy('never');
  closeOverdeckDatabase();
  makeRepo(repo);
  commitFile(repo, 'shared.txt', 'base\n');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/acme-1', workspace, 'main');
  head = commitFile(workspace, 'a.txt', 'a\n');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  invalidateProjectsConfigCache();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe('a stays-local issue (PAN-8021)', () => {
  it('counts its commits against the local target, and says that it stays here', async () => {
    const before = await state();
    expect(before).toMatchObject({ staysLocal: true, branch: { name: 'feature/acme-1', aheadOfMain: 1, pushed: false } });
    expect(before.localReview).toBeUndefined();
    expect(before.pr).toBeUndefined();
    expect(before.state).not.toBe('in-review');
  });

  it('is in review from the request on, and ready when one commit is approved and verified (ac4)', async () => {
    record('requested');
    expect(await state()).toMatchObject({ state: 'in-review', localReview: { head, reviewState: 'review-requested', checks: 'pending', mergeable: null, merged: false } });
    review('APPROVED');
    expect(await state()).toMatchObject({ state: 'in-review', localReview: { reviewState: 'approved', blockedBy: expect.stringContaining('checks have not passed') } });
    record('verified');
    const ready = await state();
    expect(ready).toMatchObject({ state: 'ready', localReview: { head, reviewState: 'approved', checks: 'green', mergeable: true, merged: false } });
    expect(ready.localReview?.blockedBy).toBeUndefined();
  });

  it('goes back to in-review after a new commit, and says that the branch moved (ac4)', async () => {
    record('requested');
    review('APPROVED');
    record('verified');
    const moved = commitFile(workspace, 'b.txt', 'b\n');
    expect(await state()).toMatchObject({ state: 'in-review', localReview: { head: moved, blockedBy: expect.stringContaining('The branch moved') } });
    // The checks alone do not bring it back.
    record('verified', moved);
    expect((await state()).state).toBe('in-review');
    // Once its review is requested, there is nothing left to run.
    record('requested', moved);
    const { state: still, localReview } = await state();
    expect(still).toBe('in-review');
    expect(localReview?.blockedBy).toContain('was requested');
    expect(localReview?.blockedBy).not.toContain('pan done');
  });

  it('is not ready while the branch conflicts with the local target (ac4)', async () => {
    head = commitFile(workspace, 'shared.txt', 'branch\n');
    record('requested');
    review('APPROVED');
    record('verified');
    expect((await state()).state).toBe('ready');
    commitFile(repo, 'shared.txt', 'target\n');
    expect(await state()).toMatchObject({ state: 'in-review', localReview: { mergeable: false, blockedBy: expect.stringContaining('conflicts with main') } });
  });

  it('follows the newest round only (ac3)', async () => {
    record('requested');
    review('APPROVED');
    record('verified');
    head = commitFile(workspace, 'b.txt', 'b\n');
    record('requested');
    review('CHANGES_REQUESTED');
    record('verified');
    expect(await state()).toMatchObject({ state: 'changes-requested', localReview: { reviewState: 'changes-requested' } });
    record('requested');
    expect(await state()).toMatchObject({ state: 'in-review', localReview: { reviewState: 'review-requested' } });
    review('APPROVED');
    expect((await state()).state).toBe('ready');
  });

  it('is not moved by a verdict or a pass written into the workspace journal', async () => {
    record('requested');
    const { appendPipelineEntry } = await import('../../../../src/lib/cloister/pipeline-journal.js');
    appendPipelineEntry(workspace, { type: 'review.verdict', issueId: ISSUE, source: 'pan-specialists-done', data: { verdict: 'APPROVED', headSha: head, runId: 'x' } });
    expect((await state()).state).toBe('in-review');
  });

  it('is merged while the merged commit is in the target and the branch did not go on', async () => {
    record('requested');
    review('APPROVED');
    record('verified');
    git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', 'feature/acme-1');
    record('merged');
    expect(await state()).toMatchObject({ state: 'merged', localReview: { head, merged: true } });

    // The policy can change afterwards: it is merged all the same, and no longer called local.
    policy('agent');
    const later = await state();
    expect(later).toMatchObject({ state: 'merged', localReview: { merged: true } });
    expect(later.staysLocal).toBeUndefined();
    policy('never');

    // New work after it: the old rounds say nothing about it.
    commitFile(workspace, 'next.txt', 'next\n');
    const next = await state();
    expect(next.state).not.toBe('merged');
    expect(next.localReview).toBeUndefined();

    git(repo, 'worktree', 'remove', '--force', workspace);
    git(repo, 'branch', '-q', '-D', 'feature/acme-1');
    expect((await state()).state).toBe('merged');
  });

  it('is not merged when the target lost the merged commit', async () => {
    const before = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', 'feature/acme-1');
    record('merged');
    git(repo, 'update-ref', 'refs/heads/main', before);
    expect((await state()).state).not.toBe('merged');
  });
});

describe('every other issue (ac5)', () => {
  const countGit = (): MarkerBin => {
    const real = git(repo, '--exec-path');
    const bin = makeMarkerBin(join(root, 'bin'), { git: `exec '${join(real, 'git')}' "$@"` });
    vi.stubEnv('PATH', `${bin.dir}:${process.env.PATH}`);
    return bin;
  };
  const readBranch = async () => ({ name: 'feature/acme-1', aheadOfMain: 1, pushed: true });
  const pr = { url: 'https://github.com/o/r/pull/1', number: 1, reviewState: 'none', checks: 'green', mergeable: true, merged: false, headSha: 'a'.repeat(40) };

  it('keeps its pull request, gets no local facts and starts no git for them', async () => {
    const { loadPushFacts } = await import('../../../../src/lib/overdeck/derived-local-review.js');
    policy('agent');
    record('requested');
    const bin = countGit();
    expect(await loadPushFacts(ISSUE, workspace)).toEqual({});
    expect(bin.calls('git')).toEqual([]);

    const derived = await state({ readBranch, readPr: async () => pr as never, readPrOutsidePipeline: async () => undefined } as IssueStateLoaderDeps);
    expect(derived).toMatchObject({ state: 'in-review', pr: { number: 1 }, branch: { pushed: true } });
    expect(derived.staysLocal).toBeUndefined();
    expect(derived.localReview).toBeUndefined();
  });

  it('the counter does see the git of a stays-local issue', async () => {
    const { loadPushFacts } = await import('../../../../src/lib/overdeck/derived-local-review.js');
    const bin = countGit();
    await loadPushFacts(ISSUE, workspace);
    expect(bin.calls('git').length).toBeGreaterThan(0);
  });
});
