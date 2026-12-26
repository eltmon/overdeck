/**
 * PAN-7128 WI-9: `pan task done --evidence|--result` closes research and
 * decision items without a commit, takes the kind from the approved plan
 * (never the editable workspace copy), and stays all or nothing. Real temp
 * git repos; projects.yaml and the repo list are mocked.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({ repo: '' }));

vi.mock('../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/projects.js')>()),
  resolveProjectFromIssueSync: (issueId: string) =>
    (issueId.toUpperCase().startsWith('PAN-') ? { projectKey: 'test', projectName: 'test', projectPath: env.repo } : null),
  getProjectSync: () => ({ name: 'test', path: env.repo }),
}));
vi.mock('../../../lib/pan-dir/paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/pan-dir/paths.js')>()),
  resolvePlanHome: (path: string) => path,
}));
vi.mock('../../../lib/project-repos.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/project-repos.js')>()),
  resolveProjectReposForIssue: () => null,
  resolveDefaultBranchForRepo: () => 'main',
}));

import { registerTaskCommands } from '../task.js';
import { formatPlanFinalizedTrailer, planFinalizedHash } from '../../../lib/xbrief/plan-finalized.js';

const ISSUE = 'PAN-1';
const SPEC = '.pan/specs/2026-12-23-PAN-1-test-plan.xbrief.json';
const NOTES = 'pan-7128-study-notes.md';

function spec(buildKind = 'backend'): string {
  return `${JSON.stringify({
    xBRIEFInfo: { version: '0.8' },
    plan: {
      id: 'pan-1',
      title: 'Plan',
      status: 'running',
      items: [
        { id: 'study', title: 'Study', status: 'pending', metadata: { kind: 'research' }, items: [{ id: 'study.ac1', title: 'Given x, then y', status: 'pending' }] },
        { id: 'build', title: 'Build', status: 'pending', metadata: { kind: buildKind } },
      ],
      edges: [],
    },
  }, null, 2)}\n`;
}

let root: string;
let workspace: string;
let logs: string[];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function write(base: string, rel: string, content: string): string {
  const path = join(base, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
  return path;
}

function commitBuild(): void {
  write(workspace, 'src/build.ts', 'export const build = 1;\n');
  git(workspace, 'add', 'src');
  git(workspace, 'commit', '-q', '-m', 'feat(cli): build\n\nItem: build');
  git(workspace, 'push', '-q', 'origin', 'feature/pan-1');
}

async function pan(...args: string[]): Promise<number> {
  process.exitCode = undefined;
  const program = new Command().exitOverride();
  registerTaskCommands(program);
  await program.parseAsync(['node', 'pan', 'task', ...args]);
  return Number(process.exitCode ?? 0);
}

const continuePath = () => join(workspace, '.pan', 'continues', 'PAN-1.xbrief.json');
const items = () => JSON.parse(readFileSync(continuePath(), 'utf-8')).items as Record<string, { status: string; evidence?: unknown }>;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'task-evidence-')));
  env.repo = join(root, 'repo');
  workspace = join(env.repo, 'workspaces', 'feature-pan-1');
  mkdirSync(join(root, 'home'), { recursive: true });
  writeFileSync(join(root, 'empty-gitconfig'), '');
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'empty-gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  mkdirSync(env.repo, { recursive: true });
  git(env.repo, 'init', '-q', '-b', 'main');
  git(env.repo, 'config', 'user.email', 'test@overdeck.local');
  git(env.repo, 'config', 'user.name', 'Overdeck Test');
  git(env.repo, 'config', 'commit.gpgsign', 'false');
  git(env.repo, 'remote', 'add', 'origin', join(root, 'origin.git'));
  write(env.repo, '.gitignore', 'workspaces/\n');
  git(env.repo, 'add', '-A');
  git(env.repo, 'commit', '-q', '-m', 'init');
  git(env.repo, 'push', '-q', 'origin', 'main');
  git(env.repo, 'worktree', 'add', '-q', '-b', 'feature/pan-1', workspace, 'main');
  write(workspace, SPEC, spec());
  git(workspace, 'add', '-A');
  git(workspace, 'commit', '-q', '-m', 'chore(plan): complete planning for PAN-1', '-m', formatPlanFinalizedTrailer(planFinalizedHash(spec())));
  git(workspace, 'push', '-q', 'origin', 'feature/pan-1');
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { logs.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { logs.push(String(line)); });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe('pan task done --evidence and --result (PAN-7128)', () => {
  it('closes a research item and its AC with a document and records its absolute path (ac1)', async () => {
    const notes = write(workspace, NOTES, '# Findings\n');
    expect(await pan('done', ISSUE, 'study', 'study.ac1', '--evidence', NOTES)).toBe(0);
    expect(items().study).toMatchObject({ status: 'completed', evidence: { kind: 'file', path: notes } });
    expect(items()['study.ac1']).toMatchObject({ status: 'completed', evidence: { kind: 'file', path: notes } });
  });

  it.each([
    ['a missing file', () => 'pan-7128-missing.md'],
    ['an empty file', () => { write(workspace, NOTES, ''); return NOTES; }],
    ['a directory', () => { mkdirSync(join(workspace, 'pan-7128-dir')); return 'pan-7128-dir'; }],
  ])('exits 1 and writes nothing for %s (ac2)', async (_label, arg) => {
    expect(await pan('done', ISSUE, 'study', '--evidence', arg())).toBe(1);
    expect(existsSync(continuePath())).toBe(false);
  });

  it('refuses --result for an item the approved plan calls backend, even after the workspace spec says research (ac3)', async () => {
    write(workspace, SPEC, spec('research'));
    expect(await pan('done', ISSUE, 'build', '--result', 'decided')).toBe(1);
    expect(logs.join('\n')).toContain('build is a backend item in the approved plan, so it needs a commit.');
    expect(existsSync(continuePath())).toBe(false);
  });

  it('names both closing paths when a normal item has no commit (ac4)', async () => {
    expect(await pan('done', ISSUE, 'build')).toBe(1);
    const message = logs.join('\n');
    expect(message).toContain('its kind must be research or decision in the plan');
    expect(message).toContain('push_policy: operator');
  });

  it('refuses a research item closed without a flag', async () => {
    expect(await pan('done', ISSUE, 'study')).toBe(1);
    expect(logs.join('\n')).toContain('study is a research item and makes no commit. Close it with --evidence <path to the document> or --result "<what was decided>".');
  });

  it('records a research id and a committed id together, and nothing when either fails (ac5)', async () => {
    expect(await pan('done', ISSUE, 'study', 'build', '--result', 'chose A')).toBe(1);
    expect(existsSync(continuePath())).toBe(false);

    commitBuild();
    expect(await pan('done', ISSUE, 'study', 'build', '--result', 'chose A')).toBe(0);
    expect(items().study).toMatchObject({ status: 'completed', evidence: { kind: 'result', text: 'chose A' } });
    expect(items().build?.status).toBe('completed');
    expect(items().build).not.toHaveProperty('evidence');
  });

  it('refuses both flags at once', async () => {
    write(workspace, NOTES, 'x');
    expect(await pan('done', ISSUE, 'study', '--evidence', NOTES, '--result', 'x')).toBe(1);
    expect(logs.join('\n')).toContain('Pass --evidence or --result, not both.');
  });
});
