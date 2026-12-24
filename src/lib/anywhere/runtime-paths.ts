/**
 * Pure path facts about the `pan connect` runtime and npx installs (PAN-4656,
 * PAN-4722). Kept apart from `connect-runtime.ts`, which runs npm through
 * `node:child_process`, so a module that only asks "where is the runtime?"
 * (`deploy/dashboard-copy.ts`, PAN-7119) loads no process code.
 */

import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** True when `root` has a path segment `_npx` (`/_npx/` or `\_npx\`). */
export function isNpxCacheRoot(root: string): boolean {
  return root.split(/[\\/]/).includes('_npx');
}

export function runtimePrefix(overdeckHome: string): string {
  return join(overdeckHome, 'runtime');
}

export function runtimePackageRoot(overdeckHome: string): string {
  return join(runtimePrefix(overdeckHome), 'node_modules', '@overdeck', 'core');
}

/** `path` with symlinks resolved, or just normalized when it does not exist. */
function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * True when `root` is the package `pan connect` installed into
 * `<overdeckHome>/runtime` (PAN-4722): updates must go there, not to the
 * global npm prefix. Sync because its callers are sync; it is one realpath,
 * not a child process.
 */
export function isRuntimePackageRoot(root: string, overdeckHome: string): boolean {
  return canonicalPath(root) === canonicalPath(runtimePackageRoot(overdeckHome));
}
