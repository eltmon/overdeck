/**
 * The terminals behind the Sign in and Set up buttons (PAN-8103). Every command comes from this fixed
 * table: a tool's own login, or the package manager's command for bubblewrap, where the user types the
 * password. No request text reaches a command.
 */
import { join } from 'node:path';

import { invalidateAntigravityServedModels } from '../../../lib/antigravity-served-models.js';
import { resolveExecutable } from '../../../lib/harness-binary.js';
import { bubblewrapInstallCommand, BUBBLEWRAP_GENERIC_STEP } from '../../../lib/isolation-prereqs/bubblewrap.js';
import { panCliShimDir } from '../../../lib/pan-cli-shim.js';
import { shellQuote } from '../../../lib/shell-quote.js';
import { isHeadlessAuthHost, startAuthTerminal } from '../routes/codex-auth.js';
import { signInCommand } from '../routes/plan-usage-accounts.js';

export const SETUP_TERMINALS = ['claude', 'codex', 'grok', 'agy', 'pi', 'gh', 'bubblewrap'] as const;
export type SetupTerminal = (typeof SETUP_TERMINALS)[number];

export interface SetupTerminalDeps {
  resolve: (binary: string) => Promise<string | null>;
  bubblewrapCommand: () => Promise<string>;
  open: typeof startAuthTerminal;
  headless: () => boolean;
}

const defaultDeps: SetupTerminalDeps = {
  resolve: (binary) => resolveExecutable(binary),
  bubblewrapCommand: () => bubblewrapInstallCommand(),
  open: startAuthTerminal,
  headless: isHeadlessAuthHost,
};

/** Command line after the binary. `pi` signs in through Overdeck's own command, because Pi has no login command. */
function loginArguments(id: Exclude<SetupTerminal, 'bubblewrap'>, headless: boolean): string {
  switch (id) {
    case 'claude':
    case 'codex':
      return signInCommand(id, 'native', headless)!.slice(id.length + 1);
    case 'grok':
      return 'login';
    case 'agy':
      return headless ? 'login --no-browser' : 'login';
    case 'pi':
      return 'pi-auth login';
    case 'gh':
      return 'auth login --hostname github.com --git-protocol https --web';
  }
}

async function commandOf(id: SetupTerminal, deps: SetupTerminalDeps): Promise<{ command: string } | { error: string }> {
  if (id === 'bubblewrap') {
    const command = await deps.bubblewrapCommand();
    return command === BUBBLEWRAP_GENERIC_STEP ? { error: `Overdeck does not know this system's package manager. Please ${command}.` } : { command };
  }
  // The dashboard writes its own `pan` at every start, so this is the version that runs here.
  const path = id === 'pi' ? join(panCliShimDir(), 'pan') : await deps.resolve(id);
  if (path === null) return { error: `${id} is not installed` };
  if (id === 'agy') invalidateAntigravityServedModels();
  return { command: `${shellQuote(path)} ${loginArguments(id, deps.headless())}` };
}

/** The window closes when its command ends, so a failure waits until the user has read it. */
const keepFailureOpen = (command: string): string =>
  `sh -c ${shellQuote(`{ ${command}; } || { printf '\\nThis did not finish. Press Enter to close this window.\\n'; read -r _; }`)}`;

export async function openSetupTerminal(
  id: SetupTerminal,
  overrides: Partial<SetupTerminalDeps> = {},
): Promise<{ sessionName: string; cookie: string } | { error: string }> {
  const deps = { ...defaultDeps, ...overrides };
  const result = await commandOf(id, deps);
  return 'error' in result ? result : deps.open(keepFailureOpen(result.command));
}
