import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { getProjectPanPaths } from '../pan-dir/paths.js';
import type { ClassifyLookups } from './pickup.js';

/** The issue ids (uppercased) whose spec filename lives directly in `specsDir`. */
function specIssuesIn(specsDir: string): Set<string> {
  const ids = new Set<string>();
  if (existsSync(specsDir)) {
    for (const f of readdirSync(specsDir)) {
      const m = /^[\d-]+-([A-Z]+-\d+)-/i.exec(f);
      if (m) ids.add(m[1]!.toUpperCase());
    }
  }
  return ids;
}

/**
 * Build the {@link ClassifyLookups} the shared pickup module needs from live project
 * state: labels (in-memory issue service), planned (readable xBRIEF spec), and
 * in-pipeline (a live issue workspace on disk). Shared by the dashboard forecast
 * route and the Flywheel run-cohort snapshot so both classify issues identically
 * (PAN-2006 single source of truth). The issue service is lazy-required to avoid a
 * static lib → dashboard layering edge.
 *
 * `isPlanned` falls back to an in-flight issue's own workspace (PAN-5928): finalize
 * commits the spec on the feature branch inside `workspaces/feature-<id>/`, so an
 * issue reads unplanned from the main checkout's specs until its branch merges. When
 * the main-checkout spec set misses an id, this checks that issue's workspace (its own
 * plan home, polyrepo included) for the spec before concluding it is unplanned.
 */
export function buildClassifyLookups(
  projectRoot: string,
  opts: { labels?: (id: string) => readonly string[] } = {},
): ClassifyLookups {
  // Labels come from the in-memory issue service (server-side). A CLI/sandbox process cannot
  // reach that singleton, so callers there must pass `opts.labels` (e.g. gh-derived) — without
  // it, a CLI would silently classify every issue as label-less, making ready/released/parked/
  // objection/vetoed/blocksMain all false (the `pan backlog forecast` undercount bug).
  const labelsByIssue = new Map<string, string[]>();
  if (!opts?.labels) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getSharedIssueService } = require('../../dashboard/server/services/issue-service-singleton.js') as typeof import('../../dashboard/server/services/issue-service-singleton.js');
      for (const issue of getSharedIssueService().getIssues() as Array<Record<string, unknown>>) {
        const id = typeof issue['identifier'] === 'string' ? issue['identifier'].toUpperCase() : '';
        if (!id) continue;
        const raw = Array.isArray(issue['labels']) ? (issue['labels'] as unknown[]) : [];
        const names = raw
          .map((l) => (typeof l === 'string' ? l : ((l as { name?: string })?.name ?? '')))
          .filter((s): s is string => Boolean(s));
        labelsByIssue.set(id, names);
      }
    } catch { /* issue service not ready — treat as no labels */ }
  }

  const specIssues = specIssuesIn(getProjectPanPaths(projectRoot).specsDir);
  const workspacesDir = join(projectRoot, 'workspaces');
  const workspaceSpecIssues = new Map<string, boolean>();
  return {
    labels: opts?.labels ?? ((id) => labelsByIssue.get(id.toUpperCase()) ?? []),
    isPlanned: (id) => {
      const u = id.toUpperCase();
      if (specIssues.has(u)) return true;
      let planned = workspaceSpecIssues.get(u);
      if (planned === undefined) {
        const workspaceRoot = join(workspacesDir, `feature-${id.toLowerCase()}`);
        planned = existsSync(workspaceRoot) && specIssuesIn(getProjectPanPaths(workspaceRoot).specsDir).has(u);
        workspaceSpecIssues.set(u, planned);
      }
      return planned;
    },
    // PAN-3917: an issue is in the pipeline when its workspace exists on disk.
    // Work, review, test and merge all run inside that workspace, so its
    // presence is the same fact the review-status row used to mirror.
    isInPipeline: (id) => existsSync(join(workspacesDir, `feature-${id.toLowerCase()}`)),
  };
}
