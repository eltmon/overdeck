/**
 * PAN-8021 WI-2: from the first commit to `pan done` in a project with `push_policy: never` and no remote.
 * Real git, a real registry; only the tracker, the dashboard request and the process exit are replaced.
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { commitFile, git, makeMarkerBin, makeRepo } from '../../../../tests/helpers/stays-local-repo.js';

// The registry's path is fixed when its module loads.
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/pan-8021-done-${process.pid}`;
  process.env.OVERDECK_HOME = dir;
  return dir;
});
const mocks = vi.hoisted(() => ({ exitCodes: [] as number[], runGh: vi.fn(), requestReview: vi.fn() }));
vi.mock('../done-open-questions.js', () => ({ openQuestionNotice: async () => null })); // PAN-8361: no test asks a real dashboard.
vi.mock('../../exit.js', () => ({ exitCli: async (code: number) => { mocks.exitCodes.push(code); } }));
vi.mock('../request-review.js', () => ({ requestReviewViaDashboard: mocks.requestReview }));
vi.mock('../../../lib/github-quota/run-gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/github-quota/run-gh.js')>()),
  runGh: mocks.runGh,
}));
vi.mock('../../../lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/tracker-utils.js')>()),
  resolveTrackerType: () => 'github',
  resolveGitHubIssue: () => ({ isGitHub: true, owner: 'own', repo: 'tickets', number: 1 }),
}));

import { evaluatePlanIntegrityGate } from '../../../lib/cloister/plan-integrity-run.js';
import { syncMainIntoWorkspace } from '../../../lib/cloister/merge-agent.js';
import { readPipelineJournal } from '../../../lib/cloister/pipeline-journal.js';
import { resolveTrustedWorkspaceRepoRoots } from '../../../lib/git/trusted-git-env.js';
import { invalidateProjectsConfigCache } from '../../../lib/projects.js';
import { runTestRequirementCheck } from '../../../lib/work/test-requirement-gate.js';
import { writeLocalPlanSpec } from '../../../lib/xbrief/local-plan-store.js';
import { doneCommand } from '../done.js';
import { registerTaskCommands } from '../task.js';

const ISSUE = 'ACME-1';
const SPEC = '.pan/specs/2026-12-29-ACME-1-plan.xbrief.json';
let root: string;
let repo: string;
let workspace: string;
let logs: string[];

const spec = (kind: string) => JSON.stringify({
  xBRIEFInfo: { version: '0.8' },
  plan: { id: 'acme-1', title: 'Plan', status: 'running', items: [{ id: 'a', title: 'A', status: 'pending', metadata: { kind } }], edges: [] },
}, null, 2);

async function task(...args: string[]): Promise<number> {
  process.exitCode = undefined;
  const program = new Command().exitOverride();
  registerTaskCommands(program);
  await program.parseAsync(['node', 'pan', 'task', ...args]);
  const code = Number(process.exitCode ?? 0);
  process.exitCode = undefined;
  return code;
}

/** The last exit code of `pan done`; 0 when it never called for one. */
async function done(): Promise<number> {
  mocks.exitCodes.length = 0;
  await doneCommand(ISSUE, {});
  return mocks.exitCodes.at(-1) ?? 0;
}

