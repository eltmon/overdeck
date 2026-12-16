/**
 * PAN-5567: `codex.permissionMode` reaches the app-server thread. `initCodexHome` writes the mode into
 * the managed `CODEX_HOME/config.toml`; `readCodexThreadPermissions` reads it back for the host, which
 * sends it on every thread open. Work agents also get a sandbox that commits and pushes their branch.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseToml } from '@iarna/toml';
import { initCodexHome } from '../../runtimes/codex.js';
import { codexBranchPushSandbox, codexLaunchPermissions, codexWorkerCommitSandbox, type CodexPermissionMode } from '../../agent-isolation/codex.js';
import { readCodexThreadPermissions } from '../thread-permissions.js';

let base: string;
let originalHome: string | undefined;
let originalCodexHome: string | undefined;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'pan-5567-'));
  originalHome = process.env.HOME;
  originalCodexHome = process.env.CODEX_HOME;
  // initCodexHome links auth, rules and skills from HOME; keep it inside the temp dir.
  process.env.HOME = base;
  process.env.CODEX_HOME = join(base, '.codex');
  mkdirSync(process.env.CODEX_HOME, { recursive: true });
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalCodexHome;
  rmSync(base, { recursive: true, force: true });
});

function homeFor(mode: CodexPermissionMode, isolated = false): string {
  const home = join(base, `home-${mode}-${isolated}`);
  initCodexHome(home, { effort: 'high', ...codexLaunchPermissions(mode, isolated) });
  return home;
}

describe('readCodexThreadPermissions (PAN-5567)', () => {
  it.each([
    ['full-access', { approvalPolicy: 'never', sandbox: 'danger-full-access', approvalsReviewer: 'user' }],
    ['read-only', { approvalPolicy: 'on-request', sandbox: 'read-only', approvalsReviewer: 'user' }],
    ['workspace', { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'user' }],
    ['auto-review', { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' }],
  ] as const)('reads %s back as the Settings description says', (mode, expected) => {
    expect(readCodexThreadPermissions(homeFor(mode))).toEqual(expected);
  });

  it('reads an isolated full-access launch back as workspace-write (PAN-5754 D-13)', () => {
    expect(readCodexThreadPermissions(homeFor('full-access', true))).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'user' });
  });

  it('is undefined without a config.toml or without the managed keys', () => {
    expect(readCodexThreadPermissions(join(base, 'missing'))).toBeUndefined();
    const home = join(base, 'bare');
    mkdirSync(home);
    writeFileSync(join(home, 'config.toml'), 'model_reasoning_effort = "high"\n');
    expect(readCodexThreadPermissions(home)).toBeUndefined();
  });
});

/** A linked worktree as `git worktree add` lays it out: a `.git` pointer file and a `commondir`. */
function linkedWorktree(): { workspace: string; gitDir: string; commonDir: string } {
  const commonDir = join(base, 'repo', '.git');
  const gitDir = join(commonDir, 'worktrees', 'feature-pan-1');
  const workspace = join(base, 'repo', 'workspaces', 'feature-pan-1');
  mkdirSync(gitDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, '.git'), `gitdir: ${gitDir}\n`);
  writeFileSync(join(gitDir, 'commondir'), '../..\n');
  return { workspace, gitDir, commonDir };
}

