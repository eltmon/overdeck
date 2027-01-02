/**
 * Is this process a trial of the first day (PAN-8467)?
 *
 * A trial is a second process of the installed Overdeck with its own data and its own home folder, all of it
 * below one folder of the Overdeck that started it. It is a peer dashboard (`boot-gates.ts`) that serves its
 * own home. Every door that reaches a shared thing of the computer asks this module.
 *
 * `boot-gates.ts` and `executable-search.ts` import it, so it imports only node built-ins.
 */
import { existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

/** Names the folder of the trial. */
export const TRIAL_VARIABLE = 'OVERDECK_TRIAL';

export interface TrialLayout {
  folder: string;
  /** Its `OVERDECK_HOME`. Never `home/.overdeck`: that has the instance name of the person's own terminal session. */
  overdeckHome: string;
  /** The home folder and the working folder of its programs. */
  home: string;
  configHome: string;
  tmp: string;
  /** On Linux it holds only the `xdg-open` of `environment.ts`. */
  bin: string;
  mark: string;
}

/** The names are short, because Herdr's socket path must stay below 104 bytes. */
export function trialLayout(folder: string): TrialLayout {
  return {
    folder,
    overdeckHome: join(folder, 'od'),
    home: join(folder, 'home'),
    configHome: join(folder, 'cfg'),
    tmp: join(folder, 'tmp'),
    bin: join(folder, 'bin'),
    mark: join(folder, 'trial.json'),
  };
}

/** The folder of the trial that this process belongs to, or null. The variable alone is not enough. */
export function trialFolder(env: NodeJS.ProcessEnv = process.env): string | null {
  const named = env[TRIAL_VARIABLE];
  if (!named) return null;
  const { folder, overdeckHome, home, mark } = trialLayout(resolve(named));
  const userHome = process.platform === 'win32' ? env.USERPROFILE : env.HOME;
  const isOwn = !!env.OVERDECK_HOME && resolve(env.OVERDECK_HOME) === overdeckHome && !!userHome && resolve(userHome) === home;
  return isOwn && existsSync(mark) ? folder : null;
}

export function isTrialProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return trialFolder(env) !== null;
}

/**
 * The commands of `MANAGED_TOOLS` and `SETUP_INSTALL_TARGETS`, and of every program that can hold a conversation. This
 * leaf cannot import them; a test compares them.
 */
export const PROGRAMS_HIDDEN_FROM_TRIAL: readonly string[] = [
  'node', 'git', 'tmux', 'herdr', 'gh', 'glab', 'mkcert', 'ttyd', 'cliproxy', 'agy', 'ollama',
  'socat', 'claude', 'codex', 'pi', 'opencode', 'omp', 'kimi', 'muse', 'prime-agent', 'grok',
];

/**
 * True for a program that a trial must not find: one of the list above, outside the folder of the trial.
 * Otherwise a computer that has everything would show no part being loaded. `PATH` alone does not do it, because the
 * server puts the folder of its own Node there, and npm programs of the person can be in it. Always false outside a trial.
 */
export function isHiddenFromTrial(program: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const folder = trialFolder(env);
  if (folder === null) return false;
  const name = program.split(/[\\/]/).at(-1)!.replace(/\.exe$/i, '');
  return PROGRAMS_HIDDEN_FROM_TRIAL.includes(name) && !resolve(program).startsWith(folder + sep);
}
