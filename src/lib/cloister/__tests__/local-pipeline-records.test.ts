/** PAN-8021 WI-3: the server's own rows about a project that stays on this computer, and who writes them. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { commitFile, git, makeMarkerBin, makeRepo } from '../../../../tests/helpers/stays-local-repo.js';

// The registry's path is fixed when its module loads.
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/pan-8021-records-${process.pid}`;
  process.env.OVERDECK_HOME = dir;
  return dir;
});

// The supervisor keeps the commit a run started on; here `run` below does. `verify-stays-local-supervisor.test.ts` has the real one.
const worker = vi.hoisted(() => ({ startedOn: '' }));
vi.mock('../verification-worker-supervisor.js', async (original) => ({
  ...await original<object>(), readVerificationWorkerState: () => ({ headAnchor: worker.startedOn }),
}));

import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { invalidateProjectsConfigCache } from '../../projects.js';
import { appendLocalPipelineRecord, listLocalPipelineRecords, newestLocalMerge } from '../local-pipeline-records.js';
import { buildReviewContext } from '../review-context.js';
import { pullRequestLine } from '../review-pull-request-line.js';
import { resolveVerificationTestsModeDecision } from '../verification-tests-mode.js';
import type { VerificationRunnerOutcome } from '../verification-types.js';
import { recordLocalReviewRequest, verifyStaysLocal } from '../verify-stays-local.js';

const ISSUE = 'ACME-1';
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
let root: string;
let workspace: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'local-records-')));
  const repo = join(root, 'acme');
  workspace = join(repo, 'workspaces', 'feature-acme-1');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'projects.yaml'), JSON.stringify({ projects: { acme: { name: 'acme', path: repo, issue_prefix: 'ACME', push_policy: 'never' } } }));
  invalidateProjectsConfigCache();
  closeOverdeckDatabase();
  makeRepo(repo);
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/acme-1', workspace, 'main');
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  invalidateProjectsConfigCache();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe('local_pipeline_records', () => {
  it('keeps the rows of an issue in order and finds its newest merge', () => {
    expect(newestLocalMerge(listLocalPipelineRecords(ISSUE))).toBeNull();
    appendLocalPipelineRecord({ issueId: 'acme-1', kind: 'merged', head: A, targetBranch: 'main', mergeCommit: B });
    appendLocalPipelineRecord({ issueId: ISSUE, kind: 'merged', head: B, targetBranch: 'main' });
    appendLocalPipelineRecord({ issueId: ISSUE, kind: 'requested', head: A, targetBranch: 'main' });
    appendLocalPipelineRecord({ issueId: 'ACME-2', kind: 'merged', head: A, targetBranch: 'main' });
    const rows = listLocalPipelineRecords(ISSUE);
    expect(rows.map(({ kind, head, mergeCommit }) => [kind, head, mergeCommit])).toEqual([['merged', A, B], ['merged', B, null], ['requested', A, null]]);
    expect(newestLocalMerge(rows)?.head).toBe(B);
  });

  it('refuses a shortened commit', () => {
    expect(() => appendLocalPipelineRecord({ issueId: ISSUE, kind: 'verified', head: A.slice(0, 8), targetBranch: 'main' })).toThrow('not a full commit SHA');
  });
});

describe('verifyStaysLocal', () => {
  const kinds = () => listLocalPipelineRecords(ISSUE).map(({ kind, head }) => [kind, head]);
  const passed: VerificationRunnerOutcome = { outcome: 'passed' } as VerificationRunnerOutcome;
  const run = (verify: () => Promise<VerificationRunnerOutcome>) => verifyStaysLocal(ISSUE, workspace, () => {
    worker.startedOn = git(workspace, 'rev-parse', 'HEAD');
    return verify();
  });

  it('records the full commit of the request and of the pass', async () => {
    const head = commitFile(workspace, 'a.txt', 'a\n');
    await recordLocalReviewRequest(ISSUE, workspace);
    expect(await run(async () => passed)).toBe(passed);
    expect(kinds()).toEqual([['requested', head], ['verified', head]]);
  });

  it('records nothing for a run that did not pass', async () => {
    const failed = { outcome: 'failed', failedCheck: 'lint' } as VerificationRunnerOutcome;
    expect(await run(async () => failed)).toBe(failed);
    expect(kinds()).toEqual([]);
  });

  it('verifies again when the branch moved meanwhile, and records only the commit that stood still', async () => {
    let moved = '';
    const verify = vi.fn(async () => { if (!moved) moved = commitFile(workspace, 'late.txt', 'late\n'); return passed; });
    expect(await run(verify)).toBe(passed);
    expect(verify).toHaveBeenCalledTimes(2);
    expect(kinds()).toEqual([['verified', moved]]);
  });

  it('gives up without a record when the branch never stands still', async () => {
    let n = 0;
    const outcome = await run(async () => { commitFile(workspace, `${n}.txt`, `${n++}\n`); return passed; });
    expect(outcome).toMatchObject({ outcome: 'deferred', reason: expect.stringContaining('none of 3 verification runs') });
    expect(kinds()).toEqual([]);
  });
});

describe('where the tests of a stays-local project run', () => {
  it('is always here, also with verification.tests: ci', () => {
    const project = { path: root, github_repo: 'own/repo', verification: { tests: 'ci' as const } };
    expect(resolveVerificationTestsModeDecision(project).mode).toBe('ci');
    expect(resolveVerificationTestsModeDecision({ ...project, push_policy: 'never' })).toEqual({ mode: 'local', reason: 'push_policy: never' });
  });
});

describe('what the reviewer of a stays-local issue reads', () => {
  it('is the difference to the local target, and no pull request', async () => {
    // The remote is there, and nothing may ask it.
    const bin = makeMarkerBin(join(root, 'bin'), { gh: 'exit 1' });
    vi.stubEnv('PATH', `${bin.dir}:${process.env.PATH}`);
    git(workspace, 'remote', 'add', 'origin', 'marker::x');
    const base = git(workspace, 'rev-parse', 'HEAD');
    commitFile(workspace, 'a.txt', 'a\n');
    commitFile(workspace, 'b.txt', 'b\n');
    const manifest = await buildReviewContext({ runId: 'run-1', issueId: ISSUE, workspace, branch: 'feature/acme-1' });
    expect(git(workspace, 'merge-base', 'main', 'HEAD')).toBe(base);
    expect(manifest.changedFiles.map(({ path }) => path).sort()).toEqual(['a.txt', 'b.txt']);
    expect(manifest.codeRabbitFindings).toEqual([]);
    expect(manifest.authorReplies).toBeNull();
    expect(pullRequestLine(ISSUE, 'feature/acme-1')).toContain('Pull request: none; review git diff refs/heads/main...HEAD');
    expect(pullRequestLine('OTHER-1', 'feature/other-1')).toBe('PR: (resolve via: gh pr view feature/other-1 --json url)');
    expect([...bin.calls('gh'), ...bin.calls('git-remote-marker')]).toEqual([]);
    vi.unstubAllEnvs();
  });
});
