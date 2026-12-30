/**
 * PAN-8064: the copies of the user's settings in a workspace. Every workspace used to get the user's `config.yaml`,
 * `projects.yaml`, `settings.json` and `mcp.json` as they are, with provider keys and tracker tokens. No workspace gets
 * them now. A workspace of Overdeck itself gets a `config.yaml` and a `projects.yaml` without secrets.
 *
 * Async only: the dashboard server calls this.
 */
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getOverdeckHome } from '../paths.js';
import type { WorkspaceConfig } from '../workspace-config.js';
import { isUnchangedTestCopy, testConfigYaml, testProjectsYaml } from './overdeck-test-config.js';

/** Paths relative to the workspace. `kept` are the files that Overdeck did not write, or that somebody changed. */
export interface SettingsCopies { written: string[]; removed: string[]; kept: string[]; errors: string[] }
export interface CopiesProject { path: string; workspace?: WorkspaceConfig }

const OVERDECK_PACKAGE = '@overdeck/core';

const isMissing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

/** A YAML error quotes the line it stopped at, and that line can hold a key. */
function reason(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.name.startsWith('YAML') ? 'it is not valid YAML' : error.message;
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

/** Only the owner can read it, and the rename replaces a link at `path` instead of following it. */
async function replaceFile(path: string, text: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: 'wx' });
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

/** For creation, `pan workspace use-config` and the copy-settings route. Reports its failures and never throws. */
export async function refreshSettingsCopies(workspacePath: string, project: CopiesProject): Promise<SettingsCopies> {
  const result: SettingsCopies = { written: [], removed: [], kept: [], errors: [] };
  try {
    if (await isOverdeckWorkspace(workspacePath)) await writeTestCopies(workspacePath, project, result);
  } catch (error) {
    result.errors.push(`.overdeck: ${reason(error)}`);
  }
  return result;
}
