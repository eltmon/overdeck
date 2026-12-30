/**
 * PAN-8021 WI-6: the close-out of an issue that ends on this computer, judged by its records. Real git, registry and
 * database; the ticket is a fake tracker that keeps what it is told. `gh`, `glab` and the remote leave a trace when called.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { commitFile, git, makeMarkerBin, makeRepo, type MarkerBin } from '../../../../tests/helpers/stays-local-repo.js';

// The registry's path is fixed when its module loads.
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/pan-8021-dod-${process.pid}`;
  process.env.OVERDECK_HOME = dir;
  return dir;
});

import { appendLocalPipelineRecord } from '../../cloister/local-pipeline-records.js';
import { appendReviewRunRecord, markLegacyReviewImportDone } from '../../cloister/review-run-records.js';
import { commitsNotInLocalTarget, localLanding } from '../../overdeck/derived-local-review.js';
import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { invalidateProjectsConfigCache } from '../../projects.js';
import type { IssueTracker } from '../../tracker/interface.js';
import { closeIssue } from '../close-issue.js';
import { evaluateLocalDodGate, localCloseComment } from '../dod-local.js';
import type { DodGateResult, DodRowId } from '../dod.js';
import { verifyBranchMergedImpl } from '../verify-merged.js';

const ISSUE = 'ACME-1';
const MERGED_AT = Date.parse('2026-12-29T10:00:00Z');
let root: string;
let repo: string;
let workspace: string;
let head: string;
let mergeCommit: string;
let bin: MarkerBin;
const ctx = () => ({ issueId: ISSUE, projectPath: repo, projectName: 'acme' });

function configure(project: Record<string, unknown> = { push_policy: 'never' }): void {
  writeFileSync(join(home, 'projects.yaml'), JSON.stringify({ projects: { acme: { name: 'acme', path: repo, issue_prefix: 'ACME', github_repo: 'own/acme', ...project } } }));
  invalidateProjectsConfigCache();
}
function approve(commit = head): void {
  const runId = `agent-acme-1-review-${commit.slice(0, 8)}`;
  appendReviewRunRecord({ issueId: ISSUE, runId, kind: 'dispatched', mode: 'quick', anchor: commit, source: 'review-dispatch' });
  appendReviewRunRecord({ issueId: ISSUE, runId, kind: 'verdict', verdict: 'APPROVED', anchor: commit, source: 'verdict-route' });
}
function merge(): void {
  git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge ACME-1', 'feature/acme-1');
  mergeCommit = git(repo, 'rev-parse', 'main');
  appendLocalPipelineRecord({ issueId: ISSUE, kind: 'merged', head, targetBranch: 'main', mergeCommit });
}
async function gate(opts: { acceptedRows?: DodRowId[]; acceptedBy?: string } = {}, openEpic = false): Promise<DodGateResult> {
  return evaluateLocalDodGate(ctx(), (await localLanding(ISSUE))!, opts, {
    openEpic: async () => openEpic,
    postMerge: { readCanonicalState: async () => null, listAgents: async () => [] },
  });
}
const statusOf = (result: DodGateResult) => Object.fromEntries(result.rows.map(({ id, status }) => [id, status]));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: MERGED_AT });
  root = realpathSync(mkdtempSync(join(tmpdir(), 'dod-local-')));
  repo = join(root, 'acme');
  workspace = join(repo, 'workspaces', 'feature-acme-1');
  mkdirSync(home, { recursive: true });
  configure();
  closeOverdeckDatabase();
  markLegacyReviewImportDone();
  bin = makeMarkerBin(join(root, 'bin'), { gh: 'exit 1', glab: 'exit 1' });
  vi.stubEnv('PATH', `${bin.dir}:${process.env.PATH}`);
  makeRepo(repo, 'marker::x');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/acme-1', workspace, 'main');
  head = commitFile(workspace, 'feature.txt', 'feature\n');
  approve();
  appendLocalPipelineRecord({ issueId: ISSUE, kind: 'verified', head, targetBranch: 'main' });
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});

afterEach(() => {
  for (const program of ['gh', 'glab', 'git-remote-marker']) expect(bin.calls(program)).toEqual([]);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  invalidateProjectsConfigCache();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe('the Definition of Done of an issue that ends here (PAN-8021)', () => {
  it('passes from the records of the merged commit (ac1)', async () => {
    merge();
    const result = await gate();
    expect(result.passed).toBe(true);
    expect(statusOf(result)).toEqual({
      review: 'pass', tests: 'pass', verification: 'pass', merged: 'pass', 'post-merge': 'pass', 'main-verify': 'skip', ship: 'skip', deploy: 'skip',
    });
  });

  it('misses the merged row when the merged commit left the local target (ac1)', async () => {
    merge();
    git(repo, 'update-ref', 'refs/heads/main', 'main~1');
    const result = await gate();
    expect(result.passed).toBe(false);
    expect(result.misses).toContain('merged');
    expect((await localLanding(ISSUE))!.merged).toBe(false);
  });

  it('misses the rows whose records are about another commit', async () => {
    head = commitFile(workspace, 'later.txt', 'later\n');
    merge();
    expect((await gate()).misses).toEqual(['review', 'tests', 'verification']);
  });

  it('misses the merged row without a record, and for an open epic', async () => {
    expect((await gate()).misses).toEqual(expect.arrayContaining(['review', 'merged']));
    merge();
    expect((await gate({}, true)).misses).toEqual(['merged']);
  });

  it('keeps the accept flags and their limits', async () => {
    head = commitFile(workspace, 'later.txt', 'later\n');
    merge();
    const accepted = await gate({ acceptedRows: ['review', 'tests', 'verification'], acceptedBy: 'operator' });
    expect(accepted).toMatchObject({ passed: true, accepted: ['review', 'tests', 'verification'] });
    await expect(gate({ acceptedRows: ['teardown'], acceptedBy: 'operator' })).rejects.toThrow('cannot be accepted');
    expect(localCloseComment(accepted)).toBe('Done. The change was merged.');
  });
});

describe('what the ticket is told (PAN-8021, ac3)', () => {
  const write = vi.fn((_id: string, _text: unknown) => Effect.void);
  const tracker = { name: 'fake', getIssue: () => Effect.succeed({ labels: [] }), updateIssue: write, transitionIssue: write, addComment: write } as unknown as IssueTracker;

  it('names no path, branch, commit or link', async () => {
    merge();
    const passed = await gate();
    expect(localCloseComment(passed)).toBe('Done. The change was reviewed and merged.');
    write.mockClear();
    await Effect.runPromise(closeIssue(ctx(), { tracker, comment: localCloseComment(passed), applyLabel: false }));
    expect(write.mock.calls).toEqual([[ISSUE, 'closed'], [ISSUE, 'Done. The change was reviewed and merged.']]);
  });

  it('writes nothing where the tracker owns the status', async () => {
    configure({ push_policy: 'never', status_owner: 'tracker', tracker: 'linear' });
    merge();
    write.mockClear();
    await Effect.runPromise(closeIssue(ctx(), { tracker, comment: 'Done.', applyLabel: true }));
    expect(write).not.toHaveBeenCalled();
  });
});

describe('the merge check of the folder and the branch (PAN-8021)', () => {
  const check = (requireBranchCovered: boolean) => verifyBranchMergedImpl(ctx(), { requireBranchCovered });

  it('counts every commit of the branch, not only the merged one (ac2)', async () => {
    merge();
    expect(await check(true)).toMatchObject({ success: true });
    commitFile(workspace, 'after.txt', 'after\n');
    expect(await check(true)).toMatchObject({ success: false, error: expect.stringContaining('commits that are not in the local branch main') });
    expect(await commitsNotInLocalTarget(ISSUE)).not.toBeNull();
  });

  it('does not take an idle branch for a merge', async () => {
    git(workspace, 'reset', '-q', '--hard', 'main');
    expect(await check(true)).toMatchObject({ success: true });
    expect(await check(false)).toMatchObject({ success: false });
  });

  it('still answers from the record after the policy changed, until the branch goes on (ac5)', async () => {
    merge();
    configure({});
    expect(await localLanding(ISSUE)).toMatchObject({ merged: true });
    expect((await gate()).passed).toBe(true);
    expect(await check(true)).toMatchObject({ success: true });
    commitFile(workspace, 'after.txt', 'after\n');
    expect(await localLanding(ISSUE)).toBeNull();
  });
});
