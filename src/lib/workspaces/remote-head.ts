/**
 * PAN-7440: what GitHub is known to have as the head of a checkout's remote
 * branch, so a workspace page fetches only after a change.
 *
 * It reads what the GitHub reader of this process confirmed and asks nobody.
 * Null means that nobody knows: no open pull request, no GitHub remote, a peer
 * dashboard, or nothing confirmed since the start. It never means "unchanged".
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { hostGitEnv } from '../git/folder-git.js';
import { gitHubLocalState } from '../github-state/local-state.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 15_000;
/** A remote's address hardly ever changes. */
const REPOSITORY_KEPT_MS = 10 * 60_000;

export interface KnownRemoteHead {
  /** The commit GitHub has. */
  head: string;
  /** The commit the tracking ref names here. */
  tracking: string;
  /** When GitHub last confirmed `head` (ms). */
  confirmedAt: number;
}

const repositories = new Map<string, { repository: string | null; at: number }>();

/** The trimmed output, or null when git failed or said nothing. */
async function git(path: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd: path, env: await hostGitEnv(path), encoding: 'utf-8', timeout: GIT_TIMEOUT_MS });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** `owner/repo` of a remote on github.com, null for any other. */
async function repositoryOf(path: string, remote: string): Promise<string | null> {
  const key = `${path}\0${remote}`;
  const kept = repositories.get(key);
  if (kept && Date.now() - kept.at < REPOSITORY_KEPT_MS) return kept.repository;
  const match = (await git(path, ['remote', 'get-url', remote]))?.match(/github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/);
  const repository = match ? `${match[1]}/${match[2]}` : null;
  repositories.set(key, { repository, at: Date.now() });
  return repository;
}

/** `upstreamRef`: the ref the checkout is compared with, such as `origin/feature/x` or `origin/HEAD`. */
export async function knownRemoteHead(path: string, upstreamRef: string): Promise<KnownRemoteHead | null> {
  const local = gitHubLocalState();
  const slash = upstreamRef.indexOf('/');
  if (!local || slash < 1) return null;
  const [remote, branch] = [upstreamRef.slice(0, slash), upstreamRef.slice(slash + 1)];
  const repository = await repositoryOf(path, remote);
  if (repository === null) return null;

  let known: { head: string; confirmedAt: number } | null = null;
  if (branch === 'HEAD' || (await git(path, ['symbolic-ref', `refs/remotes/${remote}/HEAD`])) === `refs/remotes/${upstreamRef}`) {
    const answer = local.defaultBranch(repository);
    known = answer && { head: answer.value.sha, confirmedAt: answer.confirmedAt };
  } else {
    const answer = local.pullRequestByHead(repository, branch);
    // The head of a finished pull request stays as it was, whatever the branch does.
    if (answer?.value.state === 'open' && !answer.value.fromFork && answer.value.headSha) known = { head: answer.value.headSha, confirmedAt: answer.confirmedAt };
  }
  if (!known) return null;
  const tracking = await git(path, ['rev-parse', '--verify', '--quiet', upstreamRef]);
  return tracking === null ? null : { ...known, tracking };
}
