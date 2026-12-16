/**
 * The terminal backend at dashboard start: name it once, and say loudly when the default cannot
 * serve (PAN-3956; a tmux fallback used to happen here in silence).
 *
 * PAN-6557: when Herdr is the backend and its binary is missing, the dashboard installs it, once
 * per process, when `herdrAutoInstallAllowed`. An installed Herdr whose server is stopped is left
 * to `pan up` and to the Get set up card.
 */
import { loadConfigSync } from '../../../lib/config-yaml.js';
import { herdrAutoInstallAllowed, type SetupInstaller } from '../../../lib/setup-installer.js';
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
  readonly uid: number | undefined;
  readonly env: NodeJS.ProcessEnv;
}

const defaultDeps = (): TerminalBackendBootDeps => ({
  select: async () => selectTerminalBackend(loadConfigSync().config),
  probe: () => probeHerdrAvailability(),
  installer: sharedSetupInstaller,
  uid: process.getuid?.(),
  env: process.env,
});

/** Logs the terminal backend and starts the Herdr install when it applies. Never throws. */
export async function startTerminalBackendBoot(deps: TerminalBackendBootDeps = defaultDeps()): Promise<void> {
  try {
    const selection = await deps.select();
    const probe = selection.backend === 'herdr' ? await deps.probe() : null;
    const { level, line } = describeTerminalBackendBoot(selection, probe);
    console[level](line);
    if (probe?.binary === null && herdrAutoInstallAllowed({ session: probe.session, uid: deps.uid, env: deps.env })) {
      console.log('[setup] Herdr is not installed; installing it now.');
      deps.installer().start('herdr', 'boot');
    }
  } catch (err) {
    console.warn('[terminal] backend selection could not be logged:', err instanceof Error ? err.message : String(err));
  }
}
