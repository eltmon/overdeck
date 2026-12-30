/**
 * Which file of Overdeck's bin folder a Claude Code settings entry starts, and how the entries of
 * retired hooks leave a settings file (PAN-4429, PAN-8130). A leaf module on purpose:
 * claude-hooks-registration.ts imports it, and that module is reachable from `pan vault`, which must
 * not pull in the project registry or Effect (tests/unit/lib/vault/import-graph.test.ts). The files
 * themselves go in retired-hooks.ts.
 */

import { LEGACY_HOOK_BIN_SEGMENT } from './legacy-names.js';

/**
 * The files that Overdeck shipped to `<OVERDECK_HOME>/bin` and ships no more: the TLDR hooks
 * (PAN-4429) and the shell hooks that overdeck-hook.cjs replaced (PAN-8130). Never
 * `agent-isolation-guard`: agents that run now call it by its path.
 */
export const RETIRED_SHELL_HOOKS: readonly string[] = [
  'tldr-read-enforcer',
  'tldr-post-edit',
  'work-agent-stop-hook',
  'specialist-stop-hook',
  'pan-hook-lib.sh',
  'pre-tool-hook',
  'ask-user-question-hook',
  'linear-mcp-auth-hook',
  'auto-approve-hook',
  'heartbeat-hook',
  'stop-hook',
  'subagent-stop-hook',
  'notification-hook',
  'session-start-hook',
  'user-prompt-submit-hook',
  'pre-compact-hook',
  'post-compact-hook',
  'gh-issue-trailer-hook',
  'gh-issue-trailer-hook.js',
  'rtk-bash-filter',
  'permission-event-hook',
  'tmux-send-keys-guard',
  'semgrep-edit-hook',
  'notify-complete',
  'statusline.sh',
];

/** One hook of a settings file. Structural, so that ClaudeSettings fits without an import. */
export interface HookEntry {
  type?: string;
  command?: string;
  args?: string[];
}

export interface HookSettings {
  hooks?: { [hookType: string]: Array<{ hooks?: HookEntry[] }> | undefined };
}

const forwardSlashes = (path: string): string => path.replaceAll('\\', '/');

/**
 * The name of the file in Overdeck's bin folder that `hook` starts, or null for a foreign hook. It
 * knows the current folder, `overdeck/bin/` (`$HOME/.overdeck/bin/…`, another user's copy) and the
 * folder from before the rename (PAN-2530). The whole name counts: `pre-tool-hook.js` is another
 * file than `pre-tool-hook`.
 */
export function overdeckHookOf(hook: HookEntry | null | undefined, binDir: string): string | null {
  const texts = [hook?.command, ...(Array.isArray(hook?.args) ? hook.args : [])]
    .filter((text): text is string => typeof text === 'string')
    .map((text) => forwardSlashes(text.replaceAll("'\\''", "'")));
  const current = forwardSlashes(binDir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const file = new RegExp(String.raw`(?:^|[\s'"=])${current}/([\w.-]+)(?=$|[\s'";|&)])`);
  const known = new RegExp(String.raw`(?:^|[/.\s'"])(?:overdeck/bin|${LEGACY_HOOK_BIN_SEGMENT})/([\w.-]+)(?=$|[\s'";|&)])`);
  for (const text of texts) {
    const name = (file.exec(text) ?? known.exec(text))?.[1];
    if (name) return name;
  }
  return null;
}

/**
 * Removes each hook for which `isGone` is true, from `settings` itself. A group goes only when all
 * its hooks went; one that also holds a foreign hook keeps that hook, its matcher and its place.
 * Returns `<event>:<file>` for each removed hook.
 */
export function removeHooks(settings: HookSettings, binDir: string, isGone: (name: string, hook: HookEntry, event: string) => boolean): string[] {
  const removed: string[] = [];
  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    const before = removed.length;
    const next = groups.flatMap((group) => {
      if (!Array.isArray(group?.hooks)) return [group];
      const hooks = group.hooks.filter((hook) => {
        const name = overdeckHookOf(hook, binDir);
        if (name === null || !isGone(name, hook, event)) return true;
        removed.push(`${event}:${name}`);
        return false;
      });
      if (hooks.length === group.hooks.length) return [group];
      return hooks.length > 0 ? [{ ...group, hooks }] : [];
    });
    if (removed.length > before) settings.hooks![event] = next;
  }
  return removed;
}

/** Removes the entries of retired hooks from `settings`. */
export function pruneRetiredOverdeckHooks(settings: HookSettings, binDir: string): string[] {
  return removeHooks(settings, binDir, (name) => RETIRED_SHELL_HOOKS.includes(name));
}

/**
 * Pure: remove `mcpServers.tldr` when its command ends with `tldr-mcp` (the
 * entry `pan admin hooks install` used to write). Returns true if removed.
 */
export function pruneTldrMcpServer(mcpConfig: { mcpServers?: Record<string, { command?: string } | undefined> }): boolean {
  const server = mcpConfig?.mcpServers?.tldr;
  if (!server || typeof server.command !== 'string' || !server.command.endsWith('tldr-mcp')) return false;
  delete mcpConfig.mcpServers!.tldr;
  return true;
}
