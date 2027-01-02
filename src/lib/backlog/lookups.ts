import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { withConcurrencyLimit } from '../concurrency.js';
import { readBlockerLandings, type BlockerLandingSource } from '../orders/blocker-landing-source.js';
import { liveOrderIssueLookup } from '../orders/resolver.js';
import type { OrderIssueLookup } from '../orders/types.js';
import { peekPullRequestIssueIds } from '../overdeck/pr-listing.js';
import { getProjectPanPaths } from '../pan-dir/paths.js';
import { AGENTS_DIR } from '../paths.js';
import { parseXBriefFilename } from '../xbrief/lifecycle.js';
import { parkedListOf } from './parked-list.js';
import type { ClassifyLookups } from './pickup.js';
import { RALLY_ID } from '../issue-id-pattern.js';

/**
 * PAN-8573: above the number of workspaces a project has. A limit below it costs one turn of the
 * event loop for each batch, and a turn of the busy dashboard takes 120 to 250 ms.
 */
const WORKSPACE_SPEC_READ_CONCURRENCY = 64;

/** PAN-6395: the lookups plus the issue ids of every `feature-*` workspace, upper-case. */
export type ProjectLookups = ClassifyLookups & { workspaceIssues: readonly string[] };

export interface BuildClassifyLookupsOptions {
  labels?: (id: string) => readonly string[];
  candidateIssues?: readonly string[];
  /** PAN-6395: the sequence node ids; planFilesScope answers only for these, isClosed for these and every workspace. */
  nodeIssues?: readonly string[];
  /** PAN-8314: the issues that block others; landingOf answers only for these. */
  blockerIssues?: readonly string[];
  /** PAN-8314: whether a merged blocker releases its dependents. Default: the dashboard's answer. */
  blockerLandings?: BlockerLandingSource;
  /** PAN-6395 D-3: tracker state. Default: the shared issue service (`liveOrderIssueLookup`). */
  issueStates?: OrderIssueLookup;
  /** PAN-6395 D-2, D-19: merged and open PR issue ids. Default: the settled PR listing peek. */
  pullRequestIds?: (projectRoot: string) => { merged: ReadonlySet<string>; open: ReadonlySet<string> } | null;
  /** PAN-6395 D-19: where work-agent directories live. Default: `AGENTS_DIR`. */
  agentsDir?: string;
}

type PlanScope = { paths: string[]; complete: boolean } | null;

/** Parsed plan scopes by spec path, reused while the file's (mtimeMs, size) holds. */
const planScopeCache = new Map<string, { mtimeMs: number; size: number; scope: PlanScope }>();

/**
 * PAN-6395 D-1: the union of `files_scope` over the spec's top-level items that are
 * not cancelled; `complete` when every such item has one. Null without a scope.
 */
export function planScopeOf(document: unknown): PlanScope {
  const plan = (document as { plan?: { items?: unknown } } | null)?.plan;
  const items = Array.isArray(plan?.items) ? plan.items as Array<{ status?: unknown; metadata?: { files_scope?: unknown } }> : [];
  const live = items.filter((item) => item?.status !== 'cancelled');
  const paths = new Set<string>();
  let complete = live.length > 0;
  for (const item of live) {
    const scope = Array.isArray(item?.metadata?.files_scope)
      ? (item.metadata.files_scope as unknown[]).filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
      : [];
    if (scope.length === 0) complete = false;
    for (const entry of scope) paths.add(entry);
  }
  return paths.size === 0 ? null : { paths: [...paths], complete };
}

async function readPlanScope(path: string): Promise<PlanScope> {
  try {
    const info = await stat(path);
    const cached = planScopeCache.get(path);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.scope;
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch {
      return null; // A failed read stays retryable: nothing is cached for it.
    }
    let scope: PlanScope = null;
    try {
      scope = planScopeOf(JSON.parse(text));
    } catch {
      scope = null; // Invalid JSON is cached: it stays invalid until the file changes.
    }
    planScopeCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, scope });
    return scope;
  } catch {
    return null;
  }
}

/** Upper-case issue id -> its newest spec file in `files` (the date prefix sorts newest last). */
function newestSpecs(files: readonly string[]): Map<string, string> {
  const newest = new Map<string, string>();
  for (const file of [...files].sort()) {
    const issue = parseXBriefFilename(file)?.issueId.toUpperCase();
    if (issue) newest.set(issue, file);
  }
  return newest;
}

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
 * of `workspaces/`, then all other reads together (PAN-8573): the landings, the agents dir, and the
 * workspace spec dirs, each listed once for both the planned check and the plan scopes (each of the
 * two asks for at most 64 at a time). The planned check covers the candidates: `opts.candidateIssues`
 * when given, else every `feature-*` workspace; only those with a workspace and no main spec are
 * read. The plan scopes cover every node with a workspace. For an id that was not a candidate,
 * `isPlanned` answers from the main specs dir only.
 */
