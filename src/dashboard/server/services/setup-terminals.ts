/**
 * The terminals behind the Sign in and Set up buttons (PAN-8103). Every command comes from this fixed
 * table: a tool's own login, the package manager's command for bubblewrap, or the file-watcher limit (PAN-8471).
 * The user types the password of the last two there. No request text reaches a command.
 */
import type { SignInProgram } from '@overdeck/contracts';

import { agySignInCommand } from '../../../lib/antigravity-auth.js';
import { invalidateAntigravityServedModels } from '../../../lib/antigravity-served-models.js';
import { resolveExecutable } from '../../../lib/harness-binary.js';
import { bubblewrapInstallCommand, BUBBLEWRAP_GENERIC_STEP } from '../../../lib/isolation-prereqs/bubblewrap.js';
import { shellQuote } from '../../../lib/shell-quote.js';
import { watchLimitTerminalCommand } from '../../../lib/system-health/watch-limit.js';
import { isTrialProcess } from '../../../lib/trial/identity.js';
import { TRIAL_CANNOT_SHOW } from '../../../lib/trial/shared-things.js';
import { bashPathEntry } from '../../../lib/windows/git-bash.js';
import { isHeadlessAuthHost, startAuthTerminal } from '../routes/codex-auth.js';
import { signInCommand } from '../routes/plan-usage-accounts.js';
import { trialSignInRefusal } from './trial-sign-in.js';

export const SETUP_TERMINALS = ['claude', 'codex', 'grok', 'agy', 'pi', 'gh', 'bubblewrap', 'file-watchers'] as const;
export type SetupTerminal = (typeof SETUP_TERMINALS)[number];

export interface SetupTerminalDeps {
  resolve: (binary: string) => Promise<string | null>;
  bubblewrapCommand: () => Promise<string>;
  watchLimitCommand: () => Promise<string>;
  open: typeof startAuthTerminal;
  headless: () => boolean;
  platform: NodeJS.Platform;
  refusal: typeof trialSignInRefusal;
}

/** `inTrial`: a trial does not do this, and `error` is what the person reads (PAN-8467). */
export type SetupTerminalError = { error: string; inTrial?: true };

const defaultDeps: SetupTerminalDeps = {
  resolve: (binary) => resolveExecutable(binary),
  bubblewrapCommand: () => bubblewrapInstallCommand(),
  watchLimitCommand: () => watchLimitTerminalCommand(),
  open: startAuthTerminal,
  headless: isHeadlessAuthHost,
  platform: process.platform,
  refusal: trialSignInRefusal,
};

/**
 * Command line after the binary. `pi` signs in to OpenAI, the one provider whose sign-in Overdeck checks for Pi;
 * Pi writes it to the file `pi-codex-auth.ts` reads.
 */
function loginArguments(id: Exclude<SetupTerminal, 'bubblewrap' | 'file-watchers' | 'agy'>, headless: boolean): string {
  switch (id) {
    case 'claude':
    case 'codex':
      return signInCommand(id, 'native', headless)!.slice(id.length + 1);
    case 'grok':
      return 'login';
    case 'pi':
      return headless ? 'auth login openai-codex --no-browser' : 'auth login openai-codex';
    case 'gh':
      return 'auth login --hostname github.com --git-protocol https --web';
  }
}

/** The command line of one button, for a dashboard terminal. */
async function commandOf(id: SetupTerminal, deps: SetupTerminalDeps): Promise<{ command: string } | SetupTerminalError> {
  if (id === 'bubblewrap') {
    if (isTrialProcess()) return { error: TRIAL_CANNOT_SHOW, inTrial: true };
    const command = await deps.bubblewrapCommand();
    return command === BUBBLEWRAP_GENERIC_STEP ? { error: `Overdeck does not know this system's package manager. Please ${command}.` } : { command };
  }
  if (id === 'file-watchers') {
    if (isTrialProcess()) return { error: TRIAL_CANNOT_SHOW, inTrial: true };
    if (deps.platform !== 'linux') return { error: 'Only Linux has this limit.' };
    return { command: await deps.watchLimitCommand() };
  }
  const path = await deps.resolve(id);
  if (path === null) return { error: `${id} is not installed` };
  const refused = await deps.refusal(id, path, { platform: deps.platform });
  if (refused !== null) return { error: refused, inTrial: true };
  if (id === 'agy') {
    invalidateAntigravityServedModels();
    try {
      return { command: await agySignInCommand(path, { headless: deps.headless(), platform: deps.platform }) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
  // On Windows the command runs in Git Bash.
  return { command: `${shellQuote(bashPathEntry(path, deps.platform))} ${loginArguments(id, deps.headless())}` };
}

/** The sign-in of `id` alone, for a run without a window (PAN-8317). `headless`: nobody can see a page that it opens. */
export function signInCommandOf(
  id: SignInProgram,
  options: { headless: boolean },
  overrides: Partial<SetupTerminalDeps> = {},
): Promise<{ command: string } | SetupTerminalError> {
  return commandOf(id, { ...defaultDeps, ...overrides, headless: () => options.headless });
}

/** The window closes when its command ends, so a failure waits until the user has read it. */
const keepFailureOpen = (command: string): string =>
  `sh -c ${shellQuote(`{ ${command}; } || { printf '\\nThis did not finish. Press Enter to close this window.\\n'; read -r _; }`)}`;

export async function openSetupTerminal(
  id: SetupTerminal,
  overrides: Partial<SetupTerminalDeps> = {},
): Promise<{ sessionName: string; cookie: string } | SetupTerminalError> {
  const deps = { ...defaultDeps, ...overrides };
  const result = await commandOf(id, deps);
  return 'error' in result ? result : deps.open(keepFailureOpen(result.command));
}
