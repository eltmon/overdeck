/**
 * The registered checkout behind a pull request (PAN-7138), and the read of one
 * GitLab merge request from its registered project's listing.
 *
 * Overdeck reads a merge request only from the listing of a registered project,
 * which holds the open and the recently merged ones. Imports nothing from the
 * pull-request sync or the epic services: both use this.
 */
import type { ParsedPullRequestRef, PullRequestSnapshot } from '@overdeck/contracts';

import { createSettledTtlPromiseCache } from '../../../lib/concurrency.js';
import { mrFromGlabRow, readRepoMergeRequests, type GlabMrRow } from '../../../lib/overdeck/gitlab-mr-listing.js';
import { resolveGitLabRepoTarget } from '../../../lib/overdeck/gitlab-http-client.js';
import { buildTicketWorkSources } from '../../../lib/tickets/ticket-forge-sources.js';
import type { TicketWorkSource } from '../../../lib/tickets/ticket-work-search.js';

const SOURCES_HOLD_MS = 60_000;

export interface RegisteredRepository {
  projectKey: string;
  forge: 'github' | 'gitlab';
  repository: string;
  repoPath: string;
  /** It declares `ci: none`: a PR without checks passes. */
  ciNone?: boolean;
}

export interface RegisteredRepositoryDeps {
  buildSources: () => Promise<TicketWorkSource[]>;
  gitLabTarget: typeof resolveGitLabRepoTarget;
  readMergeRequests: (repoPath: string) => Promise<readonly GlabMrRow[] | null>;
  now: () => string;
}

const liveDeps: RegisteredRepositoryDeps = {
  buildSources: () => buildTicketWorkSources(),
  gitLabTarget: resolveGitLabRepoTarget,
  readMergeRequests: (repoPath) => readRepoMergeRequests(repoPath),
  now: () => new Date().toISOString(),
};

const heldSources = createSettledTtlPromiseCache<'all', TicketWorkSource[]>(SOURCES_HOLD_MS);

export function _resetRegisteredRepositoriesForTests(): void {
  heldSources.invalidate(undefined, { includeInFlight: true });
}

/** The registered checkout behind a PR ref; null when no project registers its repository. */
export async function registeredRepositoryFor(
  ref: ParsedPullRequestRef,
  overrides: Partial<RegisteredRepositoryDeps> = {},
): Promise<RegisteredRepository | null> {
  const deps = { ...liveDeps, ...overrides };
  if (ref.forge === 'github' && ref.host !== 'github.com') return null;
  for (const { forge, projectKey, repository, repoPath, ciNone } of await heldSources('all', deps.buildSources)) {
    if (!repoPath || forge !== ref.forge || repository.toLowerCase() !== ref.repository.toLowerCase()) continue;
    if (forge === 'gitlab') {
      // Null (several remotes, or git did not answer): only the repository can be compared.
      const target = await deps.gitLabTarget(repoPath);
      if (target && target.host.toLowerCase() !== ref.host) continue;
    }
    return { projectKey, forge, repository, repoPath, ...(ciNone ? { ciNone } : {}) };
  }
  return null;
}

/**
 * One listed merge request in Overdeck's stored form. A list row carries no
 * pipeline, so an open one says `pending`: every reader shows it as unknown.
 */
export function snapshotFromGlabRow(row: GlabMrRow, syncedAt: string): PullRequestSnapshot {
  const mr = mrFromGlabRow(row);
  return {
    state: mr ? (mr.merged ? 'merged' : 'open') : 'closed',
    isDraft: row.draft === true,
    title: row.title ?? '',
    headBranch: row.source_branch ?? null,
    baseBranch: null,
    reviewState: mr?.reviewState ?? 'none',
    checks: 'pending',
    mergeable: null,
    additions: null,
    deletions: null,
    changedFiles: null,
    author: null,
    updatedAt: null,
    mergedAt: null,
    closedAt: null,
    syncedAt,
  };
}

export type RegisteredMergeRequestRead =
  | { ok: true; snapshot: PullRequestSnapshot }
  | { ok: false; reason: 'not-registered' | 'not-listed' | 'unreadable' };

/** One MR from its registered project's listing. */
export async function readRegisteredMergeRequest(
  ref: ParsedPullRequestRef,
  overrides: Partial<RegisteredRepositoryDeps> = {},
): Promise<RegisteredMergeRequestRead> {
  const deps = { ...liveDeps, ...overrides };
  const registered = await registeredRepositoryFor(ref, overrides);
  if (!registered) return { ok: false, reason: 'not-registered' };
  const rows = await deps.readMergeRequests(registered.repoPath);
  if (rows === null) return { ok: false, reason: 'unreadable' };
  const row = rows.find((candidate) => candidate.iid === ref.number);
  return row ? { ok: true, snapshot: snapshotFromGlabRow(row, deps.now()) } : { ok: false, reason: 'not-listed' };
}
