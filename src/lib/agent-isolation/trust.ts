/**
 * PAN-6284: which directory a launch marks trusted for Claude Code.
 *
 * An isolated launch may start below its issue workspace: a forwarded `--cwd`, or an item worktree cut
 * from the agent's own commit. The agent writes those directories, so Overdeck records no trust for
 * them. It trusts the workspace itself (`<project>/workspaces/<name>`), which it created and whose
 * `.claude` and `.mcp.json` the sandbox denies. Claude Code applies a directory's trust to everything
 * inside it, so the launch meets no trust dialog; for the same reason this is no control on its own.
 * The control is that an isolated launch loads no project settings (`isolationSettingsArg`).
 *
 * The launcher script says whether the launch is isolated: it is what the pane runs, and every launch
 * path passes it here, while a lane's pane role differs from its token role.
 */
import { readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { findProjectByPath } from '../projects.js';
import { canonicalPath, isWithin } from '../projects/path-containment.js';
import { launcherIsIsolated } from './launcher-lines.js';

/** The workspace that holds `cwd`, or `cwd` when it is in none (Overdeck made that directory for the launch). */
export function protectedTrustRoot(cwd: string): string {
  const project = findProjectByPath(cwd);
  if (!project?.path) return cwd;
  const workspaces = join(canonicalPath(project.path), 'workspaces');
  const target = canonicalPath(cwd);
  const [name] = isWithin(workspaces, target) ? relative(workspaces, target).split(sep) : [];
  return name ? join(workspaces, name) : cwd;
}

/** `cwd` for a launch that is not isolated, unchanged; `protectedTrustRoot(cwd)` for one that is. */
export async function trustDirForLaunch(launch: { cwd: string; argv: readonly string[] }): Promise<string> {
  const script = await readFile(launch.argv.at(-1) ?? '', 'utf8').catch(() => '');
  return launcherIsIsolated(script) ? protectedTrustRoot(launch.cwd) : launch.cwd;
}
