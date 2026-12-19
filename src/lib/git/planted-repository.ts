/**
 * PAN-6850: whether the repository git finds from a folder was made inside a worktree an agent can write.
 *
 * The sandbox write-denies `<folder>/.git` only when it exists at launch (`findRepoRoots`,
 * `agent-isolation/policy-input.ts`), and denying a missing one breaks git in the sandbox. An agent can
 * therefore write a `.git` in a subfolder of its worktree, naming a repository of its own. Host git run
 * there reads that repository's config: `git add` and `git status` run its `filter.<x>.clean`, and
 * `git diff` its `diff.<x>.textconv`. Code that knows only a folder (conversation snapshots, vault
 * captures, diffs) asks here first.
 *
 * A worktree that a registered checkout records is trusted: those records are write-denied. So is a
 * workspace folder itself, which Overdeck makes a repository before any launch. Any other repository
 * below a workspace folder, or inside a linked worktree of a registered checkout, is refused. One
 * elsewhere (a project nobody registered, a clone inside a primary checkout) is left alone: no
 * agent's sandbox can write there. Reads files only; spawns no git. It reads `projects.yaml` itself,
 * because `projects.ts` imports Effect and the vault modules, which use this, must not (NFR-7).
 */
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { parse as parseYaml } from 'yaml';

import { getOverdeckHome } from '../paths.js';
import { canonicalPathAsync } from '../projects/path-containment.js';
import { findGitToplevel, readGitDirs } from './git-dir-fs.js';

interface Registry {
  /** Every registered checkout. */
  checkouts: Set<string>;
  /** Their shared git dirs. */
  commonDirs: Set<string>;
  workspacesDirs: string[];
}

const real = (path: string): Promise<string> => realpath(path).catch(() => resolve(path));

interface RegisteredProject {
  path?: string;
  workspace?: { workspaces_dir?: string; repos?: Array<{ path: string }> };
}

/** The projects `projects.yaml` registers; none when the file is missing. Throws when it cannot be read or parsed. */
async function registeredProjects(): Promise<RegisteredProject[]> {
  const text = await readFile(join(getOverdeckHome(), 'projects.yaml'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const parsed = parseYaml(text) as { projects?: Record<string, RegisteredProject | null> | null } | null;
  return Object.values(parsed?.projects ?? {}).filter((project): project is RegisteredProject => project !== null);
}

async function readRegistry(): Promise<Registry> {
  const registry: Registry = { checkouts: new Set(), commonDirs: new Set(), workspacesDirs: [] };
  for (const config of await registeredProjects()) {
    if (!config.path) continue;
    const root = await canonicalPathAsync(config.path);
    registry.workspacesDirs.push(await real(join(root, config.workspace?.workspaces_dir ?? 'workspaces')));
    for (const checkout of [root, ...(config.workspace?.repos ?? []).map((repo) => resolve(root, repo.path))]) {
      const dirs = await readGitDirs(checkout);
      if (!dirs) continue;
      registry.checkouts.add(await real(checkout));
      registry.commonDirs.add(await real(dirs.commonDir));
    }
  }
  return registry;
}

/** Whether a registered checkout records `top` as one of its linked worktrees. */
async function isRegisteredWorktree(top: string, registry: Registry): Promise<boolean> {
  const dirs = await readGitDirs(top);
  if (!dirs?.linked) return false;
  const commonDir = await real(dirs.commonDir);
  const gitDir = await real(dirs.gitDir);
  if (!registry.commonDirs.has(commonDir) || dirname(gitDir) !== join(commonDir, 'worktrees')) return false;
  const recorded = await readFile(join(gitDir, 'gitdir'), 'utf8').then((text) => text.trim(), () => '');
  return recorded !== '' && (await real(dirname(resolve(gitDir, recorded)))) === top;
}

/** The top of the repository `dir` is in when an agent may have made it there, else null. */
export async function findPlantedRepository(dir: string): Promise<string | null> {
  const top = await findGitToplevel(dir);
  if (top === null) return null;
  const registry = await readRegistry();
  if (registry.checkouts.has(top) || await isRegisteredWorktree(top, registry)) return null;
  for (const workspacesDir of registry.workspacesDirs) {
    const inside = relative(workspacesDir, top);
    if (inside.includes(sep) && !inside.startsWith(`..${sep}`)) return top;
  }
  for (let outer = top; ;) {
    const next = await findGitToplevel(dirname(outer));
    if (next === null || next === outer) return null;
    if (await isRegisteredWorktree(next, registry)) return top;
    outer = next;
  }
}

/** Throws when an agent may have made the repository `dir` is in (`findPlantedRepository`). */
export async function assertNotPlantedRepository(dir: string): Promise<void> {
  const planted = await findPlantedRepository(dir);
  if (planted !== null) {
    throw new Error(`Refused to run git in ${planted}: it is a git repository inside an agent's workspace that no registered project has, and its own config could run commands on the host`);
  }
}
