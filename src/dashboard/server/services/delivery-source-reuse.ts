/**
 * PAN-7371: what the delivery metrics keep of git and the spec files between
 * two reads, so that a read opens only what changed.
 *
 * Merge commits are kept by the commit the branch points at, and the log is read
 * from that commit, not from the branch name. Another tip reads the whole log
 * again instead of adding to the kept list, which would go wrong after a
 * rewritten branch. A shallow clone keeps nothing: `git fetch --unshallow` adds
 * merges and leaves the tip as it was.
 */
import { stat } from 'node:fs/promises';

import { defaultGit, mergeCommitsSince, type GitRunner, type MergeCommit } from '../../../lib/cloister/factory-release-git.js';

const TIP_TIMEOUT_MS = 15_000;

interface KeptCommits {
  tip: string;
  sinceMs: number;
  commits: MergeCommit[];
}

interface Tip {
  sha: string;
  /** False in a shallow clone, whose log at one commit can still grow. */
  complete: boolean;
}

/** The commit `mergeCommitsSince` starts at: `origin/<ref>`, else `<ref>`; null when git gives neither. */
async function branchTip(repoRoot: string, ref: string, git: GitRunner): Promise<Tip | null> {
  if (ref.startsWith('-')) return null; // never an option of git; mergeCommitsSince refuses it
  for (const name of [`origin/${ref}`, ref]) {
    const args = ['rev-parse', '--is-shallow-repository', '--verify', '--quiet', `${name}^{commit}`];
    const { stdout, code } = await git(args, repoRoot, TIP_TIMEOUT_MS);
    // For an unknown name git prints the shallow answer only and exits 1.
    const [shallow, sha] = stdout.trim().split('\n');
    if (code === 0 && sha) return { sha, complete: shallow === 'false' };
    if (code === -1) return null; // git did not run, which says nothing about this name
  }
  return null;
}

/**
 * `mergeCommitsSince` that runs no `git log` while the branch tip is the one it
 * read last. A shallow clone runs it every time.
 */
export function createMergeCommitReader(
  git: GitRunner = defaultGit,
): (repoRoot: string, ref: string, sinceMs: number) => Promise<MergeCommit[]> {
  const kept = new Map<string, KeptCommits>();
  return async (repoRoot, ref, sinceMs) => {
    const key = `${repoRoot}\n${ref}`;
    const tip = await branchTip(repoRoot, ref, git);
    const last = kept.get(key);
    if (tip?.complete && last?.tip === tip.sha && last.sinceMs <= sinceMs) {
      // Git compares whole seconds.
      const from = Math.floor(sinceMs / 1000) * 1000;
      return last.commits.filter((commit) => commit.committedAt >= from);
    }
    // The sha, so that the list belongs to the tip even when the branch moves meanwhile.
    // git knows no `origin/<sha>`, so mergeCommitsSince falls back to the sha itself.
    const commits = await mergeCommitsSince(repoRoot, tip?.sha ?? ref, sinceMs, git);
    if (tip?.complete) kept.set(key, { tip: tip.sha, sinceMs, commits });
    return commits;
  };
}

/** `<mtimeMs>:<size>` of a spec file, or null when it cannot be read. */
export async function specStamp(path: string): Promise<string | null> {
  try {
    const { mtimeMs, size } = await stat(path);
    return `${mtimeMs}:${size}`;
  } catch {
    return null;
  }
}
