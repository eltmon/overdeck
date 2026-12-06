/**
 * PAN-5729: `~/.overdeck/deployments/dashboard/current` is a symlink to the
 * reload generation that is live now. The supervisor's systemd unit, launchd
 * agent and plain process all run `current/dist/supervisor/server.js`, so none
 * of them is pinned to a generation directory that a later `pan reload`
 * rebuilds in place. `pan reload` repoints the link whenever a generation
 * becomes the active deployment, and never on a rollback or discard path.
 *
 * Node resolves the main module through the symlink at start, so a running
 * supervisor keeps one consistent generation in memory; only its next start
 * follows the link.
 */

import { existsSync, promises as fs } from 'fs';
import { join, resolve, sep } from 'path';

import { getOverdeckHome, packageRoot } from '../paths.js';
import { readActiveDashboardBundle } from './active-dashboard-bundle.js';
import { dashboardDeploymentRoots } from './build-from-origin.js';

export function currentDeploymentLink(): string {
  return join(getOverdeckHome(), 'deployments', 'dashboard', 'current');
}

/** The reload generation root that contains `path`, or null when `path` is not inside one. */
export function generationRootOf(path: string): string | null {
  const target = resolve(path);
  for (const root of dashboardDeploymentRoots()) {
    const resolvedRoot = resolve(root);
    if (target === resolvedRoot || target.startsWith(`${resolvedRoot}${sep}`)) return resolvedRoot;
  }
  return null;
}

/**
 * The supervisor bundle through the `current` link, when this code runs from a
 * reload generation and the link resolves to a built supervisor. Null for a
 * source checkout or an npm install, which keep their own `dist/`.
 */
export function stableSupervisorBundle(fromRoot: string = packageRoot): string | null {
  return stableDeploymentPath(['dist', 'supervisor', 'server.js'], fromRoot);
}

/**
 * `relativePath` inside the active deployment, through the `current` link,
 * when `fromPath` is inside a reload generation and the file exists there.
 * The supervisor uses it to spawn `pan`: a path inside its own generation can
 * be mid-rebuild when that generation is no longer the active one.
 */
export function stableDeploymentPath(relativePath: readonly string[], fromPath: string): string | null {
  if (!generationRootOf(fromPath)) return null;
  const path = join(currentDeploymentLink(), ...relativePath);
  return existsSync(path) ? path : null;
}

/**
 * The promoted generation's supervisor bundle through the `current` link, for
 * `pan reload`'s supervisor restart, whatever checkout the reload runs from.
 * Null when the link does not resolve to a built supervisor.
 */
export function currentSupervisorBundle(): string | null {
  const bundle = join(currentDeploymentLink(), 'dist', 'supervisor', 'server.js');
  return existsSync(bundle) ? bundle : null;
}

/** Point the `current` link at `deployRoot` atomically: a new link under a temp name, renamed over the old one. */
export async function pointCurrentDeployment(deployRoot: string): Promise<void> {
  const link = currentDeploymentLink();
  const temporary = `${link}.${process.pid}.tmp`;
  await fs.rm(temporary, { force: true });
  await fs.symlink(resolve(deployRoot), temporary, 'dir');
  try {
    await fs.rename(temporary, link);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Create the link when it is missing or dangling, pointing at the recorded
 * active generation (else the generation this code runs from). `pan up` calls
 * this before it writes the supervisor unit, so a fresh unit is never pinned
 * to a generation path. Leaves a resolving link alone: only `pan reload` moves it.
 */
export async function ensureCurrentDeployment(): Promise<'exists' | 'created' | 'not-deployed'> {
  const link = currentDeploymentLink();
  if (existsSync(link)) return 'exists';
  const recorded = readActiveDashboardBundle()?.deployRoot;
  const target = (recorded ? generationRootOf(recorded) : null) ?? generationRootOf(packageRoot);
  if (!target) return 'not-deployed';
  try {
    // Create-only: `pan up` takes no reload lock, so a reload may promote a
    // generation between the check above and here. symlink() never replaces
    // an existing entry, so that promotion wins.
    await fs.symlink(target, link, 'dir');
    return 'created';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (existsSync(link)) return 'exists';
  // A dangling link (its generation is gone): reload never leaves one. Remove
  // it while it is still dangling, then create-only again, so a promotion
  // that lands meanwhile still wins.
  try {
    if (!existsSync(link)) await fs.unlink(link);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    await fs.symlink(target, link, 'dir');
    return 'created';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'exists';
    throw error;
  }
}
