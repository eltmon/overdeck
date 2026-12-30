/**
 * PAN-8064: the copies of the user's settings in a workspace. Every workspace used to get the user's `config.yaml`,
 * `projects.yaml`, `settings.json` and `mcp.json` as they are, with provider keys and tracker tokens. No workspace gets
 * them now. A workspace of Overdeck itself gets a `config.yaml` and a `projects.yaml` without secrets.
 *
 * The old copies go at each start of the main dashboard. Most differ from today's files because those changed, so an
 * old copy is also known by its write time: setup wrote the copies right after `.claude/.caveman-variant`, and a hand
 * edit moves the time. In doubt a file stays, and `pan doctor` names it. No content is ever printed.
 *
 * Async only: the dashboard server calls this.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { hostGitEnv } from '../git/folder-git.js';
import { getCanonicalOverdeckHome, getOverdeckHome } from '../paths.js';
import { listProjectsSync } from '../projects.js';
import { expandHome } from '../projects/path-containment.js';
import { isProjectOurs } from '../projects/responsible.js';
import type { WorkspaceConfig } from '../workspace-config.js';
import { workspaceSetupPaths } from '../workspaces/overdeck-written-paths.js';
import { fileHash, readWrittenFilesRecord } from '../workspaces/written-files-record.js';
import { isUnchangedTestCopy, testConfigYaml, testProjectsYaml } from './overdeck-test-config.js';

/** Paths relative to the workspace. `kept` are the files that Overdeck did not write, or that somebody changed. */
export interface SettingsCopies { written: string[]; removed: string[]; kept: string[]; errors: string[] }
export interface CopiesProject { path: string; workspace?: WorkspaceConfig }

const execFileAsync = promisify(execFile);
const OVERDECK_PACKAGE = '@overdeck/core';
const CLAUDE_SETTINGS = '.claude/settings.json';
/** Setup wrote the old copies within 30 ms after this file. */
const VARIANT_FILE = '.claude/.caveman-variant';
const SETUP_WINDOW_MS = 2_000;

/** Each path that setup used to write, with the user's file it copied. */
const oldCopies = (): Array<{ path: string; source: string }> => [
  { path: '.overdeck/config.yaml', source: join(getCanonicalOverdeckHome(), 'config.yaml') },
  { path: '.overdeck/projects.yaml', source: join(getCanonicalOverdeckHome(), 'projects.yaml') },
  { path: '.overdeck/settings.json', source: join(getCanonicalOverdeckHome(), 'settings.json') },
  { path: '.claude/mcp.json', source: join(homedir(), '.claude', 'mcp.json') },
];

const nothing = (): SettingsCopies => ({ written: [], removed: [], kept: [], errors: [] });

const isMissing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

/** A YAML or JSON error quotes the text it stopped at, and that text can hold a key. */
function reason(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (error instanceof SyntaxError) return 'it is not valid JSON';
  return error.name.startsWith('YAML') ? 'it is not valid YAML' : error.message;
}

async function lstatIfPresent(path: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function readIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf-8');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** Decided by the package name, so a fork counts too. Whoever fakes the name gets a file without secrets. */
export async function isOverdeckWorkspace(workspacePath: string): Promise<boolean> {
  try {
    const manifest = JSON.parse(await readFile(join(workspacePath, 'package.json'), 'utf-8')) as { name?: unknown } | null;
    return manifest?.name === OVERDECK_PACKAGE;
  } catch {
    return false;
  }
}

/** False when a link leads the folder out of the workspace, for example to the user's own `~/.overdeck`. */
async function isOwnFolder(workspacePath: string, folder: string): Promise<boolean> {
  return await realpath(join(workspacePath, folder)) === join(await realpath(workspacePath), folder);
}

/** Whether Overdeck may write `path`: it is missing, or an unchanged copy that Overdeck wrote. */
async function mayWrite(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile() && isUnchangedTestCopy(await readFile(path, 'utf-8'));
  } catch (error) {
    if (isMissing(error)) return true;
    throw error;
  }
}

/** By default only the owner can read it, and the rename replaces a link at `path` instead of following it. */
async function replaceFile(path: string, text: string, mode = 0o600): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { mode, flag: 'wx' });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function writeTestCopies(workspacePath: string, project: CopiesProject, result: SettingsCopies): Promise<void> {
  const home = getOverdeckHome();
  const copies = [
    { name: 'config.yaml', build: testConfigYaml },
    { name: 'projects.yaml', build: (source: string) => testProjectsYaml(source, project.path) },
  ];
  await mkdir(join(workspacePath, '.overdeck'), { recursive: true });
  const ownFolder = await isOwnFolder(workspacePath, '.overdeck');
  for (const { name, build } of copies) {
    const relativePath = `.overdeck/${name}`;
    try {
      const source = await readIfPresent(join(home, name));
      if (source === null) continue;
      const target = join(workspacePath, relativePath);
      if (!ownFolder || !await mayWrite(target)) {
        result.kept.push(relativePath);
        continue;
      }
      await replaceFile(target, await build(source));
      result.written.push(relativePath);
    } catch (error) {
      result.errors.push(`${relativePath}: ${reason(error)}`);
    }
  }
}