const commitItem = (path: string, content = 'work\n') => commitFile(workspace, path, content, 'feat: a\n\nItem: a');
const waits = () => readPipelineJournal(workspace).filter(({ type }) => type === 'operator.push-requested');

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'done-stays-local-')));
  repo = join(root, 'acme');
  workspace = join(repo, 'workspaces', 'feature-acme-1');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'projects.yaml'), JSON.stringify({ projects: { acme: { name: 'acme', path: repo, issue_prefix: 'ACME', push_policy: 'never' } } }));
  invalidateProjectsConfigCache();
  makeRepo(repo);
  commitFile(repo, '.gitignore', 'workspaces/\nran\n');
  commitFile(repo, 'shared.txt', 'base\n');
  commitFile(repo, 'scripts/contract-gates.json', JSON.stringify({
    gates: [{ id: 'marker', description: 'leaves a file', paths: ['src/**'], command: 'touch ran', hint: 'none' }],
  }));
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/acme-1', workspace, 'main');
  writeLocalPlanSpec(ISSUE, spec('backend'));
  mocks.runGh.mockReset().mockImplementation(async (args: string[]) => {
    if (args[0] !== 'issue') throw new Error(`unexpected gh ${args.join(' ')}`);
    return { stdout: JSON.stringify({ state: 'OPEN', body: 'Add a unit test for the helper.' }), stderr: '' };
  });
  mocks.requestReview.mockReset().mockResolvedValue({ kind: 'ok', status: 200, result: { success: true, message: 'review started' } });
  logs = [];
  for (const method of ['log', 'error', 'warn'] as const) vi.spyOn(console, method).mockImplementation((line: unknown) => { logs.push(String(line)); });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  invalidateProjectsConfigCache();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe('a stays-local issue from its first commit to pan done (PAN-8021)', () => {
  it('closes an item on the local commit, runs the contract gates and starts the review (ac1, ac2, ac4)', async () => {
    commitItem('src/a.test.ts');
    expect(await task('done', ISSUE, 'a'), logs.join('\n')).toBe(0);
    expect(logs).toContain('a\tcompleted\tdone, not pushed');

    expect(await done(), logs.join('\n')).toBe(0);
    expect(existsSync(join(workspace, 'ran'))).toBe(true);
    expect(mocks.requestReview).toHaveBeenCalledOnce();
    expect(waits()).toEqual([]);
    expect(logs.join('\n')).not.toContain('skipped');
  });

  it('refuses an item without a commit, and asks nobody to push', async () => {
    expect(await task('done', ISSUE, 'a')).toBe(1);
    expect(logs.join('\n')).toContain('no commit in');
    expect(logs.join('\n')).not.toContain('push');
  });

  it('never takes a commit of the local target for the evidence', async () => {
    commitFile(repo, 'src/other.ts', 'x\n', 'feat: other\n\nItem: a');
    git(workspace, 'merge', '-q', 'main');
    expect(await task('done', ISSUE, 'a')).toBe(1);
    expect(logs.join('\n')).toContain('already on the target branch do not count');
  });

  it('exits 1 when the branch has nothing the target lacks, plan files aside (ac3)', async () => {
    commitItem('.pan/note.md');
    await task('done', ISSUE, 'a');
    mocks.runGh.mockResolvedValue({ stdout: JSON.stringify({ state: 'OPEN', body: 'Nothing.' }), stderr: '' });
    expect(await done()).toBe(1);
    expect(logs.join('\n')).toContain('No commits that main does not have.');
    expect(mocks.requestReview).not.toHaveBeenCalled();
  });

  it('names the conflicting files and exits 1 before any other check (ac3)', async () => {
    commitItem('shared.txt', 'branch\n');
    commitFile(repo, 'shared.txt', 'target\n');
    expect(await done()).toBe(1);
    const text = logs.join('\n');
    expect(text).toContain('ACME-1 conflicts with main.');
    expect(text).toContain('  - shared.txt');
    expect(text).not.toContain('origin/');
    expect(text).not.toContain('Incomplete plan items');
    expect(mocks.requestReview).not.toHaveBeenCalled();
  });

  it('returns the nothing-to-push result when every item is research (ac3)', async () => {
    writeLocalPlanSpec(ISSUE, spec('research'));
    expect(await task('done', ISSUE, 'a', '--result', 'We keep it.'), logs.join('\n')).toBe(0);
    mocks.runGh.mockResolvedValue({ stdout: JSON.stringify({ state: 'OPEN', body: 'Nothing.' }), stderr: '' });
    expect(await done(), logs.join('\n')).toBe(0);
    expect(waits().map(({ data }) => data?.repos)).toEqual([[]]);
    expect(mocks.requestReview).not.toHaveBeenCalled();
  });
});

describe('pan sync-main of a stays-local issue (local-done.ac3)', () => {
  it('merges the local target without a fetch, and names no origin', async () => {
    // The remote is there, and nothing may ask it.
    const bin = makeMarkerBin(join(root, 'bin'));
    vi.stubEnv('PATH', `${bin.dir}:${process.env.PATH}`);
    git(repo, 'remote', 'add', 'origin', 'marker::x');
    commitItem('src/a.ts');
    const target = commitFile(repo, 'later.txt', 'later\n');
    const result = await syncMainIntoWorkspace(workspace, ISSUE);
    expect(result, JSON.stringify(result)).toMatchObject({ success: true });
    expect(git(workspace, 'rev-parse', 'HEAD^2')).toBe(target);
    expect(git(workspace, 'log', '-1', '--format=%s')).toBe("Merge branch 'main' into ACME-1");
    expect(bin.calls('git-remote-marker')).toEqual([]);
  });
});

describe('the gates in a repository without origin (local-done.ac4)', () => {
  it('the test-requirement check compares with the local target', async () => {
    const roots = await resolveTrustedWorkspaceRepoRoots(ISSUE, workspace);
    commitItem('src/a.ts');
    expect((await Effect.runPromise(runTestRequirementCheck(workspace, ISSUE, undefined, roots))).join('\n')).toContain('Test-requirement gate failed');
    commitItem('src/a.test.ts');
    expect(await Effect.runPromise(runTestRequirementCheck(workspace, ISSUE, undefined, roots))).toEqual([]);
  });

  it('the plan-integrity gate judges the committed spec', async () => {
    const roots = await resolveTrustedWorkspaceRepoRoots(ISSUE, workspace);
    commitFile(workspace, SPEC, spec('backend'), 'chore: plan');
    expect(await evaluatePlanIntegrityGate(ISSUE, workspace, roots)).toMatchObject({ failed: false, evidence: expect.stringContaining('spec unchanged') });
    commitFile(workspace, SPEC, spec('research'), 'chore: changed plan');
    expect(await evaluatePlanIntegrityGate(ISSUE, workspace, roots)).toMatchObject({ failed: true, evidence: expect.stringContaining('item a') });
  });
});
