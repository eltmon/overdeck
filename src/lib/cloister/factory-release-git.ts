/**
 * PAN-6518: correlate a deployed revision with the merged changes, by ancestry.
 *
 * Role (D-5): in the project's main checkout, {@link fetchBaseBranch} updates
 * `origin/<base>`, {@link isAncestor} decides whether a commit is on the base
 * branch or inside a deployment, and {@link changesBetween} lists the
 * first-parent commits a deployment added since the previous one (at most 50).
 * PAN-6519: {@link mergeCommitsSince} lists the issue merges on the base branch
 * since a time, for the delivery metrics' merge time (it never fetches).
 *
 * Every git call is an async `execFile` (never `execSync`) with an environment
 * copied from `process.env` and passed through `applyGitRepoExecGuard`, so
 * repository hooks and fsmonitor commands never run. Commit subjects are
 * untrusted text: they are redacted and cut to 200 characters, and only an
 * issue ID and a PR number are parsed out of them. An argument that starts with
 * `-` is refused so a value can never be read as a git option.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { hostGitEnv } from '../git/folder-git.js';
import { applyGitRepoExecGuard } from '../git-repo-exec-guard.js';
import { redactSensitiveText } from '../secret-redaction.js';
import { execFileRead } from '../spawn-helper/client.js';
import { throughGitDoor } from '../network/git-network.js';
import { RALLY_ID } from '../issue-id-pattern.js';

export interface ReleaseChange {
  sha: string;
  subject: string;
  issueId: string | null;
  pr: number | null;
}

/** Runs git; a non-zero exit is a result (`code`), not an error. A process that could not run or timed out is `code: -1`. */
export interface GitRunner {
  (args: string[], cwd: string, timeoutMs: number): Promise<{ stdout: string; code: number }>;
}

