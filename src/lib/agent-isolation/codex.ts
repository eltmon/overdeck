import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { workerFactsPath } from '../agents/worker/ids.js';
import { GIT_COMMON_WRITABLE_ENTRIES } from './policy.js';

/**
 * The Codex home permission settings for a launch, from `codex.permissionMode`.
 *
 * PAN-5754 D-13: an isolated launch never runs `danger-full-access`; `full-access`
 * becomes `workspace` (workspace-write). Its reads of the operator secret set stay
 * possible: checkpoint CP-5 found no Codex sandbox setting that denies reads of given
 * paths (codex-cli 0.173 offers only named permission profiles and extra readable
 * roots), so Codex is isolation class `write-sandbox`.
 */
export type CodexPermissionMode = 'read-only' | 'workspace' | 'auto-review' | 'full-access';

export interface CodexLaunchPermissions {
  approvalPolicy: 'never' | 'on-request';
  sandboxMode: 'danger-full-access' | 'read-only' | 'workspace-write';
  approvalsReviewer: 'auto_review' | undefined;
}

export function codexLaunchPermissions(configured: CodexPermissionMode | undefined, isolated: boolean): CodexLaunchPermissions {
  const requested = configured ?? 'workspace';
  const mode = isolated && requested === 'full-access' ? 'workspace' : requested;
  return {
    approvalPolicy: mode === 'full-access' ? 'never' : 'on-request',
    sandboxMode: mode === 'full-access' ? 'danger-full-access' : mode === 'read-only' ? 'read-only' : 'workspace-write',
    approvalsReviewer: mode === 'auto-review' ? 'auto_review' : undefined,
  };
}

/** PAN-5567: the roles that commit and push their own feature branch. */
const CODEX_BRANCH_PUSH_ROLES: ReadonlySet<string> = new Set(['work']);

export interface CodexSandboxWorkspaceWrite {
  networkAccess: boolean;
  writableRoots: string[];
}

/**
 * PAN-5567: a Codex work agent commits and pushes its own feature branch without an approval
 * request, as a Claude Code work agent does inside its sandbox (D-8). `workspace-write` alone blocks
 * both: a linked worktree's git dir and the shared `objects`/`refs`/`logs` lie outside the workspace,
 * and the network is off, so every commit and push escalated to the reviewer or a person (the
 * auto-reviewer denied PAN-6134's push as code egress). This opens the network (Claude Code's sandbox
 * allows every domain too) and adds those git dirs as writable roots. The shared `config`, `hooks/`,
 * `info/` and `packed-refs` stay read-only; the git guard still refuses force, delete and
 * default-branch pushes. Codex cannot deny paths inside a writable root, so unlike D-8 the worktree
 * dir's own `config.worktree`, `commondir` and `gitdir` are writable. Undefined for any other role,
 * any other sandbox, or no workspace.
 */
export function codexBranchPushSandbox(role: string | undefined, sandboxMode: CodexLaunchPermissions['sandboxMode'], workspacePath: string | undefined): CodexSandboxWorkspaceWrite | undefined {
  if (!role || !CODEX_BRANCH_PUSH_ROLES.has(role) || sandboxMode !== 'workspace-write' || !workspacePath) return undefined;
  const checkouts = [workspacePath, ...childDirectories(workspacePath)];
  const writableRoots = new Set<string>();
  for (const checkout of checkouts) {
    for (const root of linkedWorktreeGitRoots(checkout)) writableRoots.add(root);
  }
  return { networkAccess: true, writableRoots: [...writableRoots] };
}

/** On first launch the guard mode is known. On resume only explicit writable facts count. */
export function workerMayCommit(agentId: string, gitGuardMode?: 'default' | 'read-only'): boolean {
  if (gitGuardMode !== undefined) return gitGuardMode === 'default';
  try {
    return JSON.parse(readFileSync(workerFactsPath(agentId), 'utf8'))?.readOnly === false;
  } catch {
    return false;
  }
}

/** Workers can commit in linked worktrees without gaining network access (PAN-6595). */
export function codexWorkerCommitSandbox(
  sandboxMode: CodexLaunchPermissions['sandboxMode'],
  cwd: string | undefined,
): CodexSandboxWorkspaceWrite | undefined {
  if (sandboxMode !== 'workspace-write' || !cwd) return undefined;
  // Stop at the nearest repository, even when its .git is a standalone directory.
  let checkout = resolve(cwd);
  while (!existsSync(join(checkout, '.git')) && dirname(checkout) !== checkout) {
    checkout = dirname(checkout);
  }
  const roots = new Set([checkout, ...childDirectories(cwd)].flatMap(linkedWorktreeGitRoots));
  return roots.size ? { networkAccess: false, writableRoots: [...roots] } : undefined;
}

/** A polyrepo workspace holds one linked worktree per child repository. */
function childDirectories(workspacePath: string): string[] {
  try {
    return readdirSync(workspacePath, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules')
      .map(entry => join(workspacePath, entry.name));
  } catch {
    return [];
  }
}

/** For a linked worktree: its own git dir and the common dir's `objects`, `refs` and `logs`. Empty for anything else. */
function linkedWorktreeGitRoots(checkout: string): string[] {
  let pointer: string;
  let common: string;
  try {
    pointer = readFileSync(join(checkout, '.git'), 'utf8');
  } catch {
    return [];
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer);
  if (!match) return [];
  const gitDir = isAbsolute(match[1]!) ? match[1]! : resolve(checkout, match[1]!);
  try {
    common = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
  } catch {
    return [];
  }
  const commonDir = isAbsolute(common) ? common : resolve(gitDir, common);
  return [gitDir, ...GIT_COMMON_WRITABLE_ENTRIES.map(entry => join(commonDir, entry))];
}
