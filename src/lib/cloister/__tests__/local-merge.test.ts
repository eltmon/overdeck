/**
 * PAN-8021 WI-4: the merge of a project that stays on this computer. Real repositories, a real registry and database;
 * only the work after the merge is replaced. `gh`, `glab` and the remote helper leave a trace when they start.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { commitFile, git, makeMarkerBin, makeRepo, type MarkerBin } from '../../../../tests/helpers/stays-local-repo.js';

// The registry's path is fixed when its module loads.
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/pan-8021-merge-${process.pid}`;
  process.env.OVERDECK_HOME = dir;
  return dir;
});
const mocks = vi.hoisted(() => ({ lifecycle: vi.fn() }));
vi.mock('../merge-agent.js', () => ({ postMergeLifecycle: mocks.lifecycle, syncMainIntoWorkspace: vi.fn() }));

import { triggerMerge } from '../../../dashboard/server/routes/workspaces/merge-ops.js';
import { getDerivedIssueState } from '../../overdeck/derived-issue-state.js';
import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { invalidateProjectsConfigCache } from '../../projects.js';
import { mergeStaysLocal } from '../local-merge.js';
import { appendLocalPipelineRecord, listLocalPipelineRecords } from '../local-pipeline-records.js';
import { verifyMergedBeforeLifecycle } from '../merge-verification.js';
import { readPipelineJournal } from '../pipeline-journal.js';
import { appendReviewRunRecord, markLegacyReviewImportDone } from '../review-run-records.js';

const ISSUE = 'ACME-1';
let root: string;
let repo: string;
let workspace: string;
let head: string;
let target: string;
let bin: MarkerBin;

function approve(commit = head): void {
  const runId = `agent-acme-1-review-${commit.slice(0, 8)}`;
  appendReviewRunRecord({ issueId: ISSUE, runId, kind: 'dispatched', mode: 'quick', anchor: commit, source: 'review-dispatch' });
  appendReviewRunRecord({ issueId: ISSUE, runId, kind: 'verdict', verdict: 'APPROVED', anchor: commit, source: 'verdict-route' });
}
const verified = (commit = head) => appendLocalPipelineRecord({ issueId: ISSUE, kind: 'verified', head: commit, targetBranch: 'main' });
const mergedRows = () => listLocalPipelineRecords(ISSUE).filter(({ kind }) => kind === 'merged');
const main = () => git(repo, 'rev-parse', 'refs/heads/main');
/** Every ref and every file of the main folder, to prove that a refusal changed nothing. */
const everything = () => [git(repo, 'for-each-ref'), git(repo, 'status', '--porcelain'), readFileSync(join(repo, 'shared.txt'), 'utf8')].join('\n');

async function expectRefusal(pattern: RegExp, options?: { expectedHead?: string }): Promise<string> {
  const before = everything();
  const result = await mergeStaysLocal(ISSUE, options);
  expect(result.kind).toBe('refused');
  const reason = result.kind === 'refused' ? result.reason : '';
  expect(reason).toMatch(pattern);
  expect(everything()).toBe(before);
  expect(mergedRows()).toEqual([]);
  return reason;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'local-merge-')));
  repo = join(root, 'acme');
  workspace = join(repo, 'workspaces', 'feature-acme-1');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'projects.yaml'), JSON.stringify({ projects: { acme: { name: 'acme', path: repo, issue_prefix: 'ACME', github_repo: 'own/acme', push_policy: 'never' } } }));
  invalidateProjectsConfigCache();
  closeOverdeckDatabase();
  markLegacyReviewImportDone();
  bin = makeMarkerBin(join(root, 'bin'), { gh: 'exit 1', glab: 'exit 1' });
  vi.stubEnv('PATH', `${bin.dir}:${process.env.PATH}`);
  makeRepo(repo, 'marker::x');
  commitFile(repo, '.gitignore', '.overdeck/\n');
  commitFile(repo, 'shared.txt', 'base\n');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/acme-1', workspace, 'main');
  head = commitFile(workspace, 'feature.txt', 'feature\n');
  target = commitFile(repo, 'later.txt', 'later\n');
  approve();
  verified();
  mocks.lifecycle.mockReset().mockResolvedValue(undefined);
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});

