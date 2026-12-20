/**
 * `pan doctor` check for a harness CLI whose first install is older than
 * another one (PAN-6891). Only harnesses with a launch preflight are checked:
 * they are the ones whose models need a minimum CLI version.
 */
import { KNOWN_HARNESSES } from '@overdeck/contracts';

import { type HarnessInstall, pickUpdateTarget, updateCommandOf } from '../../lib/fleet/harness-installs.js';
import { type HarnessUpdatePlan, readCliVersion } from '../../lib/fleet/harness-update-plan.js';
import { listHarnessInstalls } from '../../lib/harness-binary.js';
import { compareSemver } from '../../lib/herdr-setup/binary.js';
import { getHarnessBehavior } from '../../lib/runtimes/behavior.js';
import type { RuntimeName } from '../../lib/runtimes/types.js';

interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}

export interface HarnessInstallsDoctorDeps {
  listInstalls?: (harness: RuntimeName) => Promise<string[]>;
  readVersion?: (path: string) => Promise<string | null>;
  planFor?: (path: string) => Promise<HarnessUpdatePlan>;
}

export async function checkHarnessInstalls(deps: HarnessInstallsDoctorDeps = {}): Promise<CheckResult[]> {
  const listInstalls = deps.listInstalls ?? ((harness: RuntimeName) => listHarnessInstalls(harness));
  const readVersion = deps.readVersion ?? ((path: string) => readCliVersion(path, { refresh: false }));

  const results: CheckResult[] = [];
  for (const name of KNOWN_HARNESSES) {
    const harness = name as RuntimeName;
    const { binaryLabel, launchPreflight } = getHarnessBehavior(harness).capabilities;
    if (launchPreflight === null) continue;
    const paths = await listInstalls(harness);
    if (paths.length < 2) continue;
    const installs: HarnessInstall[] = await Promise.all(paths.map(async (path) => ({ path, version: await readVersion(path) })));
    const first = installs[0]!;
    if (first.version === null) continue;

    let newest = first;
    for (const install of installs) {
      if (install.version !== null && compareSemver(install.version, newest.version!) > 0) newest = install;
    }
    if (newest === first) continue;

    const { plan } = await pickUpdateTarget(harness, [first], deps.planFor);
    results.push({
      name: `${binaryLabel} installs`,
      status: 'warn',
      message:
        `${first.path} is ${first.version} and comes first on PATH; ${newest.path} is ${newest.version}. ` +
        'Overdeck launches the first one unless a model needs a newer version.',
      fix: `Update: ${updateCommandOf(plan)}`,
    });
  }
  return results;
}