describe('codexBranchPushSandbox (PAN-5567)', () => {
  it('gives a work agent network and its worktree git dirs, so commit and push need no approval', () => {
    const { workspace, gitDir, commonDir } = linkedWorktree();
    expect(codexBranchPushSandbox('work', 'workspace-write', workspace)).toEqual({
      networkAccess: true,
      writableRoots: [gitDir, join(commonDir, 'objects'), join(commonDir, 'refs'), join(commonDir, 'logs')],
    });
  });

  it('never makes the shared config or hooks writable', () => {
    const { workspace, commonDir } = linkedWorktree();
    const roots = codexBranchPushSandbox('work', 'workspace-write', workspace)?.writableRoots ?? [];
    expect(roots).not.toContain(commonDir);
    expect(roots).not.toContain(join(commonDir, 'hooks'));
    expect(roots).not.toContain(join(commonDir, 'config'));
  });

  it('covers each child repository of a polyrepo workspace', () => {
    const workspace = join(base, 'poly');
    const commonDir = join(base, 'fe', '.git');
    const gitDir = join(commonDir, 'worktrees', 'fe-pan-1');
    mkdirSync(join(workspace, 'fe'), { recursive: true });
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(workspace, 'fe', '.git'), `gitdir: ${gitDir}\n`);
    writeFileSync(join(gitDir, 'commondir'), '../..\n');
    expect(codexBranchPushSandbox('work', 'workspace-write', workspace)?.writableRoots).toContain(gitDir);
  });

  it.each([
    ['review', 'workspace-write'],
    ['plan', 'workspace-write'],
    [undefined, 'workspace-write'],
    ['work', 'read-only'],
    ['work', 'danger-full-access'],
  ] as const)('is undefined for role %s with sandbox %s', (role, sandbox) => {
    const { workspace } = linkedWorktree();
    expect(codexBranchPushSandbox(role, sandbox, workspace)).toBeUndefined();
  });

  it('opens only the network for a workspace that is not a linked worktree', () => {
    const workspace = join(base, 'plain');
    mkdirSync(join(workspace, '.git'), { recursive: true });
    expect(codexBranchPushSandbox('work', 'workspace-write', workspace)).toEqual({ networkAccess: true, writableRoots: [] });
  });

  it('writes a [sandbox_workspace_write] table Codex can parse', () => {
    const { workspace, gitDir } = linkedWorktree();
    const home = join(base, 'work-home');
    const permissions = codexLaunchPermissions('auto-review', true);
    initCodexHome(home, { effort: 'high', ...permissions, sandboxWorkspaceWrite: codexBranchPushSandbox('work', permissions.sandboxMode, workspace) });
    const config = parseToml(readFileSync(join(home, 'config.toml'), 'utf8')) as Record<string, unknown>;
    expect(config.sandbox_workspace_write).toMatchObject({ network_access: true, writable_roots: expect.arrayContaining([gitDir]) });
    // The table sits after the top-level keys, so they still parse as top-level.
    expect(config).toMatchObject({ approval_policy: 'on-request', sandbox_mode: 'workspace-write', approvals_reviewer: 'auto_review' });
  });
});

describe('codexWorkerCommitSandbox (PAN-6595)', () => {
  it('grants only local commit roots from the checkout, its subdirectory or its polyrepo parent', () => {
    const { workspace, gitDir, commonDir } = linkedWorktree();
    const subdir = join(workspace, 'src', 'lib');
    mkdirSync(subdir, { recursive: true });
    for (const cwd of [workspace, subdir, join(base, 'repo', 'workspaces')]) {
      expect(codexWorkerCommitSandbox('workspace-write', cwd)).toEqual({
        networkAccess: false,
        writableRoots: [gitDir, join(commonDir, 'objects'), join(commonDir, 'refs'), join(commonDir, 'logs')],
      });
    }
  });

  it('stops at a standalone repository even inside a linked worktree', () => {
    const { workspace } = linkedWorktree();
    for (const repo of [join(base, 'plain'), join(workspace, 'nested')]) {
      mkdirSync(join(repo, '.git'), { recursive: true });
      mkdirSync(join(repo, 'src'));
      expect(codexWorkerCommitSandbox('workspace-write', repo)).toBeUndefined();
      expect(codexWorkerCommitSandbox('workspace-write', join(repo, 'src'))).toBeUndefined();
    }
  });

  it.each(['read-only', 'danger-full-access'] as const)('does not alter %s', mode => {
    expect(codexWorkerCommitSandbox(mode, linkedWorktree().workspace)).toBeUndefined();
  });
});
