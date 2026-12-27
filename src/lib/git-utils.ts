/**
 * Git utilities for handling common git operations and recovery
 */

import { existsSync, unlinkSync, readdirSync } from 'fs';
import { join } from 'path';
import {
  execFile,
  type ChildProcess,
  type ExecException,
} from 'child_process';
import { promisify } from 'util';
import { execFileRead } from './spawn-helper/client.js';

const execFileAsync = promisify(execFile);
const DEFAULT_PROCESS_PROBE_TIMEOUT_MS = 30_000;

/**
 * The ONE branch-name validator for config- and operator-supplied branch values
 * (PR #3872 round 2, CWE-78 residual). argv form stops shell injection but NOT
 * refspec abuse: `git fetch origin -- <name>` still parses <name> as a refspec,
 * so '+refs/heads/main:refs/heads/pwned' would update a local ref. Validate
 * every such value with `git check-ref-format --branch` before it reaches a
 * git command.
 */
export async function isValidBranchName(name: string): Promise<boolean> {
  if (!name || name.length > 255) return false;
  try {
    await execFileAsync('git', ['check-ref-format', '--branch', name], { encoding: 'utf-8', timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

/** Throw when a branch value fails isValidBranchNamePromise — the rejection every fetch gate uses. */
export async function assertValidBranchName(name: string, context: string): Promise<void> {
  if (!(await isValidBranchName(name))) {
    throw new Error(`Invalid branch name for ${context}: ${JSON.stringify(name)} — refusing to run git with it`);
  }
}

export interface StaleLockCleanupOptions {
  signal?: AbortSignal;
  processProbeTimeoutMs?: number;
  /**
   * PAN-6702: the repository's git dir, found from the registered checkout (`trustedGitEnv`),
   * so the cleanup never follows the workspace's `.git` entry. `<repoPath>/.git` when unset.
   */
  gitDir?: string;
}

type GitProcessProbeResult =
  | { status: 'running' | 'idle' }
  | { status: 'inconclusive'; reason: string };

class ProcessProbeTerminationError extends Error {
  constructor(
    public readonly command: string,
    public readonly kind: 'abort' | 'timeout',
    public readonly budgetMs: number,
  ) {
    super(kind === 'abort'
      ? `${command} was cancelled`
      : `${command} timed out after ${budgetMs / 1_000}s`);
    this.name = 'ProcessProbeTerminationError';
  }
}

const execFileDetached = execFile as unknown as (
  file: string,
  args: string[],
  options: { cwd: string; encoding: BufferEncoding; detached: boolean },
  callback: (error: ExecException | null, stdout: string, stderr: string) => void,
) => ChildProcess;

function killProcessTree(child: ChildProcess | undefined): void {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') child.kill('SIGKILL');
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* process already exited */ }
  }
}

function runProcessProbe(
  file: string,
  args: string[],
  repoPath: string,
  options: Required<Pick<StaleLockCleanupOptions, 'processProbeTimeoutMs'>>
    & Pick<StaleLockCleanupOptions, 'signal'>,
): Promise<string> {
  const command = `${file} ${args.join(' ')}`;
  if (options.signal?.aborted) {
    return Promise.reject(new ProcessProbeTerminationError(
      command,
      'abort',
      options.processProbeTimeoutMs,
    ));
  }

  return new Promise((resolve, reject) => {
    let child: ChildProcess | undefined;
    let termination: 'abort' | 'timeout' | undefined;
    const terminate = (kind: 'abort' | 'timeout') => {
      if (termination) return;
      termination = kind;
      killProcessTree(child);
    };
    const timeout = setTimeout(
      () => terminate('timeout'),
      options.processProbeTimeoutMs,
    );
    const onAbort = () => terminate('abort');
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child = execFileDetached(file, args, {
      cwd: repoPath,
      encoding: 'utf-8',
      detached: process.platform !== 'win32',
    }, (error, stdout, stderr) => {
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', onAbort);
      if (termination) {
        reject(Object.assign(new ProcessProbeTerminationError(
          command,
          termination,
          options.processProbeTimeoutMs,
        ), { stdout, stderr }));
      } else if (error) {
        reject(Object.assign(error, { stdout, stderr }));
      } else {
        resolve(stdout);
      }
    });

    if (options.signal?.aborted) terminate('abort');
  });
}

function probeErrorReason(command: string, error: unknown): string {
  if (error instanceof ProcessProbeTerminationError) return error.message;
  const message = error instanceof Error ? error.message : String(error);
  return `${command} failed: ${message}`;
}

/** Check whether a repository has active Git processes without guessing on probe failure. */
async function hasRunningGitProcesses(
  repoPath: string,
  options: StaleLockCleanupOptions,
): Promise<GitProcessProbeResult> {
  const probeOptions = {
    signal: options.signal,
    processProbeTimeoutMs:
      options.processProbeTimeoutMs ?? DEFAULT_PROCESS_PROBE_TIMEOUT_MS,
  };

  try {
    const stdout = await runProcessProbe(
      'fuser',
      [options.gitDir ?? join(repoPath, '.git')],
      repoPath,
      probeOptions,
    );
    return { status: stdout.trim() ? 'running' : 'idle' };
  } catch (error) {
    const code = (error as { code?: number | string } | null)?.code;
    if (code === 1) return { status: 'idle' };
    if (code !== 127 && code !== 'ENOENT') {
      return { status: 'inconclusive', reason: probeErrorReason('fuser', error) };
    }
  }

  try {
    const stdout = await runProcessProbe(
      'ps',
      ['-eo', 'args='],
      repoPath,
      probeOptions,
    );
    const running = stdout.split('\n').some((line) =>
      line.includes('git') && line.includes(repoPath));
    return { status: running ? 'running' : 'idle' };
  } catch (error) {
    return { status: 'inconclusive', reason: probeErrorReason('ps', error) };
  }
}

/**
 * Find all git lock files in a repository's git dir. A linked worktree's own git dir is skipped:
 * its `.git` is a file, so this never found a lock there, and a trusted git dir keeps it that way.
 */
function findGitLockFiles(gitDir: string): string[] {
  const lockFiles: string[] = [];
  if (existsSync(join(gitDir, 'gitdir'))) return lockFiles;

  // Check for index.lock in .git directory
  const indexLock = join(gitDir, 'index.lock');
  if (existsSync(indexLock)) {
    lockFiles.push(indexLock);
  }

  // Check for ref locks in .git/refs
  const refsDir = join(gitDir, 'refs');
  if (existsSync(refsDir)) {
    const findLocksRecursive = (dir: string) => {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          findLocksRecursive(fullPath);
        } else if (entry.name.endsWith('.lock')) {
          lockFiles.push(fullPath);
        }
      }
    };
    try {
      findLocksRecursive(refsDir);
    } catch {
      // Ignore errors reading refs directory
    }
  }

  return lockFiles;
}