afterEach(() => {
  for (const program of ['gh', 'glab', 'git-remote-marker']) expect(bin.calls(program)).toEqual([]);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  invalidateProjectsConfigCache();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe('mergeStaysLocal (PAN-8021)', () => {
  it('makes a merge commit whose second parent is the reviewed commit, and moves the main folder (ac1, ac4)', async () => {
    const result = await mergeStaysLocal(ISSUE, { expectedHead: head });
    expect(result).toEqual({ kind: 'merged', head, mergeCommit: main(), targetBranch: 'main' });
    expect(git(repo, 'log', '-1', '--format=%P%n%s', 'main')).toBe(`${target} ${head}\nMerge ACME-1`);
    expect(mergedRows()).toEqual([expect.objectContaining({ head, mergeCommit: main(), targetBranch: 'main' })]);
    expect(git(repo, 'status', '--porcelain', '--untracked-files=no')).toBe('');
    expect(readFileSync(join(repo, 'feature.txt'), 'utf8')).toBe('feature\n');
    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(head);
    expect(await verifyMergedBeforeLifecycle(ISSUE, repo)).toMatchObject({ merged: true });
  });

  it('makes a merge commit also when the target did not move', async () => {
    git(repo, 'reset', '-q', '--hard', 'HEAD~1');
    expect((await mergeStaysLocal(ISSUE)).kind).toBe('merged');
    expect(git(repo, 'rev-parse', 'main^2')).toBe(head);
  });

  it('moves the branch alone when no folder has the target checked out (ac4)', async () => {
    git(repo, 'checkout', '-q', '-b', 'elsewhere');
    expect((await mergeStaysLocal(ISSUE)).kind).toBe('merged');
    expect(git(repo, 'rev-parse', 'main^2')).toBe(head);
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(target);
    expect(existsSync(join(repo, 'feature.txt'))).toBe(false);
  });

  it('moves the other folder that has the target checked out (ac4)', async () => {
    git(repo, 'checkout', '-q', '-b', 'elsewhere');
    const second = join(root, 'second');
    git(repo, 'worktree', 'add', '-q', second, 'main');
    expect((await mergeStaysLocal(ISSUE)).kind).toBe('merged');
    expect(readFileSync(join(second, 'feature.txt'), 'utf8')).toBe('feature\n');
    expect(git(second, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(repo, 'feature.txt'))).toBe(false);
  });

  it('refuses without a proven approval, for another commit, after a new one, and unverified (ac2)', async () => {
    await expectRefusal(/the review approved/, { expectedHead: target });
    const moved = commitFile(workspace, 'more.txt', 'more\n');
    await expectRefusal(new RegExp(`The branch moved: the review approved commit ${head.slice(0, 8)}, and feature/acme-1 is at ${moved.slice(0, 8)}`));
    head = moved;
    approve();
    await expectRefusal(/The checks have not passed for commit/);
    verified();
    appendReviewRunRecord({ issueId: ISSUE, runId: 'agent-acme-1-review-later', kind: 'dispatched', mode: 'quick', anchor: moved, source: 'review-dispatch' });
    await expectRefusal(/No review has approved ACME-1/);
  });

  it('refuses a conflict and names the file (ac2)', async () => {
    head = commitFile(workspace, 'shared.txt', 'branch\n');
    approve();
    verified();
    commitFile(repo, 'shared.txt', 'target\n');
    await expectRefusal(/feature\/acme-1 conflicts with main in shared\.txt\. Run pan sync-main ACME-1/);
  });

  it.each([
    ['a changed file', () => writeFileSync(join(repo, 'shared.txt'), 'mine\n'), /unsaved changes in shared\.txt/],
    ['a staged new file', () => { writeFileSync(join(repo, 'new.txt'), 'mine\n'); git(repo, 'add', 'new.txt'); }, /unsaved changes in new\.txt/],
    ['a file the merge does not touch', () => writeFileSync(join(repo, 'README.md'), 'mine\n'), /unsaved changes in README\.md/],
    ['an unfinished merge', () => { git(repo, 'branch', 'side', 'HEAD~1'); git(repo, 'merge', '-q', '--no-ff', '--no-commit', 'feature/acme-1'); }, /is in the middle of a merge/],
  ])('refuses with %s in the main folder, and names the folder (ac3)', async (_, prepare, pattern) => {
    prepare();
    expect(await expectRefusal(pattern)).toContain(repo);
  });

  it('refuses while the main folder rebases the target, which is on no branch then (ac3)', async () => {
    git(repo, 'branch', 'side', 'HEAD~1');
    git(repo, 'checkout', '-q', 'side');
    commitFile(repo, 'later.txt', 'other\n');
    git(repo, 'checkout', '-q', 'main');
    expect(() => git(repo, 'rebase', 'side')).toThrow();
    expect(git(repo, 'branch', '--show-current')).toBe('');
    expect(await expectRefusal(/is in the middle of a rebase/)).toContain(repo);
  });

  it('refuses with unsaved work in another folder of the target (ac3)', async () => {
    git(repo, 'checkout', '-q', '-b', 'elsewhere');
    const second = join(root, 'second');
    git(repo, 'worktree', 'add', '-q', second, 'main');
    writeFileSync(join(second, 'shared.txt'), 'mine\n');
    expect(await expectRefusal(/unsaved changes in shared\.txt/)).toContain(second);
  });

  it('merges beside an unrelated untracked file, and keeps one that the merge would overwrite (ac3)', async () => {
    writeFileSync(join(repo, 'feature.txt'), 'mine\n');
    await expectRefusal(/Git did not move main in .*feature\.txt/);
    expect(readFileSync(join(repo, 'feature.txt'), 'utf8')).toBe('mine\n');
    rmSync(join(repo, 'feature.txt'));
    writeFileSync(join(repo, 'note.txt'), 'mine\n');
    expect((await mergeStaysLocal(ISSUE)).kind).toBe('merged');
    expect(readFileSync(join(repo, 'note.txt'), 'utf8')).toBe('mine\n');
  });

  it('writes the missing record after a crash, and makes no second merge (ac5)', async () => {
    git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge ACME-1', 'feature/acme-1');
    const merge = main();
    expect(await mergeStaysLocal(ISSUE)).toEqual({ kind: 'merged', head, mergeCommit: merge, targetBranch: 'main' });
    expect(await mergeStaysLocal(ISSUE)).toEqual({ kind: 'merged', head, mergeCommit: merge, targetBranch: 'main' });
    expect(main()).toBe(merge);
    expect(mergedRows()).toHaveLength(1);
  });

  it('makes one merge for two calls at the same time', async () => {
    const results = await Promise.all([mergeStaysLocal(ISSUE), mergeStaysLocal(ISSUE)]);
    expect(results.map(({ kind }) => kind)).toEqual(['merged', 'merged']);
    expect(mergedRows()).toHaveLength(1);
    expect(git(repo, 'rev-list', '--merges', '--count', 'main')).toBe('1');
  });
});

describe('the Merge door', () => {
  const state = () => getDerivedIssueState(ISSUE, { panes: [], issue: { open: true, labels: [] } as never, isDeftPipeline: async () => false });

  it('merges, and runs the work after the merge', async () => {
    expect(await triggerMerge(ISSUE, { kind: 'normal', expectedHeadSha: head })).toMatchObject({ success: true, statusCode: 200, outcome: 'merged' });
    expect(mocks.lifecycle).toHaveBeenCalledWith(ISSUE, repo);
    expect((await state()).state).toBe('merged');
  });

  it('answers 409 and shows the refusal in Needs you, once in the journal (ac3)', async () => {
    writeFileSync(join(repo, 'shared.txt'), 'mine\n');
    for (let call = 0; call < 2; call += 1) {
      expect(await triggerMerge(ISSUE)).toMatchObject({ success: false, statusCode: 409, refused: true, error: expect.stringContaining('unsaved changes') });
    }
    expect(readPipelineJournal(workspace).filter(({ type }) => type === 'merge.failed')).toHaveLength(1);
    expect(mocks.lifecycle).not.toHaveBeenCalled();
    const derived = await state();
    expect(derived).toMatchObject({ state: 'ready', attention: 'needs-you', mergeRefusal: { text: expect.stringContaining(repo) } });
    expect(derived.mergeRefusal?.url).toBeUndefined();

    git(repo, 'checkout', '-q', '--', 'shared.txt');
    expect(await triggerMerge(ISSUE)).toMatchObject({ outcome: 'merged' });
    expect((await state()).attention).toBeUndefined();
  });

  it('still says that it is merged when the work after it fails', async () => {
    mocks.lifecycle.mockRejectedValue(new Error('no tracker'));
    expect(await triggerMerge(ISSUE)).toMatchObject({ success: true, outcome: 'merged', note: expect.stringContaining('no tracker') });
  });
});
