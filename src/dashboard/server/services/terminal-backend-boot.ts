/**
 * The terminal backend at dashboard start: name it once, and say loudly when the default cannot
 * serve (PAN-3956; a tmux fallback used to happen here in silence).
 *
 * PAN-6557: when Herdr is the backend and its binary is missing, the dashboard installs it, once
 * per process, when `herdrAutoInstallAllowed`.
 *
 * PAN-7052: an installed Herdr whose session server is gone is started again, under the same rule.
 * A host reboot leaves the socket file behind with nothing listening on it, and macOS has no unit
 * that brings the server back. Only a server `probeHerdrServer` proves dead is started; one that is
 * slow or still starting is left alone. A failed start logs the reason and the next step, and the
 * Get set up card offers Set up.
 */
import { loadConfigSync } from '../../../lib/config-yaml.js';
import { resetFirstRunCheckMemo } from '../../../lib/first-run-checks.js';
import { ensureHerdr, isHerdrSetupSkipped, type EnsureHerdrReport } from '../../../lib/herdr-setup/ensure.js';
import { probeHerdrServer, type HerdrServerProbe } from '../../../lib/herdr-setup/server-probe.js';
import { runUnlessHeld } from '../../../lib/network/start-hold.js';
import { herdrAutoInstallAllowed, type SetupInstaller } from '../../../lib/setup-installer.js';
import { HERDR_DOWN_NEXT_STEP } from '../../../lib/terminal-backends/herdr-api.js';
import {
  describeTerminalBackendBoot,
  probeHerdrAvailability,
  selectTerminalBackend,
  type HerdrAvailability,
  type TerminalBackendSelection,
} from '../../../lib/terminal-backends/select.js';
import { sharedSetupInstaller } from './setup-installs.js';

export interface TerminalBackendBootDeps {
  readonly select: () => Promise<TerminalBackendSelection>;
  readonly probe: () => Promise<HerdrAvailability>;
  readonly installer: () => Pick<SetupInstaller, 'start'>;
  readonly probeServer: (target: { session: string; socket: string }) => Promise<HerdrServerProbe>;
  /** `ensureHerdr({ mode: 'up' })`: makes the config safe, then starts a dead server. */
  readonly startServer: () => Promise<EnsureHerdrReport>;
  readonly uid: number | undefined;
  readonly env: NodeJS.ProcessEnv;
}

const defaultDeps = (): TerminalBackendBootDeps => ({
  select: async () => selectTerminalBackend(loadConfigSync().config),
  probe: () => probeHerdrAvailability(),
  installer: sharedSetupInstaller,
  probeServer: (target) => probeHerdrServer(target),
  startServer: () => ensureHerdr({ mode: 'up' }),
  uid: process.getuid?.(),
  env: process.env,
});

/** Start the session server when it is proven dead. */
async function recoverHerdrServer(
  target: { session: string; socket: string },
  deps: Pick<TerminalBackendBootDeps, 'probeServer' | 'startServer'>,
): Promise<void> {
  const server = await deps.probeServer(target);
  if (server.state === 'listening') return;
  if (server.state !== 'dead') {
    console.warn(`[terminal] Herdr session server '${target.session}' is not answering yet; not starting a second one: ${server.detail}`);
    return;
  }
  console.log(`[terminal] Herdr session server '${target.session}' is not running (${server.detail}); starting it.`);
  let failure: string;
  try {
    const report = await deps.startServer();
    if (isHerdrSetupSkipped(report)) return;
    if (report.server.running) {
      console.log(`[terminal] Herdr session server '${target.session}' is running again.`);
      return;
    }
    failure = [report.server.reason, report.server.hint].filter(Boolean).join(' ') || 'unknown reason';
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  } finally {
    resetFirstRunCheckMemo();
  }
  console.error(`[terminal] Herdr session server '${target.session}' could not be started: ${failure} `
    + `Conversations and agents cannot start or be reached until it runs. ${HERDR_DOWN_NEXT_STEP}`);
}

/** Logs the terminal backend, then installs a missing Herdr or starts a dead one when it applies. Never throws. */
export async function startTerminalBackendBoot(deps: TerminalBackendBootDeps = defaultDeps()): Promise<void> {
  try {
    const selection = await deps.select();
    const probe = selection.backend === 'herdr' ? await deps.probe() : null;
    const { level, line } = describeTerminalBackendBoot(selection, probe);
    console[level](line);
    if (!probe || !herdrAutoInstallAllowed({ session: probe.session, uid: deps.uid, env: deps.env })) return;
    if (probe.binary === null) {
      // PAN-7396: a start in low-data mode downloads nothing by itself.
      runUnlessHeld({ kind: 'download', id: 'herdr', label: 'Download and install Herdr', issueId: null }, () => {
        console.log('[setup] Herdr is not installed; installing it now.');
        deps.installer().start('herdr', 'boot');
      });
      return;
    }
    await recoverHerdrServer(probe, deps);
  } catch (err) {
    console.warn('[terminal] backend boot check failed:', err instanceof Error ? err.message : String(err));
  }
}