/**
 * Remove stale `*.lock` files in `.git/` when no git process holds the repo.
 * Per-file failures are reported in `errors`; it rejects only when lock removal
 * throws unexpectedly (e.g. permission denied at unlink).
 */
export async function cleanupStaleLocks(
  repoPath: string,
  options: StaleLockCleanupOptions = {},
): Promise<{
  found: string[];
  removed: string[];
  errors: Array<{ file: string; error: string }>;
}> {
  const result = {
    found: [] as string[],
    removed: [] as string[],
    errors: [] as Array<{ file: string; error: string }>,
  };

  // Find all lock files
  const lockFiles = findGitLockFiles(options.gitDir ?? join(repoPath, '.git'));
  result.found = lockFiles;

  if (lockFiles.length === 0) {
    return result;
  }

  const processProbe = await hasRunningGitProcesses(repoPath, options);

  if (processProbe.status === 'running') {
    result.errors.push({
      file: 'N/A',
      error: 'Git processes are running - not safe to remove locks',
    });
    return result;
  }
  if (processProbe.status === 'inconclusive') {
    result.errors.push({
      file: 'N/A',
      error: `Could not verify Git process state: ${processProbe.reason}`,
    });
    return result;
  }

  // Remove stale lock files
  for (const lockFile of lockFiles) {
    try {
      unlinkSync(lockFile);
      result.removed.push(lockFile);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      result.errors.push({ file: lockFile, error: msg });
    }
  }

  return result;
}

