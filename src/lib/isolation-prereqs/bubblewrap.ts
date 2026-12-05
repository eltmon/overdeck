/**
 * PAN-6073: bubblewrap (`bwrap`), the other binary Claude Code's Linux sandbox needs under agent
 * isolation (PAN-5754).
 *
 * Unlike socat it cannot live in user space: on Ubuntu its right to create user namespaces comes
 * from the AppArmor profile the distribution package installs as root. So when `bwrap` is missing:
 *
 * - `pan install` in a terminal, when agent isolation will be used, runs the distribution's
 *   package manager through sudo itself; sudo asks for the password once. It is the last step of
 *   `pan install`, and `pan` ignores Ctrl-C while sudo runs, so a declined, failed or interrupted
 *   sudo leaves the rest of the install done and reports the command.
 * - Every other run never prompts: `pan sync`, `pan install` without a terminal, any run in an
 *   Overdeck agent or conversation pane (a terminal nobody types a password into), and any run
 *   while agent isolation will not be used. Each reports the remaining step with the exact command.
 *
 * macOS and other platforms need neither binary: Claude Code sandboxes with Seatbelt there.
 */
import { spawn } from 'node:child_process';

import { findExecutableOnPath } from '../pan-cli-shim.js';
import { detectLinuxPackageManager, getLinuxInstallCommand, type LinuxPackageManager } from '../prereqs/registry.js';

export const BUBBLEWRAP_PACKAGE = 'bubblewrap';

/** The step to show when no supported package manager is found. */
export const BUBBLEWRAP_GENERIC_STEP = `install the ${BUBBLEWRAP_PACKAGE} package with your distribution's package manager`;

export interface BubblewrapDeps {
  platform?: NodeJS.Platform;
  /** Resolves `bwrap` on PATH, or null. */
  which?: (binary: string) => string | null;
  detectPackageManager?: () => Promise<LinuxPackageManager | null>;
  /** True when sudo can ask a person for a password; defaults to `canPromptForSudo()`. */
  isInteractive?: () => boolean;
  /** Runs `sh -c <command>` attached to the terminal; resolves its exit code. */
  runInTerminal?: (command: string) => Promise<number>;
  /** Called once, right before sudo may prompt (to stop a spinner and explain the prompt). */
  beforePrompt?: (command: string) => void;
}

export type BubblewrapOutcome =
  | { status: 'not-needed' }
  /** Missing, but agent isolation will not be used: reported, never prompted for. */
  | { status: 'deferred'; command: string }
  | { status: 'present'; path: string }
  | { status: 'installed'; command: string }
  /** Not installed: `command` is the one remaining step. `reason` says why it did not run. */
  | { status: 'action-needed'; command: string; reason: string };

/** Exit code `runInTerminal` reports when the command was interrupted (Ctrl-C). */
export const INTERRUPTED_EXIT_CODE = 130;

/**
 * Runs the command attached to the terminal. Ctrl-C reaches the whole foreground process group,
 * so `pan` ignores SIGINT until the child exits: the child stops, and `pan` goes on to report.
 */
function defaultRunInTerminal(command: string): Promise<number> {
  const ignoreInterrupt = (): void => {};
  process.on('SIGINT', ignoreInterrupt);
  return new Promise<number>((resolve) => {
    const child = spawn('sh', ['-c', command], { stdio: 'inherit' });
    child.on('error', () => resolve(127));
    child.on('exit', (code, signal) => resolve(code ?? (signal ? INTERRUPTED_EXIT_CODE : 1)));
  }).finally(() => {
    process.off('SIGINT', ignoreInterrupt);
  });
}

/**
 * True when a person can answer a sudo prompt: stdin and stdout are terminals, and this is not an
 * Overdeck agent or conversation pane (a terminal, but nobody would type the password).
 */
export function canPromptForSudo(
  env: Readonly<Record<string, string | undefined>> = process.env,
  tty: { stdin: boolean; stdout: boolean } = { stdin: Boolean(process.stdin.isTTY), stdout: Boolean(process.stdout.isTTY) },
): boolean {
  if (env.OVERDECK_AGENT_ID || env.OVERDECK_CONVERSATION) return false;
  return tty.stdin && tty.stdout;
}

/** The exact command that installs bubblewrap here, or the generic step. */
export async function bubblewrapInstallCommand(deps: Pick<BubblewrapDeps, 'detectPackageManager'> = {}): Promise<string> {
  const packageManager = await (deps.detectPackageManager ?? detectLinuxPackageManager)();
  return packageManager ? getLinuxInstallCommand(BUBBLEWRAP_PACKAGE, packageManager) : BUBBLEWRAP_GENERIC_STEP;
}

/**
 * Make sure `bwrap` is on PATH. `mode: 'install'` may run the package manager through sudo, but
 * only when agent isolation will be used and a person is at the terminal; otherwise it only
 * reports. `mode: 'sync'` only reports. Never throws.
 */
export async function ensureBubblewrap(
  options: { mode: 'install' | 'sync'; isolationInUse: boolean },
  deps: BubblewrapDeps = {},
): Promise<BubblewrapOutcome> {
  if ((deps.platform ?? process.platform) !== 'linux') return { status: 'not-needed' };
  const which = deps.which ?? ((binary: string) => findExecutableOnPath(binary, process.env.PATH));
  const found = which('bwrap');
  if (found) return { status: 'present', path: found };

  const command = await bubblewrapInstallCommand(deps).catch(() => BUBBLEWRAP_GENERIC_STEP);
  if (!options.isolationInUse) return { status: 'deferred', command };
  if (command === BUBBLEWRAP_GENERIC_STEP) {
    return { status: 'action-needed', command, reason: 'no supported package manager (apt-get, dnf, pacman, zypper, apk) was found' };
  }
  if (options.mode !== 'install') {
    return { status: 'action-needed', command, reason: 'installing it needs sudo, and pan sync never asks for a password' };
  }
  if (!(deps.isInteractive ?? canPromptForSudo)()) {
    return { status: 'action-needed', command, reason: 'installing it needs sudo, and nobody can type a password here (no terminal, or an Overdeck agent pane)' };
  }

  deps.beforePrompt?.(command);
  const exitCode = await (deps.runInTerminal ?? defaultRunInTerminal)(command);
  if (exitCode === 0 && which('bwrap')) return { status: 'installed', command };
  return {
    status: 'action-needed',
    command,
    reason: exitCode === 0
      ? 'the package manager finished, but bwrap is still not on PATH'
      : exitCode === INTERRUPTED_EXIT_CODE ? 'the install command was interrupted' : `the install command exited ${exitCode}`,
  };
}

/** One spinner line for `pan install` and `pan sync`; null when there is nothing to say. */
export function formatBubblewrapOutcome(outcome: BubblewrapOutcome): { level: 'succeed' | 'info' | 'warn'; text: string } | null {
  switch (outcome.status) {
    case 'not-needed':
      return null;
    case 'present':
      return { level: 'info', text: `bubblewrap already installed (${outcome.path})` };
    case 'deferred':
      return { level: 'info', text: `bubblewrap is not installed; agent isolation will need it once it is on. To install it: ${outcome.command}` };
    case 'installed':
      return { level: 'succeed', text: 'Installed bubblewrap for agent isolation' };
    case 'action-needed':
      return {
        level: 'warn',
        text: `Agent isolation needs bubblewrap, which is not installed: ${outcome.reason}. One step left — run: ${outcome.command}`,
      };
  }
}
