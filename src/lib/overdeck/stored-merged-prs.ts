/**
 * PAN-7130: the stored-merged-PR fallback for the derived issue state.
 *
 * When the live PR listing has no row for an issue and the tracker does not
 * say it is open, a `conversation_pull_requests` row the pull-request sync
 * sweep already wrote can still answer "merged" — no extra forge read. A leaf
 * of `derived-issue-state.ts`, which owns the fallback's wiring; this module
 * must not import it (`LoadedPr` comes from `gitlab-mr-listing.js` instead).
 */
import { findProjectByPath } from '../projects.js';
import { inferProjectForge } from '../project-repos.js';
import { getOverdeckDatabase } from './infra.js';
import { gitHubRepoForListing } from './github-listing-repos.js';
import { isPolyrepoProject } from './github-member-prs.js';
import type { LoadedPr } from './gitlab-mr-listing.js';

interface StoredMergedPrRow {
  readonly number: number;
  readonly url: string;
  readonly snapshot_json: string | null;
}

interface StoredSnapshot {
  readonly title?: string;
  readonly headBranch?: string | null;
}

/** One issue's stored merged PR, with the title its snapshot carried. */
export interface StoredMergedPr {
  readonly pr: LoadedPr;
  readonly title: string | null;
}

/**
 * The newest stored merged PR for each of `issueIds`, keyed by upper-case id,
 * read from `conversation_pull_requests` rows the pull-request sync sweep
 * already wrote — no forge read. Empty for no ids, a polyrepo project, a
 * GitLab project, or a checkout with no resolvable GitHub repository. Any
 * read error returns an empty map rather than throwing: this is a fallback,
 * never a requirement.
 */
export async function readStoredMergedPrs(
  projectPath: string,
  issueIds: readonly string[],
): Promise<Map<string, StoredMergedPr>> {
  const result = new Map<string, StoredMergedPr>();
  if (issueIds.length === 0) return result;

  try {
    if (isPolyrepoProject(projectPath)) return result;
    const project = findProjectByPath(projectPath);
    if (project && inferProjectForge(project) === 'gitlab') return result;

    const repository = await gitHubRepoForListing(projectPath);
    if (!repository) return result;

    const branchToIssue = new Map<string, string>();
    for (const raw of issueIds) {
      const issueId = raw.toUpperCase();
      branchToIssue.set(`feature/${issueId.toLowerCase()}`, issueId);
    }
    const branches = [...branchToIssue.keys()];
    if (branches.length === 0) return result;

    const db = getOverdeckDatabase();
    const placeholders = branches.map(() => '?').join(', ');
    const rows = db.prepare(`
      SELECT number, url, snapshot_json
      FROM conversation_pull_requests
      WHERE host = 'github.com'
        AND lower(repository) = ?
        AND json_extract(snapshot_json, '$.state') = 'merged'
        AND lower(json_extract(snapshot_json, '$.headBranch')) IN (${placeholders})
    `).all(repository.toLowerCase(), ...branches) as StoredMergedPrRow[];

    for (const row of rows) {
      let snapshot: StoredSnapshot | null = null;
      try {
        snapshot = row.snapshot_json ? (JSON.parse(row.snapshot_json) as StoredSnapshot) : null;
      } catch {
        continue;
      }
      const headBranch = snapshot?.headBranch;
      if (!headBranch) continue;
      const issueId = branchToIssue.get(headBranch.toLowerCase());
      if (!issueId) continue;

      const existing = result.get(issueId);
      if (existing && existing.pr.number >= row.number) continue;

      result.set(issueId, {
        pr: {
          url: row.url,
          number: row.number,
          reviewState: 'none',
          checks: 'green',
          mergeable: null,
          merged: true,
          headRef: headBranch,
        },
        title: snapshot?.title ?? null,
      });
    }
    return result;
  } catch {
    return new Map();
  }
}