/** Which of the paths git tracks: those are the project's own. Without a `.git`, git would answer for a checkout above. */
async function trackedPaths(workspacePath: string): Promise<Set<string>> {
  if (await lstatIfPresent(join(workspacePath, '.git')) === null) return new Set();
  const paths = [...oldCopies().map(({ path }) => path), CLAUDE_SETTINGS];
  const { stdout } = await execFileAsync('git', ['ls-files', '-z', '--', ...paths], {
    cwd: workspacePath, env: await hostGitEnv(workspacePath), timeout: 30_000,
  });
  return new Set(stdout.split('\0').filter(Boolean));
}

/** Whether the project's `workspace` config makes setup write `path`. */
async function isTemplatePath(project: CopiesProject, path: string): Promise<boolean> {
  return project.workspace !== undefined
    && (await workspaceSetupPaths(expandHome(project.path), project.workspace)).includes(path);
}

/** Who a file belongs to. `leave` is a file with a known owner, so nobody has to look at it. */
type Verdict = 'leave' | 'remove' | 'keep';

async function judgeCopy(
  workspacePath: string, project: CopiesProject, copy: { path: string; source: string }, tracked: () => Promise<Set<string>>,
): Promise<Verdict> {
  const file = join(workspacePath, copy.path);
  const stats = await lstatIfPresent(file);
  if (stats === null) return 'leave';
  // Behind a linked folder is a file of somewhere else, perhaps the user's own.
  if (!stats.isFile() || !await isOwnFolder(workspacePath, dirname(copy.path))) return 'keep';
  const content = await readFile(file);
  if (isUnchangedTestCopy(content.toString('utf-8')) || (await tracked()).has(copy.path)) return 'leave';

  // The project's template can write this path too, and at the same moment as setup wrote the copies.
  const fromTemplate = await isTemplatePath(project, copy.path);
  if (fromTemplate) {
    const recorded = (await readWrittenFilesRecord(workspacePath))?.[copy.path];
    if (recorded !== undefined && recorded === await fileHash(file)) return 'leave';
  }
  const source = await readFile(copy.source).catch(() => null);
  if (source !== null && content.equals(source)) return 'remove';
  if (fromTemplate) return 'keep';
  const variant = await lstatIfPresent(join(workspacePath, VARIANT_FILE));
  const age = variant === null ? -1 : Number(stats.mtimeMs) - Number(variant.mtimeMs);
  return age >= 0 && age <= SETUP_WINDOW_MS ? 'remove' : 'keep';
}

type Json = Record<string, unknown>;
const asMap = (value: unknown): Json => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : {});

/** The `env` of the user's own Claude settings; empty when there is none or it cannot be read as JSON. */
async function readUserEnv(): Promise<Json> {
  try {
    return asMap(asMap(JSON.parse(await readFile(join(homedir(), CLAUDE_SETTINGS), 'utf-8'))).env);
  } catch {
    return {};
  }
}

/**
 * Setup merged the user's `env` into the workspace's Claude settings. Takes out the entries that equal the user's. Any
 * other entry can be an old value of theirs, so the file is named, unless the project tracks it or its template writes it.
 */
async function removeUserEnv(
  workspacePath: string, project: CopiesProject, tracked: () => Promise<Set<string>>, dryRun: boolean, result: SettingsCopies,
): Promise<void> {
  const file = join(workspacePath, CLAUDE_SETTINGS);
  const text = await readIfPresent(file);
  if (text === null) return;
  const settings = asMap(JSON.parse(text));
  const env = asMap(settings.env);
  if (Object.keys(env).length === 0 || (await tracked()).has(CLAUDE_SETTINGS)) return;
  const userEnv = await readUserEnv();
  const copied = Object.keys(env).filter((name) => Object.hasOwn(userEnv, name) && env[name] === userEnv[name]);
  if (copied.length < Object.keys(env).length && !await isTemplatePath(project, CLAUDE_SETTINGS)) result.kept.push(CLAUDE_SETTINGS);
  if (copied.length === 0) return;

  const stats = await lstat(file);
  if (!stats.isFile() || !await isOwnFolder(workspacePath, dirname(CLAUDE_SETTINGS))) {
    result.kept.push(CLAUDE_SETTINGS);
    return;
  }
  for (const name of copied) delete env[name];
  if (Object.keys(env).length === 0) delete settings.env;
  if (!dryRun) await replaceFile(file, JSON.stringify(settings, null, 2), stats.mode & 0o777);
  result.removed.push(`${CLAUDE_SETTINGS} (env entries)`);
}