const FETCH_TIMEOUT_MS = 30_000;
const GIT_TIMEOUT_MS = 15_000;
const MAX_CHANGES = 50;
const MAX_SUBJECT_CHARS = 200;
const ISSUE_PATTERN = new RegExp(`^(${RALLY_ID}(?=:)|[A-Z]+-\\d+)[:\\s]`);
const PR_PATTERN = /\(#(\d+)\)\s*$/;

const execFileAsync = promisify(execFile);
/** Only these start in the spawn helper (PAN-7253); the fetch writes. */
const GIT_READS = new Set(['log', 'merge-base', 'rev-parse']);

export const defaultGit: GitRunner = async (args, cwd, timeoutMs) => {
  const base = await hostGitEnv(cwd).then((pinned) => pinned ?? process.env, () => null);
  if (base === null) return { stdout: '', code: -1 }; // git is refused in this folder
  const env: NodeJS.ProcessEnv = { ...base };
  applyGitRepoExecGuard(env);
  const options = { cwd, env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf-8' as const };
  try {
    const { stdout } = await (args[0] === 'fetch' ? throughGitDoor(cwd, args, () => execFileAsync('git', args, options)) : (GIT_READS.has(args[0]!) ? execFileRead : execFileAsync)('git', args, options));
    return { stdout, code: 0 };
  } catch (error) {
    const { code, killed, stdout } = error as { code?: unknown; killed?: boolean; stdout?: string };
    return { stdout: stdout ?? '', code: typeof code === 'number' && killed !== true ? code : -1 };
  }
};

function unsafe(...values: string[]): boolean {
  return values.some((value) => value === '' || value.startsWith('-'));
}

/** `git fetch origin <base>`: true when it succeeded. */
export async function fetchBaseBranch(repoRoot: string, baseBranch: string, git: GitRunner = defaultGit): Promise<boolean> {
  if (unsafe(baseBranch)) return false;
  const { code } = await git(['fetch', '--quiet', 'origin', baseBranch], repoRoot, FETCH_TIMEOUT_MS);
  return code === 0;
}

/** `git merge-base --is-ancestor`: exit 0 → true, exit 1 → false, anything else (unknown commit, git failure) → null. */
export async function isAncestor(
  repoRoot: string,
  ancestor: string,
  descendant: string,
  git: GitRunner = defaultGit,
): Promise<boolean | null> {
  if (unsafe(ancestor, descendant)) return null;
  const { code } = await git(['merge-base', '--is-ancestor', ancestor, descendant], repoRoot, GIT_TIMEOUT_MS);
  if (code === 0) return true;
  if (code === 1) return false;
  return null;
}

/** Redacts and cuts a commit subject, and parses `ABC-12:` / `ABC-12 ` at the start and a trailing `(#34)`. */
export function parseChangeSubject(sha: string, subject: string): ReleaseChange {
  const issueId = ISSUE_PATTERN.exec(subject)?.[1] ?? null;
  const prMatch = PR_PATTERN.exec(subject);
  const pr = prMatch ? Number(prMatch[1]) : null;
  return {
    sha,
    subject: redactSensitiveText(subject).slice(0, MAX_SUBJECT_CHARS),
    issueId,
    pr: pr !== null && Number.isSafeInteger(pr) ? pr : null,
  };
}

/**
 * The first-parent commits of `previousSha..sha`, newest first, at most 50
 * (`truncated` when there were more). With no previous deployment only `sha`
 * itself is listed. Throws when git fails, so the caller can record the error.
 */
export async function changesBetween(
  repoRoot: string,
  previousSha: string | null,
  sha: string,
  git: GitRunner = defaultGit,
): Promise<{ changes: ReleaseChange[]; truncated: boolean }> {
  if (unsafe(sha) || (previousSha !== null && unsafe(previousSha))) throw new Error('unsafe revision');
  const range = previousSha === null ? [sha] : [`${previousSha}..${sha}`];
  const limit = previousSha === null ? 1 : MAX_CHANGES + 1;
  const { stdout, code } = await git(
    ['log', '--first-parent', '--format=%H%x1f%s', '-n', String(limit), ...range, '--'],
    repoRoot,
    GIT_TIMEOUT_MS,
  );
  if (code !== 0) throw new Error(`git log failed (exit ${code})`);
  const lines = stdout.split('\n').filter((line) => line.includes('\x1f'));
  const changes = lines.slice(0, MAX_CHANGES).map((line) => {
    const separator = line.indexOf('\x1f');
    return parseChangeSubject(line.slice(0, separator), line.slice(separator + 1));
  });
  return { changes, truncated: lines.length > MAX_CHANGES };
}

export interface MergeCommit {
  sha: string;
  issueId: string;
  /** Committer time, epoch ms. */
  committedAt: number;
}

/**
 * PAN-6519 (D-3): the first-parent commits on `origin/<baseBranch>` committed
 * at or after `sinceMs` whose subject starts with an issue id, newest first.
 * When git does not know `origin/<baseBranch>` (exit 128) it reads
 * `<baseBranch>` instead, so passing `refs/heads/<base>` reads the local
 * branch. It never fetches. Throws on any other git failure and on a base that
 * starts with `-`.
 */
export async function mergeCommitsSince(
  repoRoot: string,
  baseBranch: string,
  sinceMs: number,
  git: GitRunner = defaultGit,
): Promise<MergeCommit[]> {
  if (unsafe(baseBranch)) throw new Error('unsafe base branch');
  const since = `--since=@${Math.max(0, Math.floor(sinceMs / 1000))}`;
  const run = (ref: string) => git(['log', '--first-parent', since, '--format=%H%x1f%ct%x1f%s', ref, '--'], repoRoot, GIT_TIMEOUT_MS);
  let result = await run(`origin/${baseBranch}`);
  if (result.code === 128) result = await run(baseBranch);
  if (result.code !== 0) throw new Error(`git log failed (exit ${result.code})`);
  const commits: MergeCommit[] = [];
  for (const line of result.stdout.split('\n')) {
    const [sha, seconds, ...rest] = line.split('\x1f');
    if (!sha || seconds === undefined || rest.length === 0) continue;
    const issueId = parseChangeSubject(sha, rest.join('\x1f')).issueId;
    const committedAt = Number(seconds) * 1000;
    if (issueId === null || !Number.isFinite(committedAt)) continue;
    commits.push({ sha, issueId, committedAt });
  }
  return commits;
}