export async function buildClassifyLookups(
  projectRoot: string,
  opts: BuildClassifyLookupsOptions = {},
): Promise<ProjectLookups> {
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
    const m = new RegExp(`^[\\d-]+-(${RALLY_ID}|[A-Z]+-\\d+)-`, 'i').exec(f);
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
  // PAN-8573: the planned check and the plan scopes share one listing of each workspace's specs dir.
  const workspaceSpecs = new Map<string, Promise<{ dir: string; files: string[] }>>();
  const workspaceSpecsOf = (u: string): Promise<{ dir: string; files: string[] }> => {
    let listing = workspaceSpecs.get(u);
    if (!listing) {
      const dir = getProjectPanPaths(join(workspacesDir, `feature-${u.toLowerCase()}`)).specsDir;
      listing = readdir(dir).catch((): string[] => []).then((files) => ({ dir, files }));
      workspaceSpecs.set(u, listing);
    }
    return listing;
  };
  const workspacePlanned = new Set<string>();

  // PAN-6395: the pickup facts (D-1, D-2, D-3, D-19), read here once per build.
  const nodeIssues = [...new Set((opts.nodeIssues ?? []).map((id) => id.toUpperCase()))];
  const pullRequests = (() => {
    try {
      return (opts.pullRequestIds ?? peekPullRequestIssueIds)(projectRoot);
    } catch {
      return null;
    }
  })();
  // Closed facts for the nodes and for every workspace, since a closed issue's
  // workspace must not count as a slot holder when the PR listing is cold.
  const workspaceIds = workspaceNames.filter((dir) => dir.startsWith('feature-')).map((dir) => dir.slice('feature-'.length).toUpperCase());
  const stateIssues = [...new Set([...nodeIssues, ...workspaceIds])];
  const mainSpecs = newestSpecs(specFiles);
  const [issueStates, landings, agentDirs, planScopes] = await Promise.all([
    Promise.resolve().then(() => (stateIssues.length > 0 ? (opts.issueStates ?? liveOrderIssueLookup)(stateIssues) : new Map())).catch(() => new Map()),
    (opts.blockerLandings ?? readBlockerLandings)(opts.blockerIssues ?? []),
    readdir(opts.agentsDir ?? AGENTS_DIR).then((names) => new Set(names)).catch(() => new Set<string>()),
    (async () => {
      const scopes = new Map<string, PlanScope>();
      await withConcurrencyLimit(nodeIssues.map((u) => async () => {
        let path: string | null = null;
        if (workspaceDirs.has(`feature-${u.toLowerCase()}`)) {
          const { dir, files } = await workspaceSpecsOf(u);
          const file = newestSpecs(files).get(u);
          if (file) path = join(dir, file);
        }
        if (!path) {
          const file = mainSpecs.get(u);
          if (file) path = join(getProjectPanPaths(projectRoot).specsDir, file);
        }
        if (path) scopes.set(u, await readPlanScope(path));
      }), WORKSPACE_SPEC_READ_CONCURRENCY);
      return scopes;
    })(),
    withConcurrencyLimit(fallback.map((u) => async () => {
      const { files } = await workspaceSpecsOf(u);
      if (files.some((f) => parseXBriefFilename(f)?.issueId.toUpperCase() === u)) workspacePlanned.add(u);
    }), WORKSPACE_SPEC_READ_CONCURRENCY),
  ]);
  const hasWorkspace = (id: string) => workspaceDirs.has(`feature-${id.toLowerCase()}`);
  const parkedList = parkedListOf(projectRoot);
  const isClosed = (id: string) => issueStates.get(id.toUpperCase())?.open === false;

  return {
    labels: opts?.labels ?? ((id) => labelsByIssue.get(id.toUpperCase()) ?? []),
    isParkedListed: (id) => parkedList.has(id.toUpperCase()),
    isPlanned: (id) => {
      const u = id.toUpperCase();
      return specIssues.has(u) || workspacePlanned.has(u);
    },
    // PAN-3917: an issue is in the pipeline when its workspace exists on disk.
    // Work, review, test and merge all run inside that workspace, so its
    // presence is the same fact the review-status row used to mirror.
    isInPipeline: hasWorkspace,
    isClosed,
    // D-2: without a settled PR listing the merge is unknown, and a zone is held until close-out.
    hasLanded: (id) => isClosed(id) || (pullRequests?.merged.has(id.toUpperCase()) ?? false),
    landingOf: (id) => landings.get(id.toUpperCase()) ?? null,
    // D-15, D-19: a planning-only workspace is not work started.
    isWorkStarted: (id) => hasWorkspace(id)
      && (agentDirs.has(`agent-${id.toLowerCase()}`) || (pullRequests?.open.has(id.toUpperCase()) ?? false)),
    planFilesScope: (id) => planScopes.get(id.toUpperCase()) ?? null,
    workspaceIssues: workspaceIds,
  };
}
