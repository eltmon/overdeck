import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { getProjectPanPaths } from '../pan-dir/paths.js';
import { parseXBriefFilename } from '../xbrief/lifecycle.js';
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

/** True when `specsDir` holds a real xBRIEF spec file for `issueUpper`. */
function hasXBriefSpecFor(specsDir: string, issueUpper: string): boolean {
  if (!existsSync(specsDir)) return false;
  return readdirSync(specsDir).some(
    (f) => parseXBriefFilename(f)?.issueId.toUpperCase() === issueUpper,
  );
}

/**
 * Build the {@link ClassifyLookups} the shared pickup module needs from live project
 * state: labels (in-memory issue service), planned (readable xBRIEF spec in the main
 * plan home, or — for an in-flight issue — in its workspace's plan home, PAN-5928),
 * and in-pipeline (a live issue workspace on disk). Shared by the dashboard forecast
 * route and the Flywheel run-cohort snapshot so both classify issues identically
 * (PAN-2006 single source of truth). The issue service is lazy-required to avoid a
 * static lib → dashboard layering edge.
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
  const workspacePlanned = new Map<string, boolean>();
  return {
    labels: opts?.labels ?? ((id) => labelsByIssue.get(id.toUpperCase()) ?? []),
    // PAN-5928: a spec is committed on the feature branch, inside the issue
    // workspace, and reaches main only at merge. Fall back to the workspace's
    // plan home (polyrepo-aware via getProjectPanPaths) when main misses. The
    // fallback needs the workspace to exist, which is isInPipeline — so it
    // never changes a pickup decision, only the Planned badge.
    isPlanned: (id) => {
      const u = id.toUpperCase();
      if (specIssues.has(u)) return true;
      const cached = workspacePlanned.get(u);
      if (cached !== undefined) return cached;
      const workspace = join(workspacesDir, `feature-${id.toLowerCase()}`);
      const planned = existsSync(workspace)
        && hasXBriefSpecFor(getProjectPanPaths(workspace).specsDir, u);
      workspacePlanned.set(u, planned);
      return planned;
    },
    // PAN-3917: an issue is in the pipeline when its workspace exists on disk.
    // Work, review, test and merge all run inside that workspace, so its
    // presence is the same fact the review-status row used to mirror.
    isInPipeline: (id) => existsSync(join(workspacesDir, `feature-${id.toLowerCase()}`)),
  };
}
