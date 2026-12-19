/**
 * pan map — architecture maps (PAN-6658 FR-11).
 *
 *   pan map list                  the maps in the project's .pan/maps/, as JSON
 *   pan map show [name]           one validated map (repo keys filled in), as JSON
 *   pan map validate <file>       check a map file; one error per line on failure
 *   pan map impact [targets...]   which boxes a plan, an issue or commits touch, as JSON
 *
 * Everything computes locally through src/lib/arch-map/ (D-2); nothing calls
 * the dashboard. The project comes from --project, else the first issue
 * target, else the cwd. Maps live in the plan home (D-3).
 *
 * Unrelated to the /pan-map skill, which writes codebase orientation files.
 */
import { stat } from 'node:fs/promises';
import { relative, resolve, isAbsolute, sep } from 'node:path';

import { Command } from 'commander';

import { IMPACT_STATE_ORDER, archMapViewUrl } from '@overdeck/contracts';
import type { ArchMap, ImpactResult, ImpactState } from '@overdeck/contracts';

import { computeImpact, projectRepoRefs } from '../../lib/arch-map/impact.js';
import type { ProjectRepoRef } from '../../lib/arch-map/match.js';
import { buildImpactRequest, ISSUE_ID_TARGET, NOTHING_TO_COMPUTE_ERROR, SINCE_ERROR } from '../../lib/arch-map/request.js';
import type { ImpactQueryError } from '../../lib/arch-map/request.js';
import { isValidRange } from '../../lib/arch-map/source-history.js';
import { listArchMaps, loadArchMap, readArchMapFile } from '../../lib/arch-map/store.js';
import type { ArchMapContext } from '../../lib/arch-map/validate.js';
import { getDashboardApiUrl } from '../../lib/config.js';
import { resolvePlanHome } from '../../lib/pan-dir/paths.js';
import { resolveConfiguredRepos } from '../../lib/project-repos.js';
import type { ResolvedProjectRepo } from '../../lib/project-repos.js';
import { getProjectSync, resolveProjectFromIssueSync, resolveProjectKeyForCwdAsync } from '../../lib/projects.js';
import type { ProjectConfig } from '../../lib/projects.js';
import { exitCli } from '../exit.js';
import { registerMapGenerateCommand } from './map-generate.js';

export interface MapProject {
  key: string;
  path: string;
  config: ProjectConfig;
  /** The project's repos, resolved for `issueId` when one was named. */
  repos: ResolvedProjectRepo[];
  /** D-6 references: `workspace.repos[]` names and paths, or the project at '.'. */
  refs: ProjectRepoRef[];
  planHome: string;
  ctx: ArchMapContext;
}

export interface MapProjectOptions {
  project?: string;
}

/** D-3: the cwd's plan home when the cwd is inside the project, else the project's. */
function planHomeFor(projectPath: string, cwd: string): string {
  const rel = relative(resolve(projectPath), resolve(cwd));
  const inside = rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  return resolvePlanHome(inside ? cwd : projectPath);
}

/**
 * The project for a `pan map` command: `--project <key>`, else the project of
 * the first issue target, else the project containing the cwd. Null when none
 * resolves; throws for an unknown `--project`.
 */
