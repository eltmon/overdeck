/**
 * Overdeck's Claude Code hook registration — single source of truth for
 * WHICH hook scripts exist and WHERE they register in ~/.claude/settings.json.
 *
 * Consumed by two installers that must never drift:
 *   - `pan admin hooks install` (src/cli/commands/setup/hooks.ts) — the
 *     interactive CLI path.
 *   - the desktop boot provisioner (src/lib/claude-hooks-provision.ts) — the
 *     non-interactive path for machines that never run the pan CLI (PAN-2595).
 *
 * Registration is delta-only: existing entries (including hand-customized
 * matchers) are left alone; only missing Overdeck hooks are appended, and
 * stale twins in the pre-rename hook directory (`LEGACY_HOOK_BIN_SEGMENT`)
 * are pruned (PAN-2530).
 */

import { join } from 'path';

import { LEGACY_HOOK_BIN_SEGMENT } from './legacy-names.js';
import { pruneRetiredOverdeckHooks } from './retired-hooks-prune.js';

export interface HookConfig {
  matcher: string; // Regex pattern, e.g. ".*" for all tools or "Bash" for specific
  hooks: Array<{
    type: string;
    command: string;
  }>;
}

interface McpServer {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface ClaudeSettings {
  hooks?: {
    PreToolUse?: HookConfig[];
    PostToolUse?: HookConfig[];
    PostToolUseFailure?: HookConfig[];
    Stop?: HookConfig[];
    SubagentStop?: HookConfig[];
    SessionStart?: HookConfig[];
    Notification?: HookConfig[];
    PreCompact?: HookConfig[];
    PostCompact?: HookConfig[];
    UserPromptSubmit?: HookConfig[];
    PermissionRequest?: HookConfig[];
  };
  mcpServers?: Record<string, McpServer>;
  // Unknown top-level keys (statusLine, theme, …) must survive read→write
  // untouched.
  [key: string]: unknown;
}

export type HookType = keyof NonNullable<ClaudeSettings['hooks']>;

/**
 * Hook scripts copied from sync-sources/hooks/ to ~/.overdeck/bin/.
 * (Comments preserved from the original setupHooksCommand list.)
 */
export const HOOK_SCRIPT_NAMES: readonly string[] = [
  'pan-hook-lib.sh',        // PAN-800: shared library sourced by all hooks
  'pre-tool-hook',
  'ask-user-question-hook',
  'linear-mcp-auth-hook',
  'auto-approve-hook',
  'heartbeat-hook',
  'stop-hook',
  'subagent-stop-hook',     // PAN-6221: SubagentStop — records the subagent's cost events
  'notification-hook',      // PAN-800: Notification — emits agent.waiting_started
  'session-start-hook',          // PAN-800: SessionStart — emits agent.activity_changed(idle) + agent.model_set
  'user-prompt-submit-hook',     // UserPromptSubmit — clears waiting state, records message_received, restarts spinner
  'pre-compact-hook',            // PreCompact — emits activity=working/compact so dashboard shows compacting indicator
  'post-compact-hook',           // PostCompact — emits activity=idle to clear compacting state
  'record-cost-event.js',
  'gh-issue-trailer-hook',
  'gh-issue-trailer-hook.js',
  'rtk-bash-filter',
  'permission-event-hook',   // PermissionRequest — emits conversation.permission_changed(waiting)
  'tmux-send-keys-guard',    // PAN-1084: blocks work agents from driving other agents' tmux sessions
  'semgrep-edit-hook.js',   // PAN-4591: injected per launch by `pan skills launch-settings`; never in OVERDECK_HOOK_REGISTRATIONS
  'statusline.cjs',         // PAN-8130: registered as `statusLine` by statusline-sync.ts
];

/** The tsdown bundles in HOOK_SCRIPT_NAMES; built into dist/hooks/, never committed (PAN-6079). */
export const HOOK_BUNDLE_NAMES: readonly string[] = ['record-cost-event.js', 'gh-issue-trailer-hook.js', 'semgrep-edit-hook.js', 'statusline.cjs'];

export function isHookBundle(name: string): boolean {
  return HOOK_BUNDLE_NAMES.includes(name);
}

/** Where a writer copies `name` from: bundles from the build, everything else from sync sources. */
export function hookScriptSourcePath(name: string, dirs: { sources: string; bundles: string }): string {
  return join(isHookBundle(name) ? dirs.bundles : dirs.sources, name);
}

export interface HookRegistration {
  hookType: HookType;
  scriptName: string;
  matcher?: string;
}

/**
 * The settings.json registration table. Order matters only for readability;
 * see setupHooksCommand for the per-entry rationale comments (PAN-1402,
 * PAN-1024, PAN-1084, PAN-1520).
 */
export const OVERDECK_HOOK_REGISTRATIONS: readonly HookRegistration[] = [
  { hookType: 'PreToolUse', scriptName: 'pre-tool-hook' },
  { hookType: 'PreToolUse', scriptName: 'auto-approve-hook' },
  { hookType: 'PreToolUse', scriptName: 'gh-issue-trailer-hook', matcher: 'Bash' },
  { hookType: 'PreToolUse', scriptName: 'tmux-send-keys-guard', matcher: 'Bash' },
  { hookType: 'PreToolUse', scriptName: 'ask-user-question-hook', matcher: 'AskUserQuestion' },
  { hookType: 'PostToolUse', scriptName: 'heartbeat-hook' },
  { hookType: 'PostToolUse', scriptName: 'linear-mcp-auth-hook', matcher: 'mcp__linear__.*' },
  // PostToolUse only fires on successful tool calls; a failed MCP call (the
  // motivating Linear OAuth-expired case) fires PostToolUseFailure with a
  // top-level `error` field instead (PAN-2997 review cycle 2).
  { hookType: 'PostToolUseFailure', scriptName: 'linear-mcp-auth-hook', matcher: 'mcp__linear__.*' },
  { hookType: 'PostToolUse', scriptName: 'permission-event-hook' },
  // PAN-7057: a call that failed after a long wait for permission is told so too.
  { hookType: 'PostToolUseFailure', scriptName: 'permission-event-hook' },
  { hookType: 'Stop', scriptName: 'stop-hook' },
  { hookType: 'Stop', scriptName: 'permission-event-hook' },
  { hookType: 'SubagentStop', scriptName: 'subagent-stop-hook' },
  { hookType: 'SessionStart', scriptName: 'session-start-hook' },
  { hookType: 'Notification', scriptName: 'notification-hook' },
  { hookType: 'UserPromptSubmit', scriptName: 'user-prompt-submit-hook' },
  { hookType: 'PreCompact', scriptName: 'pre-compact-hook' },
  { hookType: 'PostCompact', scriptName: 'post-compact-hook' },
  { hookType: 'PermissionRequest', scriptName: 'permission-event-hook' },
];

/**
 * Per-hook-type detection of whether a Overdeck hook is already registered.
 * PAN-800: rewritten from an all-or-nothing short-circuit to a delta-install
 * check so users with older installs still get SessionStart/Notification/etc.
 * added without having to wipe their settings.
 */
function isHookConfigured(
  settings: ClaudeSettings,
  hookType: HookType,
  binDir: string,
  scriptName: string,
): boolean {
  const hooks = settings?.hooks?.[hookType] || [];
  return hooks.some((hookConfig: HookConfig) =>
    hookConfig.hooks?.some((hook: { type: string; command: string }) =>
      (hook.command?.includes(join(binDir, scriptName)) ?? false) ||
      (hook.command?.includes(`overdeck/bin/${scriptName}`) ?? false)
    )
  );
}

/**
 * True when Overdeck's PreToolUse auto-approve hook is registered AND covers
 * every tool (PAN-5151). Unlike {@link isHookConfigured} (used for the
 * generic delta-install check, where other hooks intentionally register
 * under a narrower matcher like `Bash` or `AskUserQuestion`), this hook gates
 * every tool call under resolved mode `auto` — a registration under a
 * narrower matcher (e.g. a hand-edited settings.json with `matcher: 'Bash'`)
 * would pass a naive command-substring check while leaving Edit/Write
 * ungated, so a launch guard relying on it would wave through a conversation
 * that still prompts on every non-matched tool.
 */
export function isAutoApproveHookRegistered(settings: ClaudeSettings, binDir: string): boolean {
  const hooks = settings?.hooks?.PreToolUse || [];
  return hooks.some((hookConfig: HookConfig) =>
    hookConfig.matcher === '.*'
    && hookConfig.hooks?.some((hook: { type: string; command: string }) =>
      (hook.command?.includes(join(binDir, 'auto-approve-hook')) ?? false) ||
      (hook.command?.includes('overdeck/bin/auto-approve-hook') ?? false)
    )
  );
}

/**
 * PAN-2530: Remove stale hook entries that point at `<scriptName>` in the
 * pre-rename hook directory (`LEGACY_HOOK_BIN_SEGMENT`).
 *
 * Before the PAN-1952 rebrand, hooks were installed under the pre-rename hook
 * directory (`LEGACY_HOOK_BIN_SEGMENT`).
 * `isHookConfigured()` only recognizes the current `overdeck/bin/` path, so a
 * re-sync after the rename added the new hook *alongside* the legacy one,
 * leaving both registered and both firing (e.g. ask-user-question-hook fired
 * twice, one copy still carrying the old brand). Prune any legacy entry for this
 * script so exactly one hook survives after install.
 *
 * Mutates `settings` in place. Returns true if anything was removed.
 */
export function pruneLegacyHookTwin(
  settings: ClaudeSettings,
  hookType: HookType,
  scriptName: string,
): boolean {
  const list = settings?.hooks?.[hookType];
  if (!list) return false;

  const isLegacy = (command: string | undefined): boolean =>
    command?.includes(`${LEGACY_HOOK_BIN_SEGMENT}/${scriptName}`) ?? false;

  let removed = false;
  const next: HookConfig[] = [];
  for (const hookConfig of list) {
    const originalHooks = hookConfig.hooks ?? [];
    const keptHooks = originalHooks.filter((hook) => {
      if (isLegacy(hook.command)) {
        removed = true;
        return false;
      }
      return true;
    });
    // Drop a config only if it *had* hooks and they were all legacy; otherwise
    // preserve it (including genuinely-empty configs) unchanged.
    if (keptHooks.length > 0 || originalHooks.length === 0) {
      next.push(keptHooks.length === originalHooks.length ? hookConfig : { ...hookConfig, hooks: keptHooks });
    }
  }

  if (removed) {
    settings.hooks![hookType] = next;
  }
  return removed;
}

export function addOverdeckHookIfMissing(
  settings: ClaudeSettings,
  hookType: HookType,
  binDir: string,
  scriptName: string,
  matcher: string = '.*',
): boolean {
  if (!settings.hooks) {
    settings.hooks = {};
  }
  // PAN-2530: drop any stale <scriptName> twin in the pre-rename hook directory
  // (`LEGACY_HOOK_BIN_SEGMENT`) so the rebrand never leaves two copies of this
  // hook registered and firing together.
  pruneLegacyHookTwin(settings, hookType, scriptName);
  if (isHookConfigured(settings, hookType, binDir, scriptName)) {
    // PAN-5151: auto-approve-hook gates every tool call under resolved mode
    // auto, so a registration under a narrower matcher (e.g. a hand-edited
    // 'Bash') is not configured for isAutoApproveHookRegistered's purposes.
    // Move it into its own '.*' group rather than report "already
    // configured" and leave `pan sync` unable to fix what the launch guard
    // refuses on.
    if (scriptName === 'auto-approve-hook' && widenAutoApproveHookMatcher(settings, binDir)) return true;
    return false;
  }
  const list = (settings.hooks[hookType] ??= []);
  list.push({
    matcher,
    hooks: [{ type: 'command', command: join(binDir, scriptName) }],
  });
  return true;
}

/**
 * Moves a narrow-matcher auto-approve-hook command into its own `.*` group,
 * rather than widening the shared group's matcher in place — a hand-edited
 * group can hold another hook under that same narrow matcher, and widening
 * the group would widen that other hook too.
 */
function widenAutoApproveHookMatcher(settings: ClaudeSettings, binDir: string): boolean {
  if (isAutoApproveHookRegistered(settings, binDir)) return false;
  const list = settings.hooks?.PreToolUse ?? [];
  const isAutoApprove = (command: string | undefined): boolean =>
    (command?.includes(join(binDir, 'auto-approve-hook')) ?? false)
      || (command?.includes('overdeck/bin/auto-approve-hook') ?? false);
  for (const hookConfig of list) {
    if (hookConfig.matcher === '.*' || !hookConfig.hooks?.some((hook) => isAutoApprove(hook.command))) continue;
    hookConfig.hooks = hookConfig.hooks.filter((hook) => !isAutoApprove(hook.command));
    list.push({ matcher: '.*', hooks: [{ type: 'command', command: join(binDir, 'auto-approve-hook') }] });
    settings.hooks!.PreToolUse = list.filter((entry) => (entry.hooks?.length ?? 0) > 0);
    return true;
  }
  return false;
}

/**
 * PAN-2609 P-15: register an arbitrary hook command (not a `~/.overdeck/bin`
 * script) under `hookType`, idempotently. Returns false when an entry with the
 * identical command is already present. Mutates `settings` in place.
 */
export function addHookCommandIfMissing(
  settings: ClaudeSettings,
  hookType: HookType,
  command: string,
  matcher: string = '.*',
): boolean {
  if (!settings.hooks) {
    settings.hooks = {};
  }
  const list = (settings.hooks[hookType] ??= []);
  const present = list.some((hookConfig) =>
    hookConfig.hooks?.some((hook) => hook.command === command),
  );
  if (present) return false;
  list.push({ matcher, hooks: [{ type: 'command', command }] });
  return true;
}

/**
 * Apply the full Overdeck registration table to `settings` (mutated in place,
 * delta-only). Returns what changed so callers can decide whether to write.
 * Entries for retired scripts (the TLDR hooks, PAN-4429) are pruned first.
 */
export function applyOverdeckHookRegistrations(
  settings: ClaudeSettings,
  binDir: string,
): { added: string[]; removed: string[] } {
  const added: string[] = [];
  const removed: string[] = pruneRetiredOverdeckHooks(settings, binDir);
  for (const reg of OVERDECK_HOOK_REGISTRATIONS) {
    if (pruneLegacyHookTwin(settings, reg.hookType, reg.scriptName)) {
      removed.push(`${reg.hookType}:${reg.scriptName}`);
    }
    if (addOverdeckHookIfMissing(settings, reg.hookType, binDir, reg.scriptName, reg.matcher ?? '.*')) {
      added.push(`${reg.hookType}:${reg.scriptName}`);
    }
  }
  return { added, removed };
}
