import { afterEach, describe, expect, it, vi } from 'vitest';
import { Schema } from 'effect';
import { HygieneReport } from '@overdeck/contracts';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { mkdtempSync, mkdirSync, rmSync, statSync, utimesSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

// PAN-6698: the default runner sends `gh` through the metered `runGh` door.
const { runGhMock } = vi.hoisted(() => ({ runGhMock: vi.fn() }));
vi.mock('../github-quota/run-gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../github-quota/run-gh.js')>()),
  runGh: runGhMock,
}));

import {
  classifyPullRequest,
  collectHygieneReport,
  defaultHygieneRunner,
  parseBranches,
  parseDurationMs,
  parseGitStatus,
  parseWorktrees,
  type HygieneRunner,
} from '../hygiene.js';
import { OVERDECK_HOME } from '../paths.js';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig } from '../projects.js';

const execFileAsync = promisify(execFile);
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('a project whose tickets are in another repository (PAN-8020)', () => {
  const project = (root: string, extra: object = {}) => {
    mkdirSync(OVERDECK_HOME, { recursive: true });
    saveProjectsConfig({ projects: { app: { name: 'App', path: root, issue_prefix: 'ABC', github_repo: 'o/code', issues_repo: 'o/tickets', ...extra } } });
  };
  afterEach(() => rmSync(PROJECTS_CONFIG_FILE, { force: true }));
  const staleIn = async (root: string, asked: string[]) => {
    const workspace = join(root, 'workspaces', 'feature-abc-12');
    mkdirSync(workspace, { recursive: true });
    const { workspaces } = await collectHygieneReport({ root, skip: ['prs', 'agents', 'disk'] }, {
      async run(command, args) {
        const line = `${command} ${args.join(' ')}`;
        if (line.startsWith('gh issue')) { asked.push(line); return line.includes('--repo o/tickets') ? '[{"number":13}]' : '[{"number":12}]'; }
        if (line.startsWith('git worktree list')) return `worktree ${root}\nbranch refs/heads/main\n\nworktree ${workspace}\nbranch refs/heads/feature/abc-12\n`;
        return '';
      },
      agents: () => [], sessions: () => [],
    });
    return workspaces.stale;
  };

  it('does not call a worktree stale because an issue of the code repository with its number is closed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hygiene-split-')); roots.push(root);
    const asked: string[] = [];
    project(root);
    expect(await staleIn(root, asked)).toEqual([]);
    expect(asked).toEqual(['gh issue list --repo o/tickets --state closed --limit 500 --json number']);
  });

  it('leaves the worktrees alone and asks nothing while issues_repo is not a repository', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hygiene-split-')); roots.push(root);
    const asked: string[] = [];
    project(root, { issues_repo: 'tickets' });
    expect(await staleIn(root, asked)).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('asks as before when the tickets are with the code', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hygiene-one-')); roots.push(root);
    const asked: string[] = [];
    project(root, { issues_repo: undefined });
    expect(await staleIn(root, asked)).toHaveLength(1);
    expect(asked).toEqual(['gh issue list --state closed --limit 500 --json number']);
  });
});

