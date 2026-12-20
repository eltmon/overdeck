/**
 * Installed harness CLIs, their versions and their update plans (PAN-4654
 * FR-3, FR-6, D-6, D-7, D-15, D-16).
 *
 * One entry per binary: `kimi` serves both `acp` and `kimi-code`, so it is
 * listed once. Reading one binary's version and plan lives in the leaf
 * `harness-update-plan.ts`, re-exported here (PAN-6891).
 */
import { compareFleetBinaries, type HarnessVersionView, KNOWN_HARNESSES } from '@overdeck/contracts';

import { harnessBinaryName, resolveHarnessBinary } from '../harness-binary.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import type { RuntimeName } from '../runtimes/types.js';
import {
  defaultHarnessUpdatePlanDeps,
  harnessUpdatePlan,
  type HarnessUpdatePlan,
  type HarnessUpdatePlanDeps,
  readCliVersion,
} from './harness-update-plan.js';

export {
  _resetHarnessVersionCacheForTests,
  type HarnessUpdatePlan,
  harnessUpdatePlan,
  parseCliVersion,
  readCliVersion,
  VERSION_CACHE_MS,
  VERSION_TIMEOUT_MS,
} from './harness-update-plan.js';

/** An installed CLI with the parts the update job needs; the wire view drops `binaryPath` and `plan`. */
export interface InstalledHarnessCli extends HarnessVersionView {
  binaryPath: string;
  plan: HarnessUpdatePlan;
}

export interface HarnessVersionsDeps extends HarnessUpdatePlanDeps {
  resolveBinary: (harness: RuntimeName) => Promise<string | null>;
}

export const defaultHarnessVersionsDeps: HarnessVersionsDeps = {
  ...defaultHarnessUpdatePlanDeps,
  resolveBinary: (harness) => resolveHarnessBinary(harness),
};

/** Every installed harness CLI, one entry per binary, ordered per D-16. */
export async function detectHarnessClis(
  opts: { refresh: boolean },
  deps: HarnessVersionsDeps = defaultHarnessVersionsDeps,
): Promise<InstalledHarnessCli[]> {
  const groups = new Map<string, { harnesses: RuntimeName[]; binaryPath: string }>();
  for (const name of KNOWN_HARNESSES) {
    const harness = name as RuntimeName;
    const binary = harnessBinaryName(harness);
    const group = groups.get(binary);
    if (group) {
      group.harnesses.push(harness);
      continue;
    }
    const binaryPath = await deps.resolveBinary(harness);
    if (binaryPath) groups.set(binary, { harnesses: [harness], binaryPath });
  }

  const clis = await Promise.all([...groups].map(async ([binary, { harnesses, binaryPath }]) => {
    const capabilities = getHarnessBehavior(harnesses[0]!).capabilities;
    const realPath = await deps.realpath(binaryPath).catch(() => binaryPath);
    const [version, plan] = await Promise.all([
      readCliVersion(binaryPath, opts, deps),
      harnessUpdatePlan(capabilities, binary, binaryPath, realPath, deps),
    ]);
    return {
      binary,
      label: capabilities.binaryLabel,
      harnesses: [...harnesses],
      version,
      updatable: plan.argv !== null,
      command: plan.display,
      reason: plan.reason,
      binaryPath,
      plan,
    } satisfies InstalledHarnessCli;
  }));

  return clis.sort((a, b) => compareFleetBinaries(a.binary, b.binary));
}

/** The wire view of `detectHarnessClis` for `GET /api/versions/self`. */
export async function listInstalledHarnessClis(
  opts: { refresh: boolean },
  deps: HarnessVersionsDeps = defaultHarnessVersionsDeps,
): Promise<HarnessVersionView[]> {
  return (await detectHarnessClis(opts, deps)).map(({ binaryPath: _binaryPath, plan: _plan, ...view }) => view);
}
