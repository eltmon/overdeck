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

import { findContainingProjectAsync } from '../projects/path-containment.js';
import { listProjectsAsync } from '../projects.js';

export interface CwdContainmentDeps {
  listProjects?: () => Promise<Array<{ key: string; config: { path?: string } }>>;
}

/** Why `cwd` is refused, as the `Invalid cwd: …` error text, or null when it is accepted. */
export async function cwdRefusal(cwd: string, deps: CwdContainmentDeps = {}): Promise<string | null> {
  if (!cwd.startsWith('/')) return `Invalid cwd: ${cwd} is not an absolute path`;
  if (cwd.split('/').includes('..')) return `Invalid cwd: ${cwd} contains ".."`;
  let resolved: string;
  try {
    resolved = await realpath(cwd);
    if (!(await stat(resolved)).isDirectory()) return `Invalid cwd: ${cwd} is not a directory`;
  } catch {
    return `Invalid cwd: ${cwd} does not exist or cannot be read`;
  }
  const home = homedir();
  if (resolved === home || resolved.startsWith(`${home}/`)) return null;
  const projects = await (deps.listProjects ?? listProjectsAsync)();
  const roots = Object.fromEntries(projects.map(({ key, config }) => [key, config]));
  if (await findContainingProjectAsync(roots, resolved)) return null;
  const target = resolved === cwd ? cwd : `${cwd} (resolves to ${resolved})`;
  return `Invalid cwd: ${target} is outside your home directory and every registered project`;
}
