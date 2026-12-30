/**
 * PAN-8130: which Node runs Overdeck's hook programs, and how a settings entry names it.
 * A leaf: the registration table and the launch code both import it.
 */
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join } from 'node:path';

import { shellQuote } from './shell-quote.js';

export const NO_HOOK_NODE = "Node.js was not found; Overdeck's Claude Code hooks need it";

export interface HookNodeOptions {
  /** The Node that the present settings entry names (`registeredNode`). */
  registered?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execPath?: string;
  versions?: { electron?: string; bun?: string };
}

function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The absolute paths of the Nodes on this computer, the best one first. In order: Overdeck's managed Node; the
 * registered one, because two Overdeck processes with different Nodes would else rewrite the entry
 * in turn; the Node of this process; `node` on PATH. Never Electron or Bun: the path of an AppImage
 * is gone when the app ends.
 */
export function hookNodeCandidates(options: HookNodeOptions = {}): string[] {
  const env = options.env ?? process.env;
  const versions = options.versions ?? process.versions;
  const name = (options.platform ?? process.platform) === 'win32' ? 'node.exe' : 'node';
  const { registered } = options;
  const candidates = [
    join(env.OVERDECK_HOME || join(homedir(), '.overdeck'), 'tools', 'bin', name),
    ...(registered && isAbsolute(registered) && basename(registered) === name ? [registered] : []),
    ...(versions.electron || versions.bun ? [] : [options.execPath ?? process.execPath]),
    ...(env.PATH ?? '').split(delimiter).filter(isAbsolute).map((dir) => join(dir, name)),
  ];
  return [...new Set(candidates)].filter(isProgram);
}

/** The Node to register, or null. */
export function resolveHookNode(options: HookNodeOptions = {}): string | null {
  return hookNodeCandidates(options)[0] ?? null;
}

/** Shell text that runs `script` with `node`, or with the `node` on PATH when that one is gone (a removed nvm version). */
export function hookShellCommand(node: string, script: string, ...args: readonly string[]): string {
  return [`N=${shellQuote(node)}; [ -x "$N" ] || N=node; exec "$N" ${shellQuote(script)}`, ...args].join(' ');
}

/** The Node of an entry that `hookShellCommand` wrote. */
export function registeredNode(command: unknown): string | null {
  const quoted = typeof command === 'string' ? /^N='((?:[^']|'\\'')*)';/.exec(command)?.[1] : undefined;
  return quoted?.replaceAll("'\\''", "'") ?? null;
}
