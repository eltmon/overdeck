/**
 * PAN-6284: what Overdeck itself keeps in a workspace's project settings (`.claude/settings.json` and
 * `.claude/settings.local.json`), for an isolated launch, which loads no project settings.
 *
 * Built from Overdeck's own code and config, never from those files: the agent can commit them, and
 * copying them into the `--settings` file would run its hooks after all. The user-level hooks those
 * files also carry load from `~/.claude/settings.json`.
 */
import { overdeckWorkspaceHooks } from '../caveman/workspace.js';
import { OVERDECK_INFRA_DENY_PATTERNS } from '../claude-settings-overlay.js';

export interface OverdeckClaudeSettings {
  /** Claude Code hook entries by event name. */
  hooks: Record<string, unknown[]>;
  deny: readonly string[];
}

export const NO_OVERDECK_SETTINGS: OverdeckClaudeSettings = { hooks: {}, deny: [] };

/** The memory and caveman hooks of the workspace at `cwd`, and the infrastructure deny rules every agent gets. */
export async function overdeckClaudeSettings(cwd: string): Promise<OverdeckClaudeSettings> {
  return { hooks: await overdeckWorkspaceHooks(cwd), deny: OVERDECK_INFRA_DENY_PATTERNS };
}
