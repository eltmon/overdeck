/**
 * The terminal backend at dashboard start: name it once, and say loudly when the default cannot
 * serve (PAN-3956; a tmux fallback used to happen here in silence).
 *
 * PAN-8103: the same start gets the missing tools (`tools`: Node.js, Git, tmux) and, when Herdr
 * is the backend, a missing Herdr (PAN-6557), once per process and only when `automaticInstallAllowed`.
 * A metered link holds the download until the operator says so (PAN-7396). No network does not: a try
 * costs nothing then, the page says what is missing, and the job tries again by itself. The desktop
 * app then registers the Claude Code hooks, which need Node.js (PAN-2595).
 *
 * PAN-7052: an installed Herdr whose session server is gone is started again, under the same rule.
 * A host reboot leaves the socket file behind with nothing listening on it, and macOS has no unit
 * that brings the server back. Only a server `probeHerdrServer` proves dead is started; one that is
 * slow or still starting is left alone. A failed start logs the reason and the next step, and the
 * Get set up card offers Set up. On Windows the start of a dead server waits for the tools first, because
 * it needs Git Bash (PAN-8131).
 */
import { NO_NETWORK_REASON } from '@overdeck/contracts';

import { provisionClaudeHooksForDesktopBoot } from '../../../lib/claude-hooks-provision.js';
import { loadConfigSync } from '../../../lib/config-yaml.js';
import { resetFirstRunCheckMemo } from '../../../lib/first-run-checks.js';
import { ensureHerdr, isHerdrSetupSkipped, type EnsureHerdrReport } from '../../../lib/herdr-setup/ensure.js';
import { probeHerdrServer, type HerdrServerProbe } from '../../../lib/herdr-setup/server-probe.js';
import { heldStart, runUnlessHeld } from '../../../lib/network/start-hold.js';
import { automaticInstallAllowed, type SetupInstaller } from '../../../lib/setup-installer.js';
import {
  describeTerminalBackendBoot,
  herdrSessionName,
  probeHerdrAvailability,
  selectTerminalBackend,
  type HerdrAvailability,
  type TerminalBackendSelection,
} from '../../../lib/terminal-backends/select.js';
import { sharedSetupInstaller } from './setup-installs.js';

export interface TerminalBackendBootDeps {
  readonly select: () => Promise<TerminalBackendSelection>;
  readonly probe: () => Promise<HerdrAvailability>;
  readonly installer: () => Pick<SetupInstaller, 'start' | 'settled' | 'startDecided'>;
  readonly probeServer: (target: { session: string; socket: string }) => Promise<HerdrServerProbe>;
  /** `ensureHerdr({ mode: 'up' })`: makes the config safe, then starts a dead server. */
  readonly startServer: () => Promise<EnsureHerdrReport>;
  readonly provisionHooks: () => Promise<void>;
  /** The session name says which home this is. */
  readonly session: () => string;
  readonly uid: number | undefined;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
}

const defaultDeps = (): TerminalBackendBootDeps => ({
  select: async () => selectTerminalBackend(loadConfigSync().config),
  probe: () => probeHerdrAvailability(),
  installer: sharedSetupInstaller,
  probeServer: (target) => probeHerdrServer(target),
  startServer: () => ensureHerdr({ mode: 'up' }),
  provisionHooks: provisionClaudeHooksForDesktopBoot,
  session: () => herdrSessionName(),
  uid: process.getuid?.(),
  platform: process.platform,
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
    + `Conversations and agents cannot start or be reached until it runs. Run \`pan sync\` to start it; \`pan doctor\` shows its state.`);
}

/** Run `install` now, or once the operator releases a start on a metered link. Answers whether it ran. */
function installUnlessMetered(id: string, label: string, install: () => void): boolean {
  const held = heldStart();
  if (held === null || held.reason === NO_NETWORK_REASON) {
    install();
    return true;
  }
  runUnlessHeld({ kind: 'download', id, label, issueId: null }, install);
  return false;
}

/** The desktop app never runs `pan install`, so its start registers the hooks, after Node.js had its chance. */
function startToolInstall(allowed: boolean, deps: TerminalBackendBootDeps): void {
  const provisionHooks = async (): Promise<void> => {
    if (deps.env.OVERDECK_MODE === 'desktop') await deps.provisionHooks();
  };
  const ran = allowed && installUnlessMetered('tools', 'Download the tools Overdeck needs', () => {
    deps.installer().start('tools', 'boot');
    void deps.installer().settled('tools').then(provisionHooks);
  });
  if (!ran) void provisionHooks();
}

/**
 * Logs the terminal backend, starts the installs of the first start, and starts a dead Herdr server when it
 * applies. Never throws.
 */
export async function startTerminalBackendBoot(deps: TerminalBackendBootDeps = defaultDeps()): Promise<void> {
  try {
    const allowed = automaticInstallAllowed({ session: deps.session(), uid: deps.uid, env: deps.env });
    startToolInstall(allowed, deps);
    const selection = await deps.select();
    const probe = selection.backend === 'herdr' ? await deps.probe() : null;
    const { level, line } = describeTerminalBackendBoot(selection, probe);
    console[level](line);
    if (!probe || !allowed) return;
    if (probe.binary === null) {
      installUnlessMetered('herdr', 'Download and install Herdr', () => {
        console.log('[setup] Herdr is not installed; installing it now.');
        deps.installer().start('herdr', 'boot');
      });
      return;
    }
    deps.installer().startDecided();
    if (deps.platform === 'win32') await deps.installer().settled('tools');
    await recoverHerdrServer(probe, deps);
  } catch (err) {
    console.warn('[terminal] backend boot check failed:', err instanceof Error ? err.message : String(err));
  } finally {
    deps.installer().startDecided();
  }
}
