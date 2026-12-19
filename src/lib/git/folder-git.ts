/**
 * PAN-6850: whether git, run in a folder, could use a repository made inside a worktree an agent can write.
 *
 * The sandbox write-denies `<folder>/.git` only when it exists at launch (`findRepoRoots`,
 * `agent-isolation/policy-input.ts`), and denying a missing one breaks git in the sandbox. An agent can
 * therefore make a repository in a subfolder of its worktree. Host git run there reads that repository's
 * config: `git add` and `git status` run its `filter.<x>.clean`, and `git diff` its `diff.<x>.textconv`.
 * Code that knows only a folder (conversation snapshots, vault captures, diffs) asks here first.
 *
 * The check fails closed. It does not work out which repository git would use, because a parser that
 * disagrees with git on one layout lets that layout through. It walks up from the folder, as git does, and
 * the first folder git might stop at must be one Overdeck knows: a registered checkout, a worktree a
 * registered checkout records (those records are write-denied), or a workspace folder, which Overdeck makes
 * a repository before any launch. Git might stop at a folder with any `.git` entry, readable or not, and at
 * one that is itself a git dir (a bare repository, whose `core.worktree` can name the folder).
 *
 * Any other such folder is refused when it lies in a workspace folder or in a linked worktree of a
 * registered checkout. One elsewhere (a project nobody registered, a clone inside a primary checkout) is
 * left alone: no agent's sandbox can write there.
 *
 * Reads files only; spawns no git. It reads `projects.yaml` itself, because `projects.ts` imports Effect and
 * the vault modules, which use this, must not (NFR-7).
 */
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { parse as parseYaml } from 'yaml';

import { getOverdeckHome } from '../paths.js';
import { canonicalPathAsync } from '../projects/path-containment.js';
import { readGitDirs } from './git-dir-fs.js';

interface RegisteredProject {
  path?: string;
  workspace?: { workspaces_dir?: string; repos?: Array<{ path: string }> };
}

interface Registry {
  /** Every registered checkout. */
  checkouts: Set<string>;
  /** `<shared git dir>/worktrees` of each: the folder its worktree records are in. */
  worktreeRecords: Set<string>;
  workspacesDirs: Set<string>;
}

const real = (path: string): Promise<string> => realpath(path).catch(() => resolve(path));

let parsedProjects: { file: string; mtimeMs: number; size: number; projects: RegisteredProject[] } | null = null;

