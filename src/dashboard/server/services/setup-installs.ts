/**
 * The dashboard's one setup installer (PAN-6557): the jobs of `src/lib/setup-installer.ts` with
 * this host's dependencies. The install routes and the boot hook share it, so a click during the
 * boot install joins the running job.
 */
import { resetFirstRunCheckMemo } from '../../../lib/first-run-checks.js';
import { refreshHostTools } from '../../../lib/host-tools.js';
import { findExecutableOnPath } from '../../../lib/pan-cli-shim.js';
import { createSetupInstaller, defaultSetupInstallRunners, type SetupInstaller } from '../../../lib/setup-installer.js';
import { invalidatePrerequisiteCatalog } from '../routes/misc/prerequisites-report.js';

/** Three caches keep "not installed" for up to five minutes; an install that ended makes them stale. */
function clearCheckCaches(): void {
  refreshHostTools();
  resetFirstRunCheckMemo();
  invalidatePrerequisiteCatalog();
}

let shared: SetupInstaller | null = null;

/** The process's installer, created on first use. */
export function sharedSetupInstaller(): SetupInstaller {
  shared ??= createSetupInstaller({
    platform: process.platform,
    uid: process.getuid?.(),
    brewPath: () => findExecutableOnPath('brew', process.env.PATH),
    run: defaultSetupInstallRunners(),
    onSettled: clearCheckCaches,
    now: Date.now,
    warn: (message, error) => console.warn(message, error ?? ''),
  });
  return shared;
}