export interface WorkspaceHeadAnchorEntry {
  repoKey: string;
  sha: string;
}

export type WorkspaceGitShow = (
  repoPath: string,
  sha: string,
  args: string[],
) => Promise<string>;

/**
 * Parse a polyrepo head anchor such as `fe@<sha> api@<sha>`.
 * Plain single-repo refs return null. Malformed composite anchors fail before
 * any caller can accidentally pass the whitespace-containing value to git.
 */
export function parseWorkspaceHeadAnchor(anchor: string): WorkspaceHeadAnchorEntry[] | null {
  const normalized = anchor.trim();
  if (!normalized.includes('@')) {
    if (/\s/.test(normalized)) {
      throw new Error(`Invalid workspace head anchor: ${anchor}`);
    }
    return null;
  }

  const entries = normalized.split(/\s+/).map((token) => {
    const match = /^([^@\s]+)@([0-9a-fA-F]{40,64})$/.exec(token);
    if (!match) {
      throw new Error(`Invalid workspace head anchor token '${token}' in '${anchor}'`);
    }
    return { repoKey: match[1], sha: match[2] };
  });

  return entries;
}

/**
 * Render `git show` for a single-repo ref or every entry in a polyrepo anchor.
 * Composite entries are resolved to their nested worktree and labeled using
 * the same repo-section convention as review and inspect diff summaries.
 */
export async function renderWorkspaceGitShow(
  issueId: string | undefined,
  workspacePath: string,
  anchor: string,
  args: string[],
  gitShow: WorkspaceGitShow,
): Promise<string> {
  const entries = parseWorkspaceHeadAnchor(anchor);
  if (!entries) return gitShow(workspacePath, anchor.trim(), args);
  if (!issueId) {
    throw new Error(`Cannot resolve composite workspace head anchor '${anchor}' without an issue id`);
  }

  const { resolveWorkspaceRepoRoots } = await import('./project-repos.js');
  const rootsByKey = new Map(
    resolveWorkspaceRepoRoots(issueId, workspacePath).map(root => [root.repoKey, root]),
  );

  const sections = await Promise.all(entries.map(async ({ repoKey, sha }) => {
    const root = rootsByKey.get(repoKey);
    if (!root) {
      throw new Error(`Composite workspace head anchor repo '${repoKey}' was not found in ${workspacePath}`);
    }
    const diff = await gitShow(root.dir, sha, args);
    return `── ${repoKey} ──\n${diff.trimEnd()}`;
  }));

  return sections.join('\n');
}

declare const headAnchorBrand: unique symbol;

/** A producer-issued snapshot of every code HEAD in a workspace. */
export type HeadAnchor = string & { readonly [headAnchorBrand]: true };

export function parseCompositeSnapshot(snapshot: string | undefined): Map<string, string> {
  const heads = new Map<string, string>();
  if (!snapshot) return heads;
  for (const token of snapshot.split(/\s+/)) {
    const separator = token.lastIndexOf('@');
    if (separator <= 0 || separator === token.length - 1) continue;
    heads.set(token.slice(0, separator), token.slice(separator + 1));
  }
  return heads;
}

export function formatAnchorShort(anchor: string): string {
  return anchor.split(/\s+/).map((token) => {
    const separator = token.lastIndexOf('@');
    if (separator <= 0 || separator === token.length - 1) return token.substring(0, 8);
    return `${token.slice(0, separator)}@${token.slice(separator + 1, separator + 9)}`;
  }).join(' ');
}