/** Removes the copies that Overdeck made before PAN-8064, and only those. Never throws. */
export async function removeSettingsCopies(
  workspacePath: string, project: CopiesProject, { dryRun = false }: { dryRun?: boolean } = {},
): Promise<SettingsCopies> {
  const result = nothing();
  let answer: Promise<Set<string>> | undefined;
  const tracked = (): Promise<Set<string>> => (answer ??= trackedPaths(workspacePath));
  for (const copy of oldCopies()) {
    try {
      const verdict = await judgeCopy(workspacePath, project, copy, tracked);
      if (verdict === 'keep') result.kept.push(copy.path);
      if (verdict !== 'remove') continue;
      if (!dryRun) await unlink(join(workspacePath, copy.path));
      result.removed.push(copy.path);
    } catch (error) {
      result.kept.push(copy.path);
      result.errors.push(`${copy.path}: ${reason(error)}`);
    }
  }
  try {
    await removeUserEnv(workspacePath, project, tracked, dryRun, result);
  } catch (error) {
    result.kept.push(CLAUDE_SETTINGS);
    result.errors.push(`${CLAUDE_SETTINGS}: ${reason(error)}`);
  }
  result.kept = [...new Set(result.kept)];
  return result;
}

/** For creation, `pan workspace use-config` and the copy-settings route. Reports its failures and never throws. */
export async function refreshSettingsCopies(workspacePath: string, project: CopiesProject): Promise<SettingsCopies> {
  const result = await removeSettingsCopies(workspacePath, project);
  try {
    if (await isOverdeckWorkspace(workspacePath)) await writeTestCopies(workspacePath, project, result);
  } catch (error) {
    result.errors.push(`.overdeck: ${reason(error)}`);
  }
  result.kept = [...new Set(result.kept)];
  return result;
}

/**
 * The cleanup of all workspaces of the projects that this dashboard is responsible for. Returns only the workspaces
 * with something to say. Setup only ever ran in `feature-*`; other folders there are somebody's own.
 */
export async function sweepSettingsCopies(options: { dryRun?: boolean } = {}): Promise<Array<{ workspace: string } & SettingsCopies>> {
  const reports: Array<{ workspace: string } & SettingsCopies> = [];
  for (const { key, config } of listProjectsSync()) {
    if (!isProjectOurs(key)) continue;
    const folder = join(expandHome(config.path), config.workspace?.workspaces_dir || 'workspaces');
    try {
      const entries = await readdir(folder, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.startsWith('feature-')) continue;
        const workspace = join(folder, entry.name);
        const result = await removeSettingsCopies(workspace, config, options);
        if (result.removed.length > 0 && !options.dryRun && await isOverdeckWorkspace(workspace)) {
          await writeTestCopies(workspace, config, result).catch((error) => result.errors.push(`.overdeck: ${reason(error)}`));
          result.kept = [...new Set(result.kept)];
        }
        if (Object.values(result).some((list) => list.length > 0)) reports.push({ workspace, ...result });
      }
    } catch (error) {
      if (!isMissing(error)) reports.push({ workspace: folder, ...nothing(), errors: [reason(error)] });
    }
  }
  return reports;
}

/** At the start of the main dashboard: the cleanup, with one line for what went and one for what stays. */
export async function sweepSettingsCopiesAtBoot(): Promise<void> {
  const reports = await sweepSettingsCopies();
  const cleaned = reports.filter(({ removed }) => removed.length > 0);
  if (cleaned.length > 0) {
    const count = cleaned.reduce((sum, { removed }) => sum + removed.length, 0);
    console.log(`[overdeck] Removed ${count} settings copies from ${cleaned.length} workspaces`);
  }
  const kept = reports.flatMap(({ workspace, kept: paths }) => paths.map((path) => join(workspace, path)));
  if (kept.length > 0) console.log(`[overdeck] Kept settings files that Overdeck did not write or somebody changed: ${kept.join(', ')}`);
  const errors = reports.flatMap(({ workspace, errors: reasons }) => reasons.map((why) => `${workspace}: ${why}`));
  if (errors.length > 0) console.warn(`[overdeck] Could not check all settings copies: ${errors.join('; ')}`);
}
