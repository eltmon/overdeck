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
 * Async process execution only: the dashboard server calls this.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface RepoState {
  /** Full HEAD sha, '' when the repository has no commits. */
  head: string;
  /** Branch name, null when HEAD is detached or unborn. */
  branch: string | null;
  /** Raw `git status --porcelain=v2 -z --untracked-files=all` output, '' on failure. */
  status: string;
}

const REPO_STATE_TTL_MS = 5_000;
const REPO_STATE_CACHE_MAX = 128;
const STATUS_MAX_BUFFER = 64 * 1024 * 1024;

interface Entry {
  startedAt: number;
  state: Promise<RepoState>;
}

const entries = new Map<string, Entry>();

async function git(repoRoot: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', repoRoot, ...args], {
      encoding: 'utf8',
      maxBuffer: STATUS_MAX_BUFFER,
    });
    return stdout;
  } catch {
    return null;
  }
}

async function readState(repoRoot: string): Promise<RepoState> {
  const [head, abbrev, status] = await Promise.all([
    git(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(repoRoot, ['-c', 'core.quotePath=false', 'status', '--porcelain=v2', '-z', '--untracked-files=all']),
  ]);
  const branch = abbrev?.trim() ?? '';
  return {
    head: head?.trim() ?? '',
    branch: branch === '' || branch === 'HEAD' ? null : branch,
    status: status ?? '',
  };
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

export function __resetRepoStateForTests(): void {
  entries.clear();
}
