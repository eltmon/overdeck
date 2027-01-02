/**
 * Where the managed tools live and how a process finds them (PAN-8103).
 *
 * `<OVERDECK_HOME>/tools/<tool>/<version>/` holds what was unpacked, and `<OVERDECK_HOME>/tools/bin`
 * the links. Only that one folder goes on PATH, in front: it holds a tool only when the computer has
 * none that is good enough there, and each start points it at the user's own tool when there is one by
 * now (`repairToolLinks`). It is not `cli-bin`, which is on the user's own shell PATH, and an isolated
 * agent cannot write it.
 *
 * On Windows (PAN-8131) a link to a file needs administrator rights, so `tools/bin/<tool>` is a
 * junction to a folder, and one folder for each tool goes on PATH.
 */
import { join } from 'node:path';

import { getOverdeckHome } from '../paths.js';
import { shellQuote } from '../shell-quote.js';
import { bashPathEntry } from '../windows/git-bash.js';

export function managedToolsDir(home: string = getOverdeckHome()): string {
  return join(home, 'tools');
}

/** `<OVERDECK_HOME>/tools/bin`, read at call time so OVERDECK_HOME overrides apply. */
export function managedToolsBinDir(home?: string): string {
  return join(managedToolsDir(home), 'bin');
}

/** The managed folders that go on PATH. One that does not exist yet does no harm there. */
export function managedToolsPathDirs(platform: NodeJS.Platform = process.platform, home?: string): string[] {
  const binDir = managedToolsBinDir(home);
  if (platform !== 'win32') return [binDir];
  // `tools/bin/git` is the root of Git for Windows, because its Git Bash must lie in `<root>/bin`.
  return [join(binDir, 'git', 'cmd'), ...['node', 'herdr', 'gh', 'ollama'].map((tool) => join(binDir, tool))];
}

export const pathDelimiter = (platform: NodeJS.Platform): string => (platform === 'win32' ? ';' : ':');

/** `pathValue` without the managed folders: what the computer itself offers. */
export function pathWithoutManagedTools(
  pathValue: string | undefined,
  platform: NodeJS.Platform = process.platform,
  home?: string,
): string {
  const managed = managedToolsPathDirs(platform, home);
  const delimiter = pathDelimiter(platform);
  return (pathValue ?? '').split(delimiter).filter((entry) => !managed.includes(entry)).join(delimiter);
}

/**
 * Put the managed folders first on `env.PATH`, but behind an agent's `git-guard` folders: their `git` and
 * `gh` shims must stay in front of the real ones. A second call changes nothing.
 */
export function prependManagedToolsPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): void {
  if (!env.PATH) return;
  const delimiter = pathDelimiter(platform);
  const entries = pathWithoutManagedTools(env.PATH, platform).split(delimiter);
  entries.splice(entries.findLastIndex((entry) => /[\\/]git-guard$/.test(entry)) + 1, 0, ...managedToolsPathDirs(platform));
  env.PATH = entries.join(delimiter);
}

/** The launcher line. It names the folders even before they exist, so a tool that arrives later is found. */
export function managedToolsLauncherLines(platform: NodeJS.Platform = process.platform): string[] {
  const dirs = managedToolsPathDirs(platform).map((dir) => shellQuote(bashPathEntry(dir, platform)));
  return [`export PATH=${dirs.join(':')}:"$PATH"`];
}
