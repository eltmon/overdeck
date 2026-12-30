/**
 * PAN-4291: skip the PR-cache forge lookup for a repo that can never answer
 * one — a project with no resolvable tracker, or a repo with no git remote
 * configured. Before this, `readRepoPullRequests` ran `gh pr list` for every
 * project on every cache refresh, including 5 projects with no git remote
 * (413 failed calls/hour) and projects the operator has otherwise skipped.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { backgroundExecFile } from '../background-exec.js';
import { createSettledTtlPromiseCache } from '../concurrency.js';
import { resolveGitCommonDir } from '../git/git-dir-fs.js';
import { RALLY_ID } from '../issue-id-pattern.js';
import { findProjectByPath } from '../projects.js';
import { projectStaysLocal } from '../projects/stays-local.js';
import { tryResolveProjectTrackerType } from '../project-tracker-type.js';
import { PR_LISTING_ACTIVE_TTL_MS, PR_LISTING_IDLE_TTL_MS, prListingIdleTtlMs } from './pr-freshness.js';

/** How long a repo's "has a git remote" answer is trusted. */
export const PR_CACHE_REMOTE_CHECK_TTL_MS = 10 * 60_000;

const cachedHasRemote = createSettledTtlPromiseCache<string, boolean>(PR_CACHE_REMOTE_CHECK_TTL_MS);

/**
 * `git remote` with empty stdout is a confirmed, cacheable "no remote". A
 * thrown exec (bad cwd, timeout, transient git failure) answers nothing about
 * the repo, so it is never cached as "no remote" — `createSettledTtlPromiseCache`
 * already drops a rejected load instead of caching it, and the rejection
 * propagates through `shouldListPullRequests` so the caller reads it as a
 * failed read (`null`), never as a false "no PRs" (`[]`).
 *
 * PAN-7746: with `plainFolderHasNone`, "not a git repository" is an answer too:
 * such a folder has no remote, and asking again cannot change that. A broken
 * checkout says it differently and stays a failure.
 */
function hasGitRemote(projectPath: string, plainFolderHasNone: boolean): Promise<boolean> {
  return cachedHasRemote(projectPath, async () => {
    // PAN-5972: nothing can take away a remote the repository's config names, so only a config without one needs git.
    const config = await readFile(join(await resolveGitCommonDir(projectPath), 'config'), 'utf-8').catch(() => '');
    if (/^\s*\[remote "[^"]+"\]\s*$/m.test(config)) return true;
    // git translates its messages, and the one below is read.
    const remotes = await backgroundExecFile('git', ['remote'], { cwd: projectPath, timeout: 5_000, env: { ...process.env, LC_ALL: 'C' } })
      .then(({ stdout }) => stdout, (error: unknown) => {
        if (plainFolderHasNone && /not a git repository \(or any/i.test(String((error as { stderr?: unknown }).stderr ?? ''))) return '';
        throw error;
      });
    return remotes.trim().length > 0;
  });
}

/**
 * Whether a `gh pr list` call for `projectPath` could ever return something:
 * false for a registered project with no resolvable tracker, or a repo with
 * no git remote configured. Rejects (never resolves false) when the `git
 * remote` check itself fails, so a transient failure reads as "failed", not
 * as a confirmed "no remote" cached for `PR_CACHE_REMOTE_CHECK_TTL_MS`.
 * A registered folder that is not a git repository has no remote, unless its
 * config names a repository or it is a polyrepo: there an empty listing would
 * void live merge batches (PAN-7746).
 */
export async function shouldListPullRequests(projectPath: string): Promise<boolean> {
  const project = findProjectByPath(projectPath);
  if (projectStaysLocal(project)) return false; // PAN-8021
  if (project && tryResolveProjectTrackerType(project) === null) return false;
  const namesNoRepository = project !== null && !project.github_repo && !project.gitlab_repo && project.workspace?.type !== 'polyrepo';
  return hasGitRemote(projectPath, namesNoRepository);
}

/** How long a PR listing with no open PR is trusted: nothing there can change without a new PR. */
export const PR_CACHE_IDLE_TTL_MS = PR_LISTING_IDLE_TTL_MS;

/** An Overdeck issue branch (same pattern as `issueIdFromBranch` in webhook-handlers.ts; inlined to avoid an import cycle). */
const ISSUE_BRANCH_PATTERN = new RegExp(`(?:feature|strike|bypass)/(?:${RALLY_ID}|[a-z]+-\\d+)$`, 'i');

/**
 * `activeTtlMs`, or `prListingIdleTtlMs()` when `rows` is a listing with no
 * OPEN row: a repo with only merged/closed PRs in its window can't produce a
 * state change until a new PR opens, so the next read need not hit the forge
 * as often as one still tracking an open PR. An OPEN row with
 * `mergeable: 'UNKNOWN'` (GitHub still computing mergeability) on an issue
 * branch keeps the 30 s fallback cadence regardless of webhook health
 * (FR-1/FR-2) — a stale UNKNOWN blocks merge-gating readers; an UNKNOWN row
 * on any other branch follows the normal health-dependent TTL (PAN-5261),
 * since nothing here reads its mergeability.
 */
export function prListingTtlMs(
  rows: readonly { state?: string; mergeable?: string; headRefName?: string }[] | null,
  activeTtlMs: number,
): number {
  if (!rows) return activeTtlMs;
  const openRows = rows.filter((row) => row.state?.toUpperCase() === 'OPEN');
  if (openRows.some((row) => row.mergeable === 'UNKNOWN' && ISSUE_BRANCH_PATTERN.test(row.headRefName ?? ''))) {
    return PR_LISTING_ACTIVE_TTL_MS;
  }
  return openRows.length > 0 ? activeTtlMs : prListingIdleTtlMs();
}