export async function resolveMapProject(options: MapProjectOptions, targets: readonly string[] = []): Promise<MapProject | null> {
  const firstIssue = targets.find((target) => ISSUE_ID_TARGET.test(target))?.toUpperCase() ?? null;
  let key: string | null = options.project ?? null;
  if (key === null && firstIssue) key = resolveProjectFromIssueSync(firstIssue)?.projectKey ?? null;
  if (key === null) key = await resolveProjectKeyForCwdAsync(process.cwd());
  if (key === null) return null;
  const config = getProjectSync(key);
  if (!config) throw new Error(`unknown project ${JSON.stringify(key)}`);
  const repos = resolveConfiguredRepos(key, config.path, config, firstIssue ?? 'map-0');
  return {
    key,
    path: config.path,
    config,
    repos,
    refs: projectRepoRefs(key, config),
    planHome: planHomeFor(config.path, process.cwd()),
    ctx: { repoKeys: repos.map((repo) => repo.repoKey) },
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function fail(lines: readonly string[]): Promise<void> {
  for (const line of lines) console.error(line);
  await exitCli(1);
}

const NO_PROJECT = 'no project: pass --project <key> or run inside a registered project';

export async function mapListCommand(options: MapProjectOptions): Promise<void> {
  let project: MapProject | null;
  try {
    project = await resolveMapProject(options);
  } catch (err) {
    await fail([errorMessage(err)]);
    return;
  }
  if (!project) {
    await fail([NO_PROJECT]);
    return;
  }
  console.log(JSON.stringify(await listArchMaps(project.planHome, project.ctx), null, 2));
}

export interface MapShowOptions extends MapProjectOptions {
  mapFile?: string;
}

/** Loads a map by `--map-file`, else by name (or the D-3 default) from the project's plan home. */
export async function loadMapForCommand(
  project: MapProject | null,
  name: string | null,
  mapFile: string | undefined,
): Promise<{ ok: true; map: ArchMap; file: string } | { ok: false; errors: string[] }> {
  if (mapFile) {
    const file = resolve(process.cwd(), mapFile);
    const result = await readArchMapFile(file, project?.ctx ?? { repoKeys: [] });
    return result.ok ? { ok: true, map: result.map, file } : result;
  }
  if (!project) return { ok: false, errors: [NO_PROJECT] };
  return loadArchMap(project.planHome, name, project.ctx);
}

export async function mapShowCommand(name: string | undefined, options: MapShowOptions): Promise<void> {
  let project: MapProject | null;
  try {
    project = await resolveMapProject(options);
  } catch (err) {
    await fail([errorMessage(err)]);
    return;
  }
  const result = await loadMapForCommand(project, name ?? null, options.mapFile);
  if (!result.ok) {
    await fail(result.errors);
    return;
  }
  console.log(JSON.stringify(result.map, null, 2));
}

export async function mapValidateCommand(file: string, options: MapProjectOptions): Promise<void> {
  let project: MapProject | null;
  try {
    project = await resolveMapProject(options);
  } catch (err) {
    await fail([errorMessage(err)]);
    return;
  }
  const result = await readArchMapFile(resolve(process.cwd(), file), project?.ctx ?? { repoKeys: [] });
  if (!result.ok) {
    await fail(result.errors);
    return;
  }
  console.log(`valid: ${result.map.boxes.length} boxes, ${result.map.edges?.length ?? 0} edges`);
}

export type ImpactTarget =
  | { kind: 'plan'; file: string }
  | { kind: 'issue'; id: string }
  | { kind: 'range'; range: string }
  | { kind: 'invalid'; message: string };

/**
 * An existing file is a plan file (so `../plan.xbrief.json` is never read as a
 * range), then an issue id, then a two-dot range.
 */
export async function classifyImpactTarget(target: string, cwd: string): Promise<ImpactTarget> {
  const file = resolve(cwd, target);
  try {
    if ((await stat(file)).isFile()) return { kind: 'plan', file };
  } catch {
    // Not a file: try the other forms.
  }
  if (ISSUE_ID_TARGET.test(target)) return { kind: 'issue', id: target.toUpperCase() };
  if (target.includes('..')) {
    return isValidRange(target)
      ? { kind: 'range', range: target }
      : { kind: 'invalid', message: `invalid range "${target}": use <from>..<to> (two dots, refs that do not start with "-")` };
  }
  return { kind: 'invalid', message: `cannot read "${target}" as an issue id, a commit range or a plan file` };
}

export interface MapImpactOptions extends MapShowOptions {
  map?: string;
  repo?: string;
  since?: string;
  summary?: boolean;
}

const STATE_WORDS: Record<ImpactState, string> = { made: 'made', in_progress: 'in progress', proposed: 'proposed' };

/** `--summary`: one line per touched box, then the unmapped count; warnings go to stderr. */
export function formatImpactSummary(result: ImpactResult): string[] {
  const lines = result.boxes.map((box) =>
    `${box.state} ${box.label}  ${IMPACT_STATE_ORDER.map((state) => `${STATE_WORDS[state]} ${box.counts[state]}`).join(' · ')}`,
  );
  lines.push(`unmapped: ${result.unmapped.length}`);
  return lines;
}

/** Builder errors as CLI lines: flag-valued problems name their flag, as before the builder existed. */
export function impactErrorLines(error: ImpactQueryError, projectKey: string, options: MapImpactOptions): string[] {
  if (error.kind === 'unknown-project') return [`unknown project ${JSON.stringify(projectKey)}`];
  if (error.kind === 'map-unavailable') return error.errors;
  return error.errors.map((line) => {
    if (line === SINCE_ERROR) return `--since ${JSON.stringify(options.since ?? '')}: --${SINCE_ERROR}`;
    if (line.startsWith('repo "')) return `--${line}`;
    if (line === NOTHING_TO_COMPUTE_ERROR) return line.replace(/pass since$/, 'pass --since');
    return line;
  });
}

/** The dashboard impact route's caps (PAN-6711 NFR-3): a link over them would only fail. */
const VIEW_MAX_ISSUES = 10;
const VIEW_MAX_PLANS = 5;
const VIEW_MAX_RANGES = 5;

/**
 * PAN-6725 D-3: the dashboard link that opens the architecture map tab with
 * these inputs, or null when the dashboard cannot express them (`--map-file`,
 * a plan file outside the project directory, or over the route's caps).
 */
export function impactViewUrl(
  base: string,
  project: { key: string; path: string },
  options: MapImpactOptions,
  inputs: { issues: string[]; plans: string[]; ranges: string[] },
): string | null {
  if (options.mapFile) return null;
  if (inputs.issues.length > VIEW_MAX_ISSUES || inputs.plans.length > VIEW_MAX_PLANS || inputs.ranges.length > VIEW_MAX_RANGES) {
    return null;
  }
  const plans: string[] = [];
  for (const plan of inputs.plans) {
    const rel = relative(resolve(project.path), resolve(plan));
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
    plans.push(rel.split(sep).join('/'));
  }
  return archMapViewUrl(base, {
    projectKey: project.key,
    map: options.map ?? null,
    inputs: { issues: inputs.issues, plans, ranges: inputs.ranges, repo: options.repo ?? null, since: options.since ?? null },
  });
}

export async function mapImpactCommand(targets: string[], options: MapImpactOptions): Promise<void> {
  const cwd = process.cwd();
  const issues: string[] = [];
  const plans: string[] = [];
  const ranges: string[] = [];
  for (const target of targets) {
    const classified = await classifyImpactTarget(target, cwd);
    if (classified.kind === 'invalid') {
      await fail([classified.message]);
      return;
    }
    if (classified.kind === 'plan') plans.push(classified.file);
    else if (classified.kind === 'issue') issues.push(classified.id);
    else ranges.push(classified.range);
  }

  let project: MapProject | null;
  try {
    project = await resolveMapProject(options, issues);
  } catch (err) {
    await fail([errorMessage(err)]);
    return;
  }
  if (!project) {
    await fail([NO_PROJECT]);
    return;
  }

  const built = await buildImpactRequest({
    projectKey: project.key,
    planHome: project.planHome,
    map: options.mapFile ? { file: resolve(cwd, options.mapFile) } : { name: options.map ?? null },
    issues,
    plans,
    ranges,
    repo: options.repo ?? null,
    since: options.since ?? null,
  });
  if (!built.ok) {
    await fail(impactErrorLines(built.error, project.key, options));
    return;
  }

  let result: ImpactResult;
  try {
    result = await computeImpact(built.request);
  } catch (err) {
    await fail([errorMessage(err)]);
    return;
  }

  const viewUrl = impactViewUrl(getDashboardApiUrl(), project, options, {
    issues: built.request.issues,
    plans,
    ranges: built.request.ranges,
  });
  if (options.summary) {
    for (const line of formatImpactSummary(result)) console.log(line);
    if (viewUrl) console.log(`view: ${viewUrl}`);
    for (const warning of result.warnings) console.error(`warning: ${warning}`);
    return;
  }
  const output: ImpactResult & { viewUrl: string | null } = { ...result, viewUrl };
  console.log(JSON.stringify(output, null, 2));
}

export function registerMapCommands(program: Command): void {
  const map = program
    .command('map')
    .description('Architecture maps: generate, list, show and validate them, and project changes onto them');

  registerMapGenerateCommand(map);

  map
    .command('list')
    .description('List the maps in the project\'s .pan/maps/ as JSON')
    .option('--project <key>', 'Project key (default: the project containing the cwd)')
    .action(mapListCommand);

  map
    .command('show [name]')
    .description('Print a validated map as JSON (default: architecture, else the only map)')
    .option('--project <key>', 'Project key (default: the project containing the cwd)')
    .option('--map-file <path>', 'Read the map from this file instead of .pan/maps/')
    .action(mapShowCommand);

  map
    .command('validate <file>')
    .description('Check a map file; prints one error per line and exits 1 when it is invalid')
    .option('--project <key>', 'Project key, for checking repo keys (default: the project containing the cwd)')
    .action(mapValidateCommand);

  map
    .command('impact [targets...]')
    .description('Show which boxes of a map an issue, a plan file or a commit range touches, as JSON')
    .option('--project <key>', 'Project key (default: the first issue target\'s project, else the cwd\'s)')
    .option('--map <name>', 'Map name in .pan/maps/ (default: architecture, else the only map)')
    .option('--map-file <path>', 'Read the map from this file instead of .pan/maps/')
    .option('--repo <key>', 'Read ranges and --since only in this repo')
    .option('--since <when>', 'Also count commits on each target branch since <n>d, <n>h or a date (at most 90 days back)')
    .option('--summary', 'Print one line per touched box instead of JSON')
    .action(mapImpactCommand);
}
