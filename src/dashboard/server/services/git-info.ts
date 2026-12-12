/**
 * Git info enricher (PAN-1523)
 *
 * Derives branch + worktree-status for an absolute filesystem path. Used to
 * surface branch/worktree chips on conversation rows, conversation terminals,
 * and agent terminals.
 *
 * Two enricher entrypoints with different semantics:
 *   - resolveConversationGitInfo() — best-effort: returns null branch when
 *     the path isn't a git repo. Used for conversations whose cwd can be
 *     anywhere.
 *   - resolveAgentGitInfo() — verifies a work-agent workspace against its
 *     expected feature branch. Reports drift and missing-workspace state
 *     because both are silent failure modes today.
 *
 * Cache: in-memory, keyed by absolute path and invalidated when the mtime of
 * <path>/.git/HEAD changes. Every read still stats HEAD, so a checkout under a
 * live conversation is picked up immediately. A healthy checkout (primary,
 * linked worktree or detached HEAD whose sha resolves) is read from disk with
 * no git process (PAN-6185); otherwise the fallback is one `git rev-parse`.
 * Concurrent cold reads of one path share one read.
 *
 * All I/O is async (execFile / fs.promises). No execSync, no readFileSync.
 */

import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { readGitDirs, readHeadFs } from '../../../lib/git/git-dir-fs.js';

const execFileAsync = promisify(execFile);

const GIT_INFO_TIMEOUT_MS = 2_000;

export interface ConversationGitInfo {
  /** Current branch (HEAD), null if cwd is not a git repo. */
  branch: string | null;
  /** True when cwd points at a secondary git worktree (not the primary checkout). */
  isWorktree: boolean;
}

export interface AgentGitInfo {
  /** Current branch (HEAD), null if the workspace path is missing or not a git repo. */
  actualBranch: string | null;
  /** True when actualBranch differs from the expected feature branch. */
  branchDrifted: boolean;
  /** True when the workspacePath does not exist on disk, or is no longer a git worktree. */
  workspaceMissing: boolean;
}

interface CacheEntry {
  value: ConversationGitInfo;
  headMtimeMs: number;
}

const cache = new Map<string, CacheEntry>();

const inFlight = new Map<string, Promise<ConversationGitInfo>>();

/** The mtime of the working tree's HEAD (in its per-worktree git dir), or null when there is none. */
async function readHeadMtimeMs(absPath: string): Promise<number | null> {
  const dirs = await readGitDirs(absPath);
  if (dirs === null) return null;
  try {
    return (await stat(join(dirs.gitDir, 'HEAD'))).mtimeMs;
  } catch {
    return null;
  }
}

const HEADS_PREFIX = 'refs/heads/';

/** Branch and worktree status from disk; null when only git can answer (unborn, reftable, odd HEAD). */
async function readGitInfoDirect(absPath: string): Promise<ConversationGitInfo | null> {
  const [dirs, head] = await Promise.all([readGitDirs(absPath), readHeadFs(absPath)]);
  if (!dirs || !head || head.sha === null) return null;
  if (head.symref === null) return { branch: 'HEAD', isWorktree: dirs.linked };
  if (!head.symref.startsWith(HEADS_PREFIX)) return null;
  return { branch: head.symref.slice(HEADS_PREFIX.length), isWorktree: dirs.linked };
}

async function readGitInfoFresh(absPath: string): Promise<ConversationGitInfo> {
  const result = await execFileAsync('git', ['-C', absPath, 'rev-parse', '--abbrev-ref', 'HEAD', '--git-common-dir', '--git-dir'], {
    encoding: 'utf-8',
    timeout: GIT_INFO_TIMEOUT_MS,
  }).catch(() => null);
  if (!result) return { branch: null, isWorktree: false };
  const [rawBranch = '', rawCommon = '', rawGitDir = ''] = result.stdout.trim().split('\n').map((line) => line.trim());
  // A secondary worktree has `git-dir` !== `git-common-dir` (worktree-specific
  // dir lives at <primary>/.git/worktrees/<name>; common dir is <primary>/.git).
  const isWorktree = rawCommon !== '' && rawGitDir !== '' && resolve(absPath, rawCommon) !== resolve(absPath, rawGitDir);
  return { branch: rawBranch || null, isWorktree };
}

/**
 * Resolve branch + worktree status for a conversation cwd. Cached until the
 * HEAD mtime changes.
 */
export async function resolveConversationGitInfo(absPath: string): Promise<ConversationGitInfo> {
  const headMtimeMs = await readHeadMtimeMs(absPath);
  if (headMtimeMs === null) {
    return { branch: null, isWorktree: false };
  }

  const cached = cache.get(absPath);
  if (cached && cached.headMtimeMs === headMtimeMs) {
    return cached.value;
  }

  let pending = inFlight.get(absPath);
  if (!pending) {
    pending = (async () => {
      const value = (await readGitInfoDirect(absPath)) ?? (await readGitInfoFresh(absPath));
      cache.set(absPath, { value, headMtimeMs });
      return value;
    })().finally(() => {
      inFlight.delete(absPath);
    });
    inFlight.set(absPath, pending);
  }
  return pending;
}

/**
 * Resolve drift + missing-workspace state for a work-agent workspace.
 * `expectedBranch` is the deterministic feature/<issue-id> branch from
 * resource-discovery. Reuses the conversation cache for the branch read,
 * then layers drift detection on top.
 */
export async function resolveAgentGitInfo(
  workspacePath: string,
  expectedBranch: string,
): Promise<AgentGitInfo> {
  const info = await resolveConversationGitInfo(workspacePath);
  if (info.branch === null) {
    // No .git/HEAD, or HEAD exists but git cannot read it — missing, corrupt or stale worktree.
    return {
      actualBranch: null,
      branchDrifted: false,
      workspaceMissing: true,
    };
  }

  return {
    actualBranch: info.branch,
    branchDrifted: info.branch !== expectedBranch,
    workspaceMissing: false,
  };
}

/** Test-only: reset the cache between unit tests. */
export function _resetGitInfoCacheForTests(): void {
  cache.clear();
  inFlight.clear();
}
