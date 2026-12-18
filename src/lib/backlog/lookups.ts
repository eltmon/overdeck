import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { withConcurrencyLimit } from '../concurrency.js';
import { getProjectPanPaths } from '../pan-dir/paths.js';
import { parseXBriefFilename } from '../xbrief/lifecycle.js';
import type { ClassifyLookups } from './pickup.js';

const WORKSPACE_SPEC_READ_CONCURRENCY = 8;

/**
 * Build the {@link ClassifyLookups} the shared pickup module needs from live project
 * state: labels (in-memory issue service), planned (readable xBRIEF spec in the main
 * plan home, or — for an in-flight issue — in its workspace's plan home, PAN-5928),
 * and in-pipeline (a live issue workspace on disk). Shared by the dashboard forecast
 * route and the Flywheel run-cohort snapshot so both classify issues identically
 * (PAN-2006 single source of truth). The issue service is lazy-required to avoid a
 * static lib → dashboard layering edge.
 *
 * PAN-6440: async, and all disk reads happen here, up front: one readdir of the main specs dir and
 * of `workspaces/`, then the workspace spec dirs of the candidates (at most 8 at a time). The
 * candidates are `opts.candidateIssues` when given, else every `feature-*` workspace; only those
 * with a workspace and no main spec are read. For an id that was not a candidate, `isPlanned`
 * answers from the main specs dir only.
 */
export async function buildClassifyLookups(
  projectRoot: string,
  opts: { labels?: (id: string) => readonly string[]; candidateIssues?: readonly string[] } = {},
): Promise<ClassifyLookups> {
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

  const workspacesDir = join(projectRoot, 'workspaces');
  const [specFiles, workspaceNames] = await Promise.all([
    readdir(getProjectPanPaths(projectRoot).specsDir).catch((): string[] => []),
    readdir(workspacesDir).catch((): string[] => []),
  ]);
  const specIssues = new Set<string>();
  for (const f of specFiles) {
    const m = /^[\d-]+-([A-Z]+-\d+)-/i.exec(f);
    if (m) specIssues.add(m[1]!.toUpperCase());
  }
  const workspaceDirs = new Set(workspaceNames);

  // PAN-5928: a spec is committed on the feature branch, inside the issue
  // workspace, and reaches main only at merge. Fall back to the workspace's
  // plan home (polyrepo-aware via getProjectPanPaths) when main misses. The
  // fallback needs the workspace to exist, which is isInPipeline — so it
  // never changes a pickup decision, only the Planned badge.
  const candidates = opts.candidateIssues
    ?? workspaceNames.filter((dir) => dir.startsWith('feature-')).map((dir) => dir.slice('feature-'.length));
  const fallback = [...new Set(candidates.map((id) => id.toUpperCase()))]
    .filter((u) => !specIssues.has(u) && workspaceDirs.has(`feature-${u.toLowerCase()}`));
  const workspacePlanned = new Set<string>();
  await withConcurrencyLimit(fallback.map((u) => async () => {
    const specsDir = getProjectPanPaths(join(workspacesDir, `feature-${u.toLowerCase()}`)).specsDir;
    const files = await readdir(specsDir).catch((): string[] => []);
    if (files.some((f) => parseXBriefFilename(f)?.issueId.toUpperCase() === u)) workspacePlanned.add(u);
  }), WORKSPACE_SPEC_READ_CONCURRENCY);

  return {
    labels: opts?.labels ?? ((id) => labelsByIssue.get(id.toUpperCase()) ?? []),
    isPlanned: (id) => {
      const u = id.toUpperCase();
      return specIssues.has(u) || workspacePlanned.has(u);
    },
    // PAN-3917: an issue is in the pipeline when its workspace exists on disk.
    // Work, review, test and merge all run inside that workspace, so its
    // presence is the same fact the review-status row used to mirror.
    isInPipeline: (id) => workspaceDirs.has(`feature-${id.toLowerCase()}`),
  };
}
