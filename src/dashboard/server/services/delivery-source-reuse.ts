/**
 * PAN-7371: what the delivery metrics keep of git and the spec files between
 * two reads, so that a read opens only what changed.
 *
 * Merge commits are kept by the commit the branch points at. Another tip reads
 * the whole log again instead of adding to the kept list, which would go wrong
 * after a rewritten branch.
 */
import { stat } from 'node:fs/promises';

import { defaultGit, mergeCommitsSince, type GitRunner, type MergeCommit } from '../../../lib/cloister/factory-release-git.js';

const TIP_TIMEOUT_MS = 15_000;

interface KeptCommits {
  tip: string;
  sinceMs: number;
  commits: MergeCommit[];
}

/** The commit `mergeCommitsSince` starts at: `origin/<ref>`, else `<ref>`; null when git gives neither. */
async function branchTip(repoRoot: string, ref: string, git: GitRunner): Promise<string | null> {
  if (ref.startsWith('-')) return null; // never an option of git; mergeCommitsSince refuses it
  for (const name of [`origin/${ref}`, ref]) {
    const { stdout, code } = await git(['rev-parse', '--verify', '--quiet', `${name}^{commit}`], repoRoot, TIP_TIMEOUT_MS);
    if (code === 0 && stdout.trim()) return stdout.trim();
    if (code === -1) return null; // git did not run, which says nothing about this name
  }
  return null;
}

/** `mergeCommitsSince` that runs no `git log` while the branch tip is the one it read last. */
export function createMergeCommitReader(
  git: GitRunner = defaultGit,
): (repoRoot: string, ref: string, sinceMs: number) => Promise<MergeCommit[]> {
  const kept = new Map<string, KeptCommits>();
  return async (repoRoot, ref, sinceMs) => {
    const key = `${repoRoot}\n${ref}`;
    const tip = await branchTip(repoRoot, ref, git);
    const last = kept.get(key);
    if (tip !== null && last?.tip === tip && last.sinceMs <= sinceMs) {
      // Git compares whole seconds.
      const from = Math.floor(sinceMs / 1000) * 1000;
      return last.commits.filter((commit) => commit.committedAt >= from);
    }
    const commits = await mergeCommitsSince(repoRoot, ref, sinceMs, git);
    if (tip !== null) kept.set(key, { tip, sinceMs, commits });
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
