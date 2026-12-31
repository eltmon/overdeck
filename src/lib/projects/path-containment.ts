/**
 * Filesystem-path containment: projects.yaml roots (PAN-4046), working folders and
 * attachment folders (PAN-8238).
 *
 * A leaf module with no project imports, so projects.ts and project-key.ts
 * share it without an import cycle.
 */
import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, posix, resolve, sep, win32 } from 'node:path';

/**
 * Absolute, symlink-free form of a projects.yaml or agent path. projects.yaml
 * keeps path strings as written, so `~` is expanded here. A path that does not
 * exist (a deleted workspace, a stale project root) resolves its deepest
 * existing ancestor and keeps the missing segments, so it still lands under a
 * root reached through a symlink.
 */
export function canonicalPath(path: string): string {
  const expanded = expandHome(path);
  let existing = resolve(expanded);
  const missing: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(existing), ...missing);
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return resolve(expanded);
      missing.unshift(basename(existing));
      existing = parent;
    }
  }
}

/** `canonicalPath` without sync fs, for request paths (`fs.promises.realpath`). */
export async function canonicalPathAsync(path: string): Promise<string> {
  const expanded = expandHome(path);
  let existing = resolve(expanded);
  const missing: string[] = [];
  for (;;) {
    try {
      return join(await realpath(existing), ...missing);
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return resolve(expanded);
      missing.unshift(basename(existing));
      existing = parent;
    }
  }
}

/** `path` with a leading `~` as the home directory; git and `fs` do not expand it. */
export function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith(`~${sep}`)) return join(homedir(), path.slice(2));
  return path;
}

/** The inverse for a message: `~/…` for a path under the home directory. */
export function displayPath(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
}

const ROOT_TTL_MS = 30_000;
const ROOT_CACHE_MAX = 256;
const rootCache = new Map<string, { canonical: string; at: number }>();

/**
 * `canonicalPath` for a projects.yaml root, memoized for 30 s (PAN-5812):
 * roots rarely move, and every lookup used to resolve all of them. The key is
 * the `~`-expanded absolute path, so a `~` root follows the current home
 * directory; only the symlink resolution is cached.
 */
function canonicalRoot(path: string): string {
  const key = resolve(expandHome(path));
  const hit = rootCache.get(key);
  if (hit && Date.now() - hit.at < ROOT_TTL_MS) return hit.canonical;
  const canonical = canonicalPath(path);
  rootCache.delete(key);
  rootCache.set(key, { canonical, at: Date.now() });
  if (rootCache.size > ROOT_CACHE_MAX) {
    const oldest = rootCache.keys().next().value;
    if (oldest !== undefined) rootCache.delete(oldest);
  }
  return canonical;
}

export function __resetCanonicalRootCacheForTests(): void {
  rootCache.clear();
}

/** `path` as the server hands it out: with `/` on Windows too, where Node and the agents take both. */
export function forwardSlashes(path: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? path.replaceAll('\\', '/') : path;
}

/**
 * `target` as a path below `root` with `/` separators; '' for `root` itself, null when it is outside.
 * Compares the names only: resolve links first where they matter. On Windows case does not count, both
 * separators do, and another drive or a network share is outside.
 */
export function relativeInside(root: string, target: string, platform: NodeJS.Platform = process.platform): string | null {
  const paths = platform === 'win32' ? win32 : posix;
  const rest = paths.relative(root, target);
  // For another drive or share, `relative` answers with the absolute target.
  if (paths.isAbsolute(rest) || rest === '..' || rest.startsWith(`..${paths.sep}`)) return null;
  return forwardSlashes(rest, platform);
}

/** True when `target` is `root` or lies under it (filesystem root included). */
export function isWithin(root: string, target: string, platform: NodeJS.Platform = process.platform): boolean {
  return relativeInside(root, target, platform) !== null;
}

interface RootIndex {
  at: number;
  /** Canonical root → key of its project; the first of two projects with one root wins. */
  keys: Map<string, string>;
}
const rootIndexes = new WeakMap<object, RootIndex>();

/** Windows paths compare without case, as `path.relative` does. */
const rootIndexKey = (path: string): string => (sep === '\\' ? path.toLowerCase() : path);

/**
 * The projects by canonical root, built once per projects object and at most every 30 s (PAN-7159).
 * `loadProjectsConfigSync` returns the same object until projects.yaml changes; a writer edits its own copy.
 */
function rootIndexOf(projects: Record<string, { path?: string }>): RootIndex {
  const known = rootIndexes.get(projects);
  if (known && Date.now() - known.at < ROOT_TTL_MS) return known;
  const index: RootIndex = { at: Date.now(), keys: new Map() };
  for (const [key, project] of Object.entries(projects)) {
    if (!project.path) continue;
    const root = rootIndexKey(canonicalRoot(project.path));
    if (!index.keys.has(root)) index.keys.set(root, key);
  }
  rootIndexes.set(projects, index);
  return index;
}

/**
 * The `[key, project]` entry whose root contains `path`, or null. The deepest
 * root wins, so a nested project beats its parent. Entries without a path are
 * skipped. The target is resolved on every call and then looked up folder by
 * folder, so a call costs the depth of the path, not the number of projects
 * (PAN-7159). Do not add projects to an object that was passed here.
 */
export function findContainingProject<T extends { path?: string }>(
  projects: Record<string, T>,
  path: string,
): [string, T] | null {
  const { keys } = rootIndexOf(projects);
  for (let folder = canonicalPath(path); ;) {
    const key = keys.get(rootIndexKey(folder));
    if (key !== undefined) return [key, projects[key]!];
    const parent = dirname(folder);
    if (parent === folder) return null;
    folder = parent;
  }
}

/** `findContainingProject` without sync fs, for request paths. */
export async function findContainingProjectAsync<T extends { path?: string }>(
  projects: Record<string, T>,
  path: string,
): Promise<[string, T] | null> {
  const target = await canonicalPathAsync(path);
  let best: { entry: [string, T]; depth: number } | null = null;
  for (const [key, project] of Object.entries(projects)) {
    if (!project.path) continue;
    const root = await canonicalPathAsync(project.path);
    if (!isWithin(root, target)) continue;
    if (!best || root.length > best.depth) best = { entry: [key, project], depth: root.length };
  }
  return best?.entry ?? null;
}