/**
 * Snapshot the code HEAD(s) of a workspace for drift comparison (PAN-2948).
 *
 * Monorepo: returns the workspace HEAD SHA (unchanged behavior). Polyrepo:
 * returns a composite `fe@<sha> api@<sha>` over the sub-repo worktrees —
 * the wrapper repo at the workspace root is a one-commit artifacts repo whose
 * SHA never changes, so snapshotting it makes every drift comparison
 * (reviewedAtCommit vs lastVerifiedCommit, reviewer verdict anchors) report
 * "no drift" forever. Composite snapshots compare equal iff every sub-repo
 * head is unchanged; consumers that try to use the anchor as a git ref fail
 * the ref lookup and fall back to their conservative full-rerun path.
 *
 * Its branded return value is the only legitimate source for reviewedAtCommit,
 * lastVerifiedCommit, and roleRunHead. Persisted values never regain that brand
 * (the rehydrate helper had no caller and was removed in PAN-3958 CH-8).
 *
 * PAN-6772: each root's HEAD is read through the git dir the registered
 * checkout records for it (`workspaceRootGitEnv`), never through the root's own
 * `.git` file, which an isolated agent can replace with one naming a repository
 * of its own. A root that is no worktree of its registered checkout yields no
 * snapshot, like a degraded resolution. `resolveGitEnv` is a test seam.
 */
export async function snapshotWorkspaceHeads(
  issueId: string,
  workspacePath: string,
  resolveGitEnv?: (issueId: string, root: { repoKey: string; dir: string }) => Promise<NodeJS.ProcessEnv>,
): Promise<HeadAnchor | undefined> {
  // Dynamic import: project-repos → projects sits above this low-level module
  // in the layering; a static edge here would risk a require cycle.
  const { resolveWorkspaceRepoRoots } = await import('./project-repos.js');
  const { layoutOfRoot } = await import('./workspace-root-layout.js');
  const gitEnvFor = resolveGitEnv ?? (await import('./git/trusted-git-env.js')).workspaceRootGitEnv;
  const roots = resolveWorkspaceRepoRoots(issueId, workspacePath);
  // PAN-3254: a degraded polyrepo resolution would snapshot the wrapper repo,
  // whose HEAD never moves — every drift comparison against a real composite
  // anchor then false-drifts forever (426 review cycles on MIN-901). No
  // snapshot → consumers take their conservative unreadable/skip path.
  if (roots.some(root => root.degradedPolyrepo)) return undefined;
  // PAN-6944: a members workspace is composite too (`service@<sha> deploy@<sha>`),
  // and its key-to-head map must be complete and ordered: a missing or
  // unreadable member throws, so no partial anchor can back an approval that
  // never saw that member move.
  const composite = roots.some(root => layoutOfRoot(root) !== 'single');
  const members = roots.some(root => layoutOfRoot(root) === 'members');
  const incomplete = (repoKey: string, why: string): Error =>
    new Error(`Cannot snapshot the heads of ${issueId}: member ${repoKey} ${why}; every member worktree must be present and readable`);
  const heads: string[] = [];
  for (const root of roots) {
    // PAN-5932: a root with no `.git` entry is not a worktree (a metadata-only
    // dir); git there would read the enclosing repository's HEAD.
    if (!existsSync(join(root.dir, '.git'))) {
      if (members) throw incomplete(root.repoKey, `has no worktree at ${root.dir}`);
      continue;
    }
    let env: NodeJS.ProcessEnv;
    try {
      env = await gitEnvFor(issueId, root);
    } catch (error) {
      if (members) throw incomplete(root.repoKey, `is not a trusted worktree (${error instanceof Error ? error.message : String(error)})`);
      return undefined;
    }
    try {
      const { stdout } = await execFileRead('git', ['rev-parse', 'HEAD'], { cwd: root.dir, encoding: 'utf-8', timeout: 10_000, env });
      const sha = stdout.trim();
      if (sha) heads.push(composite ? `${root.repoKey}@${sha}` : sha);
      else if (members) throw incomplete(root.repoKey, 'has no HEAD');
    } catch (error) {
      // Unreadable root: omitted from a single or wrapper snapshot; a members snapshot throws.
      if (members) throw error instanceof Error && error.message.startsWith('Cannot snapshot') ? error : incomplete(root.repoKey, 'has an unreadable HEAD');
    }
  }
  return heads.length > 0 ? heads.join(' ') as HeadAnchor : undefined;
}
