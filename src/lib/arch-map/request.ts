/**
 * The impact-request builder (PAN-6711 FR-1, D-2): turns the raw inputs a
 * caller collects (an impact query) into the `ImpactRequest` that
 * `computeImpact` takes, or a typed error.
 *
 * `pan map impact` and the dashboard's map-impact route both call it, so they
 * check inputs and load maps the same way. Callers keep only what is their
 * own: the CLI classifies positional targets and picks the cwd plan home
 * (PAN-6658 D-3); the route parses query parameters, guards plan paths and
 * caps input counts.
 *
 * Every invalid-input problem is collected before returning, so a caller can
 * report them all at once.
 */
import type { ArchMap } from '@overdeck/contracts';

import { parseSince } from '../overdeck/project-changes.js';
import { resolveConfiguredRepos } from '../project-repos.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../projects.js';
import type { ImpactRequest } from './impact.js';
import { isValidRange } from './source-history.js';
import type { ForgeLookup } from './source-issue.js';
import { loadArchMap, readArchMapFile } from './store.js';
import type { ArchMapContext } from './validate.js';
import { RALLY_ID } from '../issue-id-pattern.js';

export const ISSUE_ID_TARGET = new RegExp(`^(?:${RALLY_ID}|[A-Z][A-Z0-9]*-\\d+)$`, 'i');

/** The error for a `since` value `parseSince` refuses. Exported so the CLI can name its flag. */
export const SINCE_ERROR = 'since takes <n>d, <n>h or a date at most 90 days back';

/** The error for a query with no input. Exported so the CLI can name its flag. */
export const NOTHING_TO_COMPUTE_ERROR = 'nothing to compute: name an issue, a plan file or a range, or pass since';

export interface ImpactQuery {
  projectKey: string;
  /** Where maps and the project's plans are read; the caller decides (CLI: PAN-6658 D-3; route: resolvePlanHome(project.path)). */
  planHome: string;
  map: { name: string | null } | { file: string };
  /** Raw issue tokens; uppercased here. */
  issues: string[];
  /** Absolute plan file paths, already checked by the caller. */
  plans: string[];
  ranges: string[];
  repo: string | null;
  /** The raw `since` value; null means no since input. */
  since: string | null;
  forge?: ForgeLookup;
  now?: () => Date;
}

export type ImpactQueryError =
  | { kind: 'unknown-project' }
  | { kind: 'invalid-input'; errors: string[] }
  | { kind: 'map-unavailable'; errors: string[] };

export type ImpactQueryResult =
  | { ok: true; request: ImpactRequest; ctx: ArchMapContext }
  | { ok: false; error: ImpactQueryError };

async function loadQueryMap(
  planHome: string,
  map: ImpactQuery['map'],
  ctx: ArchMapContext,
): Promise<{ ok: true; map: ArchMap; file: string } | { ok: false; errors: string[] }> {
  if ('name' in map) return loadArchMap(planHome, map.name, ctx);
  const result = await readArchMapFile(map.file, ctx);
  return result.ok ? { ok: true, map: result.map, file: map.file } : result;
}

export async function buildImpactRequest(query: ImpactQuery): Promise<ImpactQueryResult> {
  const { projectKey } = query;
  const project = getProjectSync(projectKey);
  if (!project) return { ok: false, error: { kind: 'unknown-project' } };

  const now = query.now ?? (() => new Date());
  const errors: string[] = [];

  const issues: string[] = [];
  for (const token of query.issues) {
    if (!ISSUE_ID_TARGET.test(token)) {
      errors.push(`cannot read ${JSON.stringify(token)} as an issue id`);
      continue;
    }
    const id = token.toUpperCase();
    // PAN-6658 D-16: every issue must belong to this project.
    const owner = resolveProjectFromIssueSync(id)?.projectKey;
    if (owner !== projectKey) errors.push(`${id} belongs to project ${owner ?? '(none)'}, not ${projectKey}`);
    issues.push(id);
  }

  const repos = resolveConfiguredRepos(projectKey, project.path, project, issues[0] ?? 'map-0');
  const ctx: ArchMapContext = { repoKeys: repos.map((repo) => repo.repoKey) };

  for (const range of query.ranges) {
    if (!isValidRange(range)) errors.push(`${JSON.stringify(range)} is not a commit range (a..b)`);
  }

  if (query.repo !== null && !ctx.repoKeys.includes(query.repo)) {
    errors.push(`repo ${JSON.stringify(query.repo)} is not a repo of ${projectKey}: ${ctx.repoKeys.join(', ')}`);
  }

  let since: { raw: string; iso: string } | null = null;
  if (query.since !== null) {
    const parsed = parseSince(query.since, now().getTime());
    if (parsed.ok) since = { raw: query.since, iso: parsed.iso };
    else errors.push(SINCE_ERROR);
  }

  if (query.issues.length === 0 && query.plans.length === 0 && query.ranges.length === 0 && query.since === null) {
    errors.push(NOTHING_TO_COMPUTE_ERROR);
  }

  if (errors.length > 0) return { ok: false, error: { kind: 'invalid-input', errors } };

  const loaded = await loadQueryMap(query.planHome, query.map, ctx);
  if (!loaded.ok) return { ok: false, error: { kind: 'map-unavailable', errors: loaded.errors } };

  return {
    ok: true,
    ctx,
    request: {
      projectKey,
      projectPath: project.path,
      projectConfig: project,
      repos,
      map: loaded.map,
      mapFile: loaded.file,
      planHome: query.planHome,
      issues,
      plans: query.plans,
      ranges: query.ranges,
      repo: query.repo,
      since,
      forge: query.forge,
      now: query.now,
    },
  };
}
