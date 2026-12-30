/**
 * PAN-8021: Git itself refuses the remote of a project with `push_policy: never`.
 *
 * Two files under `<OVERDECK_HOME>/host-git/` do it. `no-remote.gitconfig` forbids every protocol.
 * `stays-local.gitconfig` includes it for the repositories of such projects, by their Git dir: the main
 * folder and its worktrees. The environment of the dashboard and of `pan` names the second file through
 * `GIT_CONFIG_COUNT`, which outranks every config file, so a repository's own setting cannot allow a
 * protocol again. A fetch, `ls-remote` or push then exits before any contact, and every other repository
 * works as before. A child process inherits the environment, a terminal pane too.
 *
 * Synchronous: it runs before anything else at the start of `pan` and of the dashboard, writes two small
 * files, and only when their text changed.
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { GIT_REPO_EXEC_GUARD_MARKER } from '../git-repo-exec-guard.js';
import { getOverdeckHome } from '../paths.js';
import { loadProjectsConfigSync, type ProjectsConfig } from '../projects.js';
import { subscribeProjectsConfigInvalidation } from '../projects-cache-events.js';
import { canonicalPath } from '../projects/path-containment.js';
import { projectStaysLocal } from '../projects/stays-local.js';

/** Git's own protocols by name too: a repository can allow one by its name, which outranks `protocol.allow`. */
const PROTOCOLS = ['file', 'git', 'ssh', 'http', 'https', 'ext'];

const folder = (): string => join(getOverdeckHome(), 'host-git');
/** The file the environment names. */
export const staysLocalGitConfig = (): string => join(folder(), 'stays-local.gitconfig');

function readOr(path: string, otherwise: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return otherwise;
  }
}

/** The Git dir the worktrees of the checkout share. A project can itself be a linked worktree. */
function commonGitDir(checkout: string): string {
  const dotGit = join(checkout, '.git');
  try {
    if (statSync(dotGit).isDirectory()) return canonicalPath(dotGit);
  } catch {
    return dotGit;
  }
  const pointer = /^gitdir:\s*(.+)$/m.exec(readOr(dotGit, ''))?.[1]?.trim();
  if (!pointer) return dotGit;
  const gitDir = resolve(checkout, pointer);
  const common = readOr(join(gitDir, 'commondir'), '').trim();
  return canonicalPath(common ? resolve(gitDir, common) : gitDir);
}

const quoted = (value: string): string => `"${value.replace(/(["\\])/g, '\\$1')}"`;
/** `gitdir:` takes a glob. */
const literal = (path: string): string => path.replace(/[*?[\]\\]/g, '\\$&');

function staysLocalText(config: ProjectsConfig): string {
  const include = (pattern: string) => `[includeIf ${quoted(`gitdir:${pattern}`)}]\n\tpath = ${quoted(join(folder(), 'no-remote.gitconfig'))}\n`;
  const dirs = Object.values(config.projects ?? {})
    .filter((project) => projectStaysLocal(project) && project.path)
    .map((project) => literal(commonGitDir(canonicalPath(project.path))));
  // The first entry matches the main folder, the second its worktrees.
  return [...new Set(dirs)].sort().flatMap((dir) => [include(dir), include(`${dir}/`)]).join('');
}

/** Puts the text there in one step, so that a concurrent git never reads half of it. */
function replace(path: string, text: string): void {
  if (readOr(path, '\0') === text) return;
  mkdirSync(folder(), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}`;
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, path);
}

/** Writes both files for the projects as they are now. Keeps the last ones when `projects.yaml` cannot be read. */
export function writeStaysLocalBlock(): void {
  let config: ProjectsConfig;
  try {
    config = loadProjectsConfigSync();
  } catch {
    return;
  }
  replace(join(folder(), 'no-remote.gitconfig'), ['[protocol]', ...PROTOCOLS.map((name) => `[protocol "${name}"]`)].map((section) => `${section}\n\tallow = never\n`).join(''));
  replace(staysLocalGitConfig(), staysLocalText(config));
}

/**
 * Names the file in the Git config entries of `env`, in place and once. The entry goes before those of the exec guard
 * (`applyGitRepoExecGuard`), because a terminal pane gives up everything from the guard on. An environment inherited
 * from a running dashboard has the guard already.
 */
export function addStaysLocalInclude(env: NodeJS.ProcessEnv): void {
  const count = Math.max(0, Number(env.GIT_CONFIG_COUNT ?? '0') || 0);
  const entries = Array.from({ length: count }, (_, index) => [env[`GIT_CONFIG_KEY_${index}`], env[`GIT_CONFIG_VALUE_${index}`]]);
  const file = staysLocalGitConfig();
  if (entries.some(([key, value]) => key === 'include.path' && value === file)) return;
  const marker = env[GIT_REPO_EXEC_GUARD_MARKER];
  const at = marker === undefined ? count : Number(marker);
  entries.splice(at, 0, ['include.path', file]);
  entries.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  env.GIT_CONFIG_COUNT = String(entries.length);
  if (marker !== undefined) env[GIT_REPO_EXEC_GUARD_MARKER] = String(at + 1);
}

let isWatching = false;

/** At the start of a process, before `applyGitRepoExecGuard`: the files, the entry, and new files after each change of `projects.yaml`. */
export function installStaysLocalBlock(env: NodeJS.ProcessEnv = process.env): void {
  try {
    writeStaysLocalBlock();
  } catch (error) {
    console.warn(`PAN-8021: could not write ${staysLocalGitConfig()}, so only Overdeck's own checks keep a project with push_policy never from its remote: ${error instanceof Error ? error.message : String(error)}`);
  }
  addStaysLocalInclude(env);
  if (isWatching) return;
  isWatching = true;
  subscribeProjectsConfigInvalidation(() => {
    try {
      writeStaysLocalBlock();
    } catch { /* The next look writes them. */ }
  });
}
