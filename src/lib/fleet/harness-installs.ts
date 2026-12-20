/**
 * Which install of a harness CLI a launch uses when its model needs a minimum
 * version, and which install to update when none is new enough (PAN-6891 D3-D7).
 *
 * The launch gate that `harness-binary.ts` loads uses this module, so it must
 * never import `harness-binary.ts` or `harness-versions.ts`. Callers pass in
 * the install list.
 */
import { realpath } from 'node:fs/promises';
import { basename } from 'node:path';

import { compareSemver } from '../herdr-setup/binary.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import type { RuntimeName } from '../runtimes/types.js';
import { harnessUpdatePlan, type HarnessUpdatePlan } from './harness-update-plan.js';

export interface HarnessInstall {
  path: string;
  /** null when the version could not be read. */
  version: string | null;
}

/**
 * D3, D4: the install to launch, or null when none meets `minimum`. `checked`
 * is every install read, first one first. The first install wins when it meets
 * `minimum` or its version is unreadable, and then no other install is listed.
 */
export async function findInstallMeeting(
  firstPath: string,
  minimum: string,
  listInstalls: () => Promise<string[]>,
  readVersion: (path: string) => Promise<string | null>,
): Promise<{ install: HarnessInstall | null; checked: HarnessInstall[] }> {
  const meets = (version: string): boolean => compareSemver(version, minimum) >= 0;
  const first: HarnessInstall = { path: firstPath, version: await readVersion(firstPath) };
  const checked = [first];
  if (first.version === null || meets(first.version)) return { install: first, checked };

  for (const path of await listInstalls()) {
    if (path === firstPath) continue;
    const install: HarnessInstall = { path, version: await readVersion(path) };
    checked.push(install);
    if (install.version !== null && meets(install.version)) return { install, checked };
  }
  return { install: null, checked };
}

async function defaultPlanFor(harness: RuntimeName, path: string): Promise<HarnessUpdatePlan> {
  const realPath = await realpath(path).catch(() => path);
  return harnessUpdatePlan(getHarnessBehavior(harness).capabilities, basename(path), path, realPath);
}

/** D5: the first install Overdeck can update, or the first install when it can update none. */
export async function pickUpdateTarget(
  harness: RuntimeName,
  checked: readonly HarnessInstall[],
  planFor: (path: string) => Promise<HarnessUpdatePlan> = (path) => defaultPlanFor(harness, path),
): Promise<{ target: HarnessInstall; plan: HarnessUpdatePlan }> {
  const first = { target: checked[0]!, plan: await planFor(checked[0]!.path) };
  if (first.plan.argv) return first;
  for (const target of checked.slice(1)) {
    if (target.version === null) continue;
    const plan = await planFor(target.path);
    if (plan.argv) return { target, plan };
  }
  return first;
}

/** D7: the command an error names. The full path matters: a bare `codex update` can update another install. */
export function updateCommandOf(plan: HarnessUpdatePlan): string {
  return plan.argv ? plan.argv.join(' ') : plan.display;
}