/** The projects `projects.yaml` registers, parsed again only when the file changed; none when it is missing. */
async function registeredProjects(): Promise<RegisteredProject[]> {
  const file = join(getOverdeckHome(), 'projects.yaml');
  let text: string;
  let info: { mtimeMs: number; size: number };
  try {
    info = await stat(file);
    if (parsedProjects?.file === file && parsedProjects.mtimeMs === info.mtimeMs && parsedProjects.size === info.size) return parsedProjects.projects;
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  let parsed: { projects?: Record<string, RegisteredProject | null> | null } | null;
  try {
    parsed = parseYaml(text);
  } catch {
    // The parser's message quotes lines of the file, which can hold secrets (PAN-5743).
    throw new Error(`cannot parse ${file}, which says which repositories are registered`);
  }
  const projects = Object.values(parsed?.projects ?? {}).filter((project): project is RegisteredProject => project !== null);
  parsedProjects = { file, mtimeMs: info.mtimeMs, size: info.size, projects };
  return projects;
}

async function readRegistry(): Promise<Registry> {
  const registry: Registry = { checkouts: new Set(), worktreeRecords: new Set(), workspacesDirs: new Set() };
  for (const config of await registeredProjects()) {
    if (!config.path) continue;
    const root = await canonicalPathAsync(config.path);
    registry.workspacesDirs.add(await real(join(root, config.workspace?.workspaces_dir ?? 'workspaces')));
    for (const checkout of [root, ...(config.workspace?.repos ?? []).map((repo) => resolve(root, repo.path))]) {
      const dirs = await readGitDirs(checkout);
      if (!dirs) continue;
      registry.checkouts.add(await real(checkout));
      registry.worktreeRecords.add(join(await real(dirs.commonDir), 'worktrees'));
    }
  }
  return registry;
}

/** Whether `path` exists; a path that cannot be looked at counts as one. */
async function present(path: string): Promise<boolean> {
  return lstat(path).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT' && error.code !== 'ENOTDIR');
}

/** Whether git, climbing from below, might stop at `folder`: at a `.git` entry, or at `folder` as a git dir. */
async function gitMightStopAt(folder: string): Promise<'.git' | 'git dir' | null> {
  if (await present(join(folder, '.git'))) return '.git';
  if (!(await present(join(folder, 'HEAD')))) return null;
  // git finds `objects` and `refs` through `commondir` when there is one.
  const [commondir, objects, refs] = await Promise.all(['commondir', 'objects', 'refs'].map((name) => present(join(folder, name))));
  return commondir || (objects && refs) ? 'git dir' : null;
}

/**
 * Whether a registered checkout records `folder` as one of its linked worktrees. The `.git` file is read as
 * git reads it (everything after `gitdir: ` but the line ends), so both open the same git dir.
 */
async function isRegisteredWorktree(folder: string, registry: Registry): Promise<boolean> {
  const pointer = /^gitdir: ([^]+?)[\r\n]*$/.exec(await readFile(join(folder, '.git'), 'utf8').catch(() => ''))?.[1];
  if (!pointer) return false;
  const gitDir = await realpath(resolve(folder, pointer)).catch(() => null);
  if (gitDir === null || !registry.worktreeRecords.has(dirname(gitDir))) return false;
  const recorded = await readFile(join(gitDir, 'gitdir'), 'utf8').then((text) => text.trim(), () => '');
  return recorded !== '' && (await real(dirname(resolve(gitDir, recorded)))) === folder;
}

/** The folder git might stop at when an agent may have made the repository there, else null. Throws when the registry cannot be read. */
async function plantedRepositoryAt(dir: string): Promise<string | null> {
  const start = await realpath(dir).catch(() => null);
  if (start === null) return null; // git cannot run in a folder that is not there
  const registry = await readRegistry();
  let unknown: string | null = null;
  for (let folder = start; ;) {
    const stop = await gitMightStopAt(folder);
    const inWorkspacesDir = registry.workspacesDirs.has(dirname(folder));
    const worktree = stop === '.git' && await isRegisteredWorktree(folder, registry);
    if (unknown === null && stop !== null) {
      if (stop === '.git' && (worktree || inWorkspacesDir || registry.checkouts.has(folder))) return null;
      unknown = folder;
    }
    if (unknown !== null && (worktree || inWorkspacesDir)) return unknown;
    const parent = dirname(folder);
    if (parent === folder) return null;
    folder = parent;
  }
}

/**
 * The folder of the repository git might use from `dir` when an agent may have made it, else null. When the
 * project registry cannot be read nothing can be trusted, so the answer is `dir` itself.
 */
export async function findPlantedRepository(dir: string): Promise<string | null> {
  return plantedRepositoryAt(dir).catch((error: unknown) => {
    console.warn(`[planted-repository] Refused to run git in ${dir}: ${error instanceof Error ? error.message : String(error)}`);
    return dir;
  });
}

/** Throws when an agent may have made the repository git might use from `dir`, or when that cannot be told. */
export async function assertNotPlantedRepository(dir: string): Promise<void> {
  const planted = await plantedRepositoryAt(dir).catch((error: unknown) => {
    throw new Error(`Refused to run git in ${dir}: ${error instanceof Error ? error.message : String(error)}`);
  });
  if (planted !== null) {
    throw new Error(`Refused to run git in ${planted}: it looks like a git repository inside an agent's workspace that no registered project has, and its own config could run commands on the host`);
  }
}
