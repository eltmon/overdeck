/**
 * pan map generate — draft an architecture map from a project's packages,
 * imports and message topics (PAN-6712 FR-8).
 *
 *   pan map generate [--project <key>] [--name <name>] [--out <file>]
 *                    [--force] [--dry-run] [--no-imports] [--no-topics]
 *
 * Reads each configured repo's primary checkout (tracked files only), builds
 * the map with `generateArchMap`, validates it, and writes
 * `<planHome>/.pan/maps/<name>.map.json` (or `--out`). It refuses to replace
 * an existing file without `--force` and never commits.
 *
 * The project resolution repeats `resolveMapProject` from `map.ts` (project
 * by `--project`, else the cwd; plan home per PAN-6658 D-3) instead of
 * importing it: `map.ts` registers this command, so importing back from it
 * would add an import cycle.
 */
import { access, mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import type { Command } from 'commander';

import { generateArchMap } from '../../lib/arch-map/generate/generate.js';
import { ARCH_MAP_NAME, ARCH_MAP_SUFFIX, ARCH_MAPS_DIR, DEFAULT_ARCH_MAP_NAME } from '../../lib/arch-map/store.js';
import { validateArchMap } from '../../lib/arch-map/validate.js';
import { resolvePlanHome } from '../../lib/pan-dir/paths.js';
import { resolveConfiguredRepos, type ResolvedProjectRepo } from '../../lib/project-repos.js';
import { getProjectSync, resolveProjectKeyForCwdAsync, type ProjectConfig } from '../../lib/projects.js';
import { exitCli } from '../exit.js';

export interface MapGenerateOptions {
  project?: string;
  name?: string;
  out?: string;
  force?: boolean;
  dryRun?: boolean;
  imports?: boolean;
  topics?: boolean;
}

const NO_PROJECT = 'pan map generate needs a project: pass --project <key> or run it inside a project';

interface GenerateProject {
  key: string;
  config: ProjectConfig;
  repos: ResolvedProjectRepo[];
  planHome: string;
}

/** PAN-6658 D-3: the cwd's plan home when the cwd is inside the project, else the project's. */
function planHomeFor(projectPath: string, cwd: string): string {
  const rel = relative(resolve(projectPath), resolve(cwd));
  const inside = rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  return resolvePlanHome(inside ? cwd : projectPath);
}

/** `--project <key>`, else the project containing the cwd; null when none; throws for an unknown key. */
async function resolveGenerateProject(projectKey: string | undefined): Promise<GenerateProject | null> {
  const key = projectKey ?? (await resolveProjectKeyForCwdAsync(process.cwd()));
  if (key === null) return null;
  const config = getProjectSync(key);
  if (!config) throw new Error(`unknown project ${JSON.stringify(key)}`);
  return {
    key,
    config,
    repos: resolveConfiguredRepos(key, config.path, config, 'map-0'),
    planHome: planHomeFor(config.path, process.cwd()),
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

function printWarnings(warnings: readonly string[]): void {
  for (const warning of warnings) console.error(`warning: ${warning}`);
}

/** Runs the command and returns its exit code. */
export async function runMapGenerate(options: MapGenerateOptions): Promise<number> {
  let project: GenerateProject | null;
  try {
    project = await resolveGenerateProject(options.project);
  } catch (err) {
    console.error(errorMessage(err));
    return 1;
  }
  if (!project) {
    console.error(NO_PROJECT);
    return 1;
  }

  const name = options.name ?? DEFAULT_ARCH_MAP_NAME;
  if (!ARCH_MAP_NAME.test(name)) {
    console.error(`--name must match ${ARCH_MAP_NAME.source}`);
    return 1;
  }

  const repoKeys = project.repos.map((repo) => repo.repoKey);
  let generated;
  try {
    generated = await generateArchMap({
      projectKey: project.key,
      projectTitle: project.config.name || project.key,
      repos: project.repos.map((repo) => ({ key: repo.repoKey, dir: repo.repoPath })),
      polyrepo: (project.config.workspace?.repos?.length ?? 0) > 0,
      name,
      imports: options.imports !== false,
      topics: options.topics !== false,
    });
  } catch (err) {
    console.error(errorMessage(err));
    return 1;
  }
  const { map, warnings } = generated;

  const validation = validateArchMap(map, { repoKeys });
  if (!validation.ok) {
    console.error('generated map failed validation:');
    for (const error of validation.errors) console.error(error);
    return 1;
  }

  if (options.dryRun) {
    console.log(JSON.stringify(map, null, 2));
    printWarnings(warnings);
    return 0;
  }

  const file = options.out
    ? resolve(process.cwd(), options.out)
    : join(project.planHome, ARCH_MAPS_DIR, `${name}${ARCH_MAP_SUFFIX}`);
  if (!options.force && (await exists(file))) {
    console.error(`${file} exists; pass --force to overwrite it`);
    return 1;
  }

  const tmp = `${file}.tmp-${process.pid}`;
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(tmp, `${JSON.stringify(map, null, 2)}\n`, 'utf8');
    await rename(tmp, file);
  } catch (err) {
    console.error(`could not write ${file}: ${errorMessage(err)}`);
    return 1;
  }
  console.log(`wrote ${file}: ${map.boxes.length} boxes, ${map.edges?.length ?? 0} edges (not committed)`);
  printWarnings(warnings);
  return 0;
}

export function registerMapGenerateCommand(map: Command): void {
  map
    .command('generate')
    .description('Draft an architecture map: one box per package or repo, edges from imports and message topics')
    .option('--project <key>', 'Project key (default: the project containing the cwd)')
    .option('--name <name>', 'Map name; writes .pan/maps/<name>.map.json', DEFAULT_ARCH_MAP_NAME)
    .option('--out <file>', 'Write the map to this file instead of .pan/maps/')
    .option('--force', 'Overwrite an existing map file')
    .option('--dry-run', 'Print the map JSON and write nothing')
    .option('--no-imports', 'Skip import and build-dependency edges')
    .option('--no-topics', 'Skip message-topic edges')
    .action(async (opts: MapGenerateOptions) => {
      await exitCli(await runMapGenerate(opts));
    });
}
