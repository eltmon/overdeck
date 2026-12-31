import { ARG_REWRITING_VARIABLE } from './windows/git-bash.js';

/**
 * The harness lines of a generated launcher, with job control for claude-code.
 *
 * Herdr must detect a claude-code pane (`detectionPolicyFor`), and it looks
 * for an agent only when the pane's foreground process group changes. A
 * launcher is a non-interactive bash script with no job control, so the
 * harness stays in the launcher's group; a harness that starts after the
 * launcher's setup work (`pan skills launch-settings` alone takes ~0.8 s) is
 * never detected (PAN-4564).
 *
 * `set -m` runs the harness as its own foreground group. `exec` keeps the
 * launcher's group, so an exec line becomes a child plus `exit $?`, which
 * still ends the launcher when the harness ends. A PTY-supervisor launch
 * hides the harness from Herdr either way, so it keeps `exec`. Other harnesses
 * do not need Herdr detection and are returned unchanged.
 *
 * On Windows the harness line switches the argument rewriting of Git Bash off
 * (PAN-8132). The `--settings` of the launch switch it on again for the agent's
 * own Bash, so a line without them keeps the rewriting.
 */
export function harnessLaunchLines(
  config: { harness?: string; useSupervisor?: boolean },
  commandParts: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (commandParts.length === 0) return [];
  if ((config.harness ?? 'claude-code') !== 'claude-code') return [...commandParts];
  const lines = ['set -m'];
  for (const part of commandParts) {
    const prefix = platform === 'win32' && part.includes('$PAN_SKILL_SETTINGS') ? `${ARG_REWRITING_VARIABLE}='*' ` : '';
    if (part.startsWith('exec ') && !config.useSupervisor) lines.push(prefix + part.slice('exec '.length), 'exit $?');
    else lines.push(prefix + part);
  }
  return lines;
}
