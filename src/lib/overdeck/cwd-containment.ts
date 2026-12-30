/**
 * Shared cwd containment check for conversation-forks.ts and
 * conversation-runtime.ts (PAN-4338, collapsing two identical copies).
 *
 * A cwd must be a real, absolute directory that resolves inside the user's
 * home or inside a registered project's resolved root (PAN-6888: the operator
 * registered that root, so a project on another disk, linked or not, is
 * trusted). Both sides are compared resolved, so a link inside a project that
 * leaves it is refused.
 *
 * It does not check for a project's primary checkout: conversation-runtime.ts's
 * callers validate an *existing* conversation's recorded cwd and must keep
 * accepting a primary checkout there.
 */
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { win32 } from 'node:path';

import { findContainingProjectAsync } from '../projects/path-containment.js';
import { listProjectsAsync } from '../projects.js';

export interface CwdContainmentDeps {
  listProjects?: () => Promise<Array<{ key: string; config: { path?: string } }>>;
}

/**
 * True when `path` is `root` or lies below it. Both are resolved, absolute paths.
 * On Windows `relative` also ignores case, and it answers with an absolute path
 * for another drive or a network folder (PAN-531).
 */
export function isInsideFolder(root: string, path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return path === root || path.startsWith(`${root}/`);
  const rest = win32.relative(root, path);
  return rest !== '..' && !rest.startsWith('..\\') && !win32.isAbsolute(rest);
}

/** `path` begins at a root of this system: `/` here, a drive or a share on Windows. */
export function isAbsoluteCwd(path: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' ? win32.isAbsolute(path) : path.startsWith('/');
}

/** Why `cwd` is refused, as the `Invalid cwd: …` error text, or null when it is accepted. */
export async function cwdRefusal(cwd: string, deps: CwdContainmentDeps = {}): Promise<string | null> {
  const windows = process.platform === 'win32';
  if (!isAbsoluteCwd(cwd)) return `Invalid cwd: ${cwd} is not an absolute path`;
  if (cwd.split(windows ? /[\\/]/ : '/').includes('..')) return `Invalid cwd: ${cwd} contains ".."`;
  let resolved: string;
  try {
    resolved = await realpath(cwd);
    if (!(await stat(resolved)).isDirectory()) return `Invalid cwd: ${cwd} is not a directory`;
  } catch {
    return `Invalid cwd: ${cwd} does not exist or cannot be read`;
  }
  if (isInsideFolder(homedir(), resolved)) return null;
  const projects = await (deps.listProjects ?? listProjectsAsync)();
  const roots = Object.fromEntries(projects.map(({ key, config }) => [key, config]));
  if (await findContainingProjectAsync(roots, resolved)) return null;
  // findContainingProjectAsync compares with `/`, so on Windows it finds nothing.
  for (const { config } of windows ? projects : []) {
    if (config.path && isInsideFolder(await realpath(config.path).catch(() => config.path!), resolved)) return null;
  }
  const target = resolved === cwd ? cwd : `${cwd} (resolves to ${resolved})`;
  return `Invalid cwd: ${target} is outside your home directory and every registered project`;
}
