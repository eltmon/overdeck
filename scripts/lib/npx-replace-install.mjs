/**
 * How scripts/npx-replace-smoke.mjs installs a tarball (PAN-7650): up to three tries, with a pause
 * of 10 s and then 30 s. A module of its own, because the smoke runs when it is imported.
 */
import { installWithRetry, npmInstallCommand } from '../ci/install-deps.mjs';

/** True when the tarball is installed. `run` answers `{ code, output }` for a command, `log` gets a line for each failed try. */
export async function installSubject(prefix, tarball, { run, log }) {
  return await installWithRetry(npmInstallCommand(prefix, tarball), { run, log }) === 0;
}
