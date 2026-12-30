/**
 * Where the managed tools live and how a process finds them (PAN-8103).
 *
 * `<OVERDECK_HOME>/tools/<tool>/<version>/` holds what was unpacked, and `<OVERDECK_HOME>/tools/bin`
 * the links. Only that one folder goes on PATH, in front: it holds a tool only when the computer has
 * none that is good enough there, and each start points it at the user's own tool when there is one by
 * now (`repairToolLinks`). It is not `cli-bin`, which is on the user's own shell PATH, and an isolated
 * agent cannot write it.
 */
import { delimiter, join } from 'node:path';

import { getOverdeckHome } from '../paths.js';
import { shellQuote } from '../shell-quote.js';

export function managedToolsDir(home: string = getOverdeckHome()): string {
  return join(home, 'tools');
}

/** `<OVERDECK_HOME>/tools/bin`, read at call time so OVERDECK_HOME overrides apply. */
export function managedToolsBinDir(home?: string): string {
  return join(managedToolsDir(home), 'bin');
}

/** `pathValue` without the managed folder: what the computer itself offers. */
export function pathWithoutManagedTools(pathValue: string | undefined, binDir: string = managedToolsBinDir()): string {
  return (pathValue ?? '').split(delimiter).filter((entry) => entry !== binDir).join(delimiter);
}

/**
 * Put the managed folder first on `env.PATH`, but behind an agent's `git-guard` folders: their `git` and
 * `gh` shims must stay in front of the real ones. A second call changes nothing.
 */
export function prependManagedToolsPath(env: NodeJS.ProcessEnv): void {
  if (!env.PATH) return;
  const binDir = managedToolsBinDir();
  const entries = pathWithoutManagedTools(env.PATH, binDir).split(delimiter);
  entries.splice(entries.findLastIndex((entry) => entry.endsWith('/git-guard')) + 1, 0, binDir);
  env.PATH = entries.join(delimiter);
}

/** The launcher line. It names the folder even before it exists, so a tool that arrives later is found. */
export function managedToolsLauncherLines(): string[] {
  return [`export PATH=${shellQuote(managedToolsBinDir())}:"$PATH"`];
}
