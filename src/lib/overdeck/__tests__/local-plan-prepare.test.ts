/**
 * prepareLocalPlan (PAN-7128 WI-3): an operator-push issue gets its local plan
 * store and hides .pan/ and .overdeck/ from git; an issue planned before the
 * setting keeps its item status; concurrent prepares leave one store; an
 * ordinary issue is untouched. Real temp git repos with a linked worktree.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig } from '../../projects.js';
import { readItemStatuses } from '../../xbrief/continue-state.js';
import { localPlanContinuePath, localPlanDir, localPlanSpecPath } from '../../xbrief/local-plan-store.js';
import { formatPlanFinalizedTrailer, planFinalizedHash } from '../../xbrief/plan-finalized.js';
import { prepareLocalPlan } from '../local-plan-prepare.js';

const ISSUE = 'PAN-1';
const SPEC = '.pan/specs/2026-12-23-PAN-1-test-plan.xbrief.json';

let root: string;
let home: string;
let repo: string;
let workspace: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function write(base: string, rel: string, content: string): void {
  const path = join(base, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function spec(title = 'Plan'): string {
  return `${JSON.stringify({
    xBRIEFInfo: { version: '0.8', created: '2026-12-23T00:00:00Z' },
    plan: { id: 'pan-1', title, status: 'proposed', items: [{ id: 'a', title: 'A', status: 'pending' }, { id: 'b', title: 'B', status: 'pending' }] },
  }, null, 2)}\n`;
}

const operatorDeps = () => ({
  staysOutOfGit: () => true,
  repoRoots: () => [{ dir: workspace, targetBranch: 'main' }],
  planHome: () => workspace,
});

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'local-plan-prepare-')));
  home = join(root, 'home');
  repo = join(root, 'repo');
  workspace = join(repo, 'workspaces', 'feature-pan-1');
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(root, 'empty-gitconfig'), '');
  vi.stubEnv('OVERDECK_HOME', home);
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'empty-gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@overdeck.local');
  git(repo, 'config', 'user.name', 'Overdeck Test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'remote', 'add', 'origin', join(root, 'origin.git'));
  write(repo, '.gitignore', 'workspaces/\n');
  write(repo, 'README.md', 'hello\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/pan-1', workspace, 'main');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('prepareLocalPlan (PAN-7128)', () => {
  it('hides .pan/ and .overdeck/ but not curated memory, so git add -A stages only the work (ac1)', async () => {
    const specPath = join(root, 'finalized.xbrief.json');
    writeFileSync(specPath, spec());
    await expect(prepareLocalPlan({ issueId: ISSUE, workspacePath: workspace, specPath }, operatorDeps())).resolves.toEqual({ created: true });
    expect(readFileSync(localPlanSpecPath(ISSUE), 'utf-8')).toBe(spec());

    write(workspace, '.pan/continues/PAN-1.xbrief.json', '{}\n');
    write(workspace, '.overdeck/spec.vbrief.json', '{}\n');
    write(workspace, '.overdeck/memory/fact.md', 'a fact\n');
    write(workspace, 'src/code.ts', 'export const x = 1;\n');
    git(workspace, 'add', '-A');
    expect(git(workspace, 'diff', '--cached', '--name-only').trim().split('\n')).toEqual(['.overdeck/memory/fact.md', 'src/code.ts']);
  });

  it('imports the tracked continue file of an issue planned before the setting (ac2)', async () => {
    write(workspace, SPEC, spec());
    git(workspace, 'add', '-A');
    git(workspace, 'commit', '-q', '-m', 'chore(plan): complete planning for PAN-1', '-m', formatPlanFinalizedTrailer(planFinalizedHash(spec())));
    write(workspace, '.pan/continues/PAN-1.xbrief.json', JSON.stringify({
      version: '1', issueId: ISSUE, created: 'x', updated: 'x', gitState: {}, decisions: [], hazards: [], resumePoint: null, sessionHistory: [],
      items: { a: { status: 'completed' }, b: { status: 'completed' } },
    }));
    git(workspace, 'add', '-A');
    git(workspace, 'commit', '-q', '-m', 'chore: item status');

    await prepareLocalPlan({ issueId: ISSUE, workspacePath: workspace }, operatorDeps());

    expect(existsSync(localPlanContinuePath(ISSUE))).toBe(true);
    expect(JSON.parse(readFileSync(localPlanSpecPath(ISSUE), 'utf-8')).plan.title).toBe('Plan');
    rmSync(join(workspace, '.pan'), { recursive: true, force: true });
    expect(readItemStatuses(workspace, ISSUE)).toEqual({ a: 'completed', b: 'completed' });
  });

  it('leaves one complete store when two prepares run at once, and neither throws (ac3)', async () => {
    const specPath = join(root, 'finalized.xbrief.json');
    writeFileSync(specPath, spec());
    write(workspace, '.pan/continues/PAN-1.xbrief.json', '{"items":{"a":{"status":"completed"}}}');
    const results = await Promise.all([
      prepareLocalPlan({ issueId: ISSUE, workspacePath: workspace, specPath }, operatorDeps()),
      prepareLocalPlan({ issueId: ISSUE, workspacePath: workspace, specPath }, operatorDeps()),
    ]);
    expect(results.map((result) => result.created).sort()).toEqual([false, true]);
    expect(readdirSync(localPlanDir(ISSUE)).sort()).toEqual(['continue.xbrief.json', 'spec.xbrief.json']);
    expect(readdirSync(dirname(localPlanDir(ISSUE)))).toEqual(['PAN-1']);
  });

  it('creates nothing and resolves no repository for an ordinary issue (ac4)', async () => {
    const repoRoots = vi.fn(() => [{ dir: workspace, targetBranch: 'main' }]);
    const planHome = vi.fn(() => workspace);
    await expect(prepareLocalPlan({ issueId: ISSUE, workspacePath: workspace }, { staysOutOfGit: () => false, repoRoots, planHome }))
      .resolves.toEqual({ created: false });
    expect(repoRoots).not.toHaveBeenCalled();
    expect(planHome).not.toHaveBeenCalled();
    expect(readdirSync(home)).toEqual([]);
  });

  it('refuses with the finalize hint when the approved plan cannot be read from git', async () => {
    await expect(prepareLocalPlan({ issueId: ISSUE, workspacePath: workspace }, operatorDeps()))
      .rejects.toThrow('The approved plan for PAN-1 could not be read from git; run pan plan finalize again.');
    expect(readdirSync(home)).toEqual([]);
  });

  it('takes the spec that pan start --auto wrote when git has none (PAN-8090)', async () => {
    write(workspace, SPEC, spec('Written by auto'));
    await expect(prepareLocalPlan({ issueId: ISSUE, workspacePath: workspace }, operatorDeps())).resolves.toEqual({ created: true });
    expect(JSON.parse(readFileSync(localPlanSpecPath(ISSUE), 'utf-8')).plan.title).toBe('Written by auto');
    expect(git(workspace, 'status', '--porcelain', '-uall')).toBe('');
  });

  it('takes the finalized spec from git, not a copy that was edited afterwards (PAN-8090)', async () => {
    write(workspace, SPEC, spec('Approved'));
    git(workspace, 'add', '-A');
    git(workspace, 'commit', '-q', '-m', 'chore(plan): complete planning for PAN-1', '-m', formatPlanFinalizedTrailer(planFinalizedHash(spec('Approved'))));
    write(workspace, SPEC, spec('Edited'));
    await prepareLocalPlan({ issueId: ISSUE, workspacePath: workspace }, operatorDeps());
    expect(JSON.parse(readFileSync(localPlanSpecPath(ISSUE), 'utf-8')).plan.title).toBe('Approved');
  });

  it('gives a private ticket a store with push_policy: agent (PAN-8090)', async () => {
    mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
    saveProjectsConfig({ projects: { app: { name: 'App', path: repo, issue_prefix: 'PAN', github_repo: 'o/code', issues_repo: 'o/tickets', push_policy: 'agent' } } });
    try {
      const specPath = join(root, 'finalized.xbrief.json');
      writeFileSync(specPath, spec());
      const { staysOutOfGit: _ours, ...deps } = operatorDeps();
      await expect(prepareLocalPlan({ issueId: ISSUE, workspacePath: workspace, specPath }, deps)).resolves.toEqual({ created: true });
      expect(existsSync(localPlanSpecPath(ISSUE))).toBe(true);
    } finally {
      rmSync(PROJECTS_CONFIG_FILE, { force: true });
    }
  });

  it('overwrites only the spec when re-planning an issue that already has a store', async () => {
    const specPath = join(root, 'finalized.xbrief.json');
    writeFileSync(specPath, spec('First'));
    await prepareLocalPlan({ issueId: ISSUE, workspacePath: workspace, specPath }, operatorDeps());
    writeFileSync(localPlanContinuePath(ISSUE), '{"items":{"a":{"status":"completed"}}}');
    writeFileSync(specPath, spec('Second'));
    await expect(prepareLocalPlan({ issueId: ISSUE, workspacePath: workspace, specPath }, operatorDeps())).resolves.toEqual({ created: false });
    expect(JSON.parse(readFileSync(localPlanSpecPath(ISSUE), 'utf-8')).plan.title).toBe('Second');
    expect(readFileSync(localPlanContinuePath(ISSUE), 'utf-8')).toBe('{"items":{"a":{"status":"completed"}}}');
  });
});
