/**
 * The roots that decide where a file lies: the registered projects and
 * OVERDECK_HOME (write roots), and the home folder. Shared by the
 * file-at-path door and the outside-file permission (PAN-7858).
 */
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { sep } from 'node:path';

import { OVERDECK_HOME } from '../../../lib/paths.js';
import { listProjectsSync } from '../../../lib/projects.js';

export function isInsidePath(parent: string, child: string): boolean {
  return child === parent || child.startsWith(`${parent}${sep}`);
}

/**
 * Registered project roots + OVERDECK_HOME, realpath'd: the write roots.
 * writeFileAtPath accepts only these; readFileAtPath also accepts the home
 * root (PAN-4583).
 */
export async function resolveWriteRoots(): Promise<string[]> {
  const roots: string[] = [];
  for (const { config } of listProjectsSync()) {
    try {
      roots.push(await realpath(config.path));
    } catch {
      // Registered project path missing on disk — not an allowlist member.
    }
  }
  try {
    roots.push(await realpath(OVERDECK_HOME));
  } catch {
    // OVERDECK_HOME always exists in a running dashboard; ignore otherwise.
  }
  return roots;
}

/**
 * The operator's home directory, realpath'd — the extra read root (PAN-4583).
 * Every /ws/rpc caller holds the admin scope, which already grants a shell as
 * this user (docs/MARKDOWN-EDITOR-PANE.md, "Who can call this door"), so
 * reading markdown under $HOME grants no new access. Null when it is missing.
 */
export async function resolveHomeRoot(): Promise<string | null> {
  try {
    return await realpath(homedir());
  } catch {
    return null;
  }
}
