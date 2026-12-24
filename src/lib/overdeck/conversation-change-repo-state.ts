/**
 * Per-repository state shared by every conversation in that repository
 * (PAN-5812 FR-3): `HEAD` sha, branch name and `git status` output.
 *
 * The conversation-changes pump recomputes many conversations back to back,
 * and most of them sit in the same few repositories. One read serves every
 * caller for 5 s, and concurrent callers share one in-flight read.
 *
 * `notBefore` (epoch ms) bounds staleness from the caller's side: a stored or
 * in-flight read is reused only if it started at or after `notBefore`. The
 * changes service passes the transcript's `mtimeMs`, so a recompute caused by
 * the conversation's own edit never uses a status taken before that edit.
 *
 * One `git status --porcelain=v2 --branch` answers all three (PAN-6185), and
 * `readRepoHeadFast` reads the `HEAD` sha from disk with no git process.
 *
 * Async process execution only: the dashboard server calls this.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { backgroundExecFile } from '../background-exec.js';
import { gitEnvForFolder } from '../git/folder-git.js';
import { readHeadFs } from '../git/git-dir-fs.js';

const execFileAsync = promisify(execFile);

export interface RepoState {
  /** Full HEAD sha, '' when the repository has no commits. */
  head: string;
  /** Branch name, null when HEAD is detached or unborn. */
  branch: string | null;
  /** Raw `git status --porcelain=v2 -z --untracked-files=all` output without the `# ` header records, '' on failure. */
  status: string;
}

const REPO_STATE_TTL_MS = 5_000;
const REPO_STATE_CACHE_MAX = 256;
const STATUS_MAX_BUFFER = 64 * 1024 * 1024;

interface Entry {
  startedAt: number;
  state: Promise<RepoState>;
}

const entries = new Map<string, Entry>();

async function git(repoRoot: string, args: string[], atOnce: boolean): Promise<string | null> {
  try {
    const env = await gitEnvForFolder(repoRoot);
    const { stdout } = await (atOnce ? execFileAsync : backgroundExecFile)('git', ['-C', repoRoot, ...args], {
      // Without this `git status` takes the worktree's index.lock for a moment, and an agent's commit then fails.
      env: { ...(env ?? process.env), GIT_OPTIONAL_LOCKS: '0' },
      timeout: 60_000,
      maxBuffer: STATUS_MAX_BUFFER,
    });
    return stdout;
  } catch {
    return null;
  }
}

/** RepoState plus the commits ahead of the upstream; null when the branch has no upstream. */
export interface PorcelainV2BranchStatus extends RepoState {
  ahead: number | null;
}

/** `git status --porcelain=v2 --branch -z` output as a RepoState; header records are removed from `status`. */
export function parsePorcelainV2BranchStatus(raw: string): PorcelainV2BranchStatus {
  let oid = '';
  let headName = '';
  let ahead: number | null = null;
  const fields = raw.split('\0');
  let start = 0;
  while (start < fields.length && fields[start]!.startsWith('# ')) {
    const field = fields[start]!;
    if (field.startsWith('# branch.oid ')) oid = field.slice('# branch.oid '.length).trim();
    else if (field.startsWith('# branch.head ')) headName = field.slice('# branch.head '.length).trim();
    else if (field.startsWith('# branch.ab ')) {
      const match = /^# branch\.ab \+(\d+) -\d+$/.exec(field.trim());
      if (match) ahead = Number(match[1]);
    }
    start++;
  }
  const head = oid === '(initial)' ? '' : oid;
  // An unborn branch has no branch: the old `rev-parse --abbrev-ref HEAD` failed there.
  const branch = head === '' || headName === '' || headName === '(detached)' ? null : headName;
  return { head, branch, status: fields.slice(start).join('\0'), ahead };
}

async function readState(repoRoot: string, atOnce = false): Promise<RepoState> {
  const raw = await git(repoRoot, ['-c', 'core.quotePath=false', 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--ignore-submodules=dirty'], atOnce);
  return raw === null ? { head: '', branch: null, status: '' } : parsePorcelainV2BranchStatus(raw);
}

/** HEAD's sha read from disk with no git process, or null when the disk read cannot tell (callers then read git). */
export async function readRepoHeadFast(repoRoot: string): Promise<string | null> {
  return (await readHeadFs(repoRoot))?.sha ?? null;
}

/**
 * The repository's HEAD, branch and status, shared for 5 s. A stored read is
 * reused only if it started at or after `opts.notBefore`.
 */
export async function readRepoState(repoRoot: string, opts?: { notBefore?: number }): Promise<RepoState> {
  const notBefore = opts?.notBefore ?? 0;
  const now = Date.now();
  const hit = entries.get(repoRoot);
  if (hit && now - hit.startedAt < REPO_STATE_TTL_MS && hit.startedAt >= notBefore) return hit.state;

  const entry: Entry = { startedAt: now, state: readState(repoRoot) };
  entries.delete(repoRoot);
  entries.set(repoRoot, entry);
  if (entries.size > REPO_STATE_CACHE_MAX) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
  return entry.state;
}

/**
 * The state now, for a caller somebody waits for: a message to an agent, the start of a turn. It neither waits
 * behind the background limit (PAN-6176) nor joins a shared read that does.
 */
export function readRepoStateAtOnce(repoRoot: string): Promise<RepoState> {
  return readState(repoRoot, true);
}

export function __resetRepoStateForTests(): void {
  entries.clear();
}
