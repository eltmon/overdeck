/**
 * PAN-7128 WI-8: `pan task` in an operator-push project records status in the
 * local plan store, accepts a local trailer commit, and never moves the
 * branch; an ordinary project still refuses an unpushed commit. Real temp git
 * repos; projects.yaml and the repo list are mocked.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({ repo: '', policy: 'agent' as 'agent' | 'operator' }));

vi.mock('../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/projects.js')>()),
  resolveProjectFromIssueSync: (issueId: string) =>
    (issueId.toUpperCase().startsWith('PAN-') ? { projectKey: 'test', projectName: 'test', projectPath: env.repo } : null),
  getProjectSync: () => ({ name: 'test', path: env.repo, push_policy: env.policy }),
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
import { localPlanContinuePath, writeLocalPlanSpec } from '../../../lib/xbrief/local-plan-store.js';

const ISSUE = 'PAN-1';
const SPEC = '.pan/specs/2026-12-23-PAN-1-test-plan.xbrief.json';
const SPEC_JSON = `${JSON.stringify({
  xBRIEFInfo: { version: '0.8' },
  plan: {
    id: 'pan-1',
    title: 'Plan',
    status: 'running',
    items: ['a', 'b', 'c', 'd'].map((id) => ({ id, title: id.toUpperCase(), status: 'pending', metadata: { kind: 'backend' } })),
    edges: [],
  },
}, null, 2)}\n`;

let root: string;
let workspace: string;
let logs: string[];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function write(base: string, rel: string, content: string): void {
  const path = join(base, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function commitItem(itemId: string): void {
  write(workspace, `src/${itemId}.ts`, `export const ${itemId} = 1;\n`);
  git(workspace, 'add', 'src');
  git(workspace, 'commit', '-q', '-m', `feat(cli): ${itemId}\n\nItem: ${itemId}`);
}

async function pan(...args: string[]): Promise<number> {
  process.exitCode = undefined;
  const program = new Command().exitOverride();
  registerTaskCommands(program);
  await program.parseAsync(['node', 'pan', 'task', ...args]);
  return Number(process.exitCode ?? 0);
}

const stored = () => JSON.parse(readFileSync(localPlanContinuePath(ISSUE), 'utf-8')).items as Record<string, { status: string }>;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'task-operator-push-')));
  env.repo = join(root, 'repo');
  workspace = join(env.repo, 'workspaces', 'feature-pan-1');
  mkdirSync(join(root, 'home'), { recursive: true });
  writeFileSync(join(root, 'empty-gitconfig'), '');
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'empty-gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('OVERDECK_AGENT_ID', 'agent-pan-1');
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
  write(workspace, SPEC, SPEC_JSON);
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

describe('pan task in an operator-push project (PAN-7128)', () => {
  beforeEach(() => {
    env.policy = 'operator';
    // What operator-push finalize leaves: the approved plan in the store, nothing committed.
    writeLocalPlanSpec(ISSUE, SPEC_JSON);
  });

  it('closes an item whose trailer commit is not pushed and prints done, not pushed (ac1)', async () => {
    commitItem('a');
    await expect(pan('done', ISSUE, 'a')).resolves.toBe(0);
    expect(logs).toContain('a\tcompleted\tdone, not pushed');
    expect(stored().a?.status).toBe('completed');
  });

  it('records claim, done, block and cancel in the store without moving the branch (ac2)', async () => {
    commitItem('b');
    const head = git(workspace, 'rev-parse', 'HEAD');

    expect(await pan('claim', ISSUE, 'a')).toBe(0);
    expect(await pan('done', ISSUE, 'b')).toBe(0);
    expect(await pan('block', ISSUE, 'c')).toBe(0);
    expect(await pan('cancel', ISSUE, 'd')).toBe(0);

    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(workspace, 'status', '--porcelain')).toBe('');
    expect(Object.fromEntries(Object.entries(stored()).map(([id, item]) => [id, item.status])))
      .toEqual({ a: 'in_progress', b: 'completed', c: 'blocked', d: 'cancelled' });
  });
});

describe('pan task in an ordinary project (PAN-7128)', () => {
  it('refuses an unpushed trailer commit with exit 1 and writes nothing (ac3)', async () => {
    env.policy = 'agent';
    write(workspace, '.pan/continues/.keep', '');
    git(workspace, 'add', '-A');
    git(workspace, 'commit', '-q', '-m', 'chore(plan): spec');
    commitItem('a');
    const head = git(workspace, 'rev-parse', 'HEAD');

    await expect(pan('done', ISSUE, 'a')).resolves.toBe(1);
    expect(logs.join('\n')).toContain('a is not done yet');
    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(workspace, 'status', '--porcelain')).toBe('');
  });
});