describe('hygiene finding logic', () => {
  it('parses duration thresholds', () => {
    expect(parseDurationMs('4w')).toBe(28 * 86_400_000);
    expect(() => parseDurationMs('tomorrow')).toThrow('Invalid duration');
  });

  it('filters generated state while retaining source changes and backups', () => {
    expect(parseGitStatus(' M src/a.ts\n?? .tasks/issues.jsonl\n?? notes.orig\n')).toEqual({
      files: ['src/a.ts', '.tasks/issues.jsonl', 'notes.orig'], backups: ['notes.orig'],
    });
  });

  it('classifies PR verification and review blockers', () => {
    expect(classifyPullRequest({ number: 1, headRefName: 'feature/a', state: 'OPEN', url: '', statusCheckRollup: [{ conclusion: 'FAILURE' }] })).toBe('failing-checks');
    expect(classifyPullRequest({ number: 1, headRefName: 'feature/a', state: 'OPEN', url: '', statusCheckRollup: [{ status: 'IN_PROGRESS' }] })).toBe('test-pending');
    expect(classifyPullRequest({ number: 1, headRefName: 'feature/a', state: 'OPEN', url: '', reviewDecision: 'REVIEW_REQUIRED' })).toBe('review-pending');
  });

  it('parses local/remote feature refs and worktrees', () => {
    expect(parseBranches('feature/pan-1|2026-01-01T00:00:00Z\norigin/feature/pan-1|2026-01-01T00:00:00Z\n')).toHaveLength(2);
    expect(parseWorktrees('worktree /repo\nbranch refs/heads/main\n\nworktree /repo/workspaces/feature-pan-1\nbranch refs/heads/feature/pan-1\n')).toEqual([
      { path: '/repo', branch: 'main' },
      { path: '/repo/workspaces/feature-pan-1', branch: 'feature/pan-1' },
    ]);
  });

  it('collects typed push, tree, PR, agent, session, branch, workspace, and disk findings', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hygiene-report-')); roots.push(root);
    const workspace = join(root, 'workspaces', 'feature-pan-1504');
    mkdirSync(workspace, { recursive: true });
    utimesSync(workspace, new Date('2025-01-01'), new Date('2025-01-01'));
    const merged = JSON.stringify([{ number: 10, headRefName: 'feature/pan-1504', state: 'MERGED', mergedAt: '2026-01-01', url: 'https://example/10', isCrossRepository: false }]);
    const runner: HygieneRunner = {
      async run(command, args) {
        const key = `${command} ${args.slice(0, 3).join(' ')}`;
        if (key.startsWith('git log')) return 'abc123 local commit\n';
        if (key.startsWith('git status')) return ' M src/a.ts\n';
        if (key.startsWith('gh pr list')) return merged;
        if (key.startsWith('gh issue list')) return '[{"number":1504}]';
        if (key.startsWith('git for-each-ref')) return 'feature/pan-1504|2025-01-01T00:00:00Z\n';
        if (key.startsWith('git worktree list')) return `worktree ${root}\nbranch refs/heads/main\n\nworktree ${workspace}\nbranch refs/heads/feature/pan-1504\n`;
        if (command === 'df') return 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/x 10000000 1 5242880 1% /\n';
        return '';
      },
      agents: () => [{ id: 'agent-pan-1', role: 'work', status: 'stopped', troubled: true }],
      sessions: () => [{ name: 'agent-pan-1' }],
    };
    const report = await collectHygieneReport({ root }, runner);
    expect(report.push.ahead).toBe(1);
    expect(report.tree.files).toEqual(['src/a.ts']);
    expect(report.agents.problems).toHaveLength(1);
    expect(report.sessions.zombies).toEqual(['agent-pan-1']);
    expect(report.branches.stale).toEqual(['feature/pan-1504']);
    expect(report.workspaces.stale).toEqual([workspace]);
    expect(report.disk.urgent).toBe(true);
    expect(() => Schema.decodeUnknownSync(HygieneReport)(report)).not.toThrow();
  });

  it('fix-safe deletes a locally merged feature branch in a synthetic repository', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hygiene-fix-')); roots.push(root);
    const run = async (...args: string[]) => { await execFileAsync('git', args, { cwd: root }); };
    await run('init', '-q', '-b', 'main');
    await run('config', 'user.email', 'test@example.com');
    await run('config', 'user.name', 'Test');
    await run('commit', '--allow-empty', '-q', '-m', 'init');
    await run('checkout', '-q', '-b', 'feature/pan-1504');
    await run('commit', '--allow-empty', '-q', '-m', 'feature');
    await run('checkout', '-q', 'main');
    await run('merge', '-q', '--no-edit', 'feature/pan-1504');
    // PAN-7453: the pictures the merged pull request shows; the clean-up never takes them, whatever GitHub lists.
    await run('branch', 'evidence/pan-1504');
    const runner: HygieneRunner = {
      ...defaultHygieneRunner,
      async run(command, args, cwd) {
        if (command === 'gh' && args[0] === 'pr') return JSON.stringify(['feature/pan-1504', 'evidence/pan-1504'].map((headRefName) => ({ number: 10, headRefName, state: 'MERGED', mergedAt: '2026-01-01', url: 'https://example/10', isCrossRepository: false })));
        if (command === 'gh') return '[]';
        return defaultHygieneRunner.run(command, args, cwd);
      },
      agents: () => [], sessions: () => [],
    };
    // PAN-6734: deleting the branch keeps the shared config file (same inode).
    const configInode = statSync(join(root, '.git', 'config')).ino;
    const report = await collectHygieneReport({ root, fixSafe: true, since: '0h' }, runner);
    expect(report.fixes.branchesDeleted).toEqual(['feature/pan-1504']);
    expect(statSync(join(root, '.git', 'config')).ino).toBe(configInode);
    const { stdout } = await execFileAsync('git', ['branch', '--list', '*/pan-1504'], { cwd: root });
    expect(stdout.trim()).toBe('evidence/pan-1504');
  });

  it('the default runner sends gh through the metered door and execs other binaries directly', async () => {
    runGhMock.mockReset();
    runGhMock.mockResolvedValue({ stdout: '[]' });

    await expect(defaultHygieneRunner.run('gh', ['pr', 'list', '--state', 'all'], '/repo')).resolves.toBe('[]');
    expect(runGhMock).toHaveBeenCalledWith(['pr', 'list', '--state', 'all'], { caller: 'cli', cwd: '/repo', timeout: 30_000 });

    await expect(defaultHygieneRunner.run('git', ['--version'], process.cwd())).resolves.toMatch(/^git version/);
    expect(runGhMock).toHaveBeenCalledTimes(1);
  });
});
