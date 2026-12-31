/**
 * Overdeck's Claude Code hook registration — the one source of truth for WHICH hook files exist and
 * HOW they register in ~/.claude/settings.json.
 *
 * Since PAN-8130 one Node program, overdeck-hook.cjs, answers every event, so the settings hold one
 * entry for each event. Three writers share this file and must never drift: `pan sync` and
 * `pan admin hooks install`, every Claude Code launch, and the boot of the desktop app (PAN-2595);
 * all go through src/lib/claude-hooks-provision.ts. Foreign hooks stay as they are.
 *
 * A leaf module: `pan vault` imports it (tests/unit/lib/vault/import-graph.test.ts).
 */

import { join, win32 } from 'path';

import { hookShellCommand, NO_HOOK_NODE, registeredNode, resolveHookNode, type HookNodeOptions } from './hook-node.js';
import { overdeckHookOf, pruneRetiredOverdeckHooks, removeHooks, type HookEntry } from './retired-hooks-prune.js';

export interface HookConfig {
  matcher: string; // Regex pattern, e.g. ".*" for all tools or "Bash" for specific
  hooks: Array<{
    type: string;
    command: string;
    /** Claude Code 2.1.139 and later: then no shell runs. */
    args?: string[];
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

/** The program that answers every event; its first argument names the event. */
export const HOOK_PROGRAM = 'overdeck-hook.cjs';

/** The tsdown bundles; built into dist/hooks/, never committed (PAN-6079). */
export const HOOK_BUNDLE_NAMES: readonly string[] = [
  HOOK_PROGRAM,
  'record-cost-event.js',   // started by the hook program, because it carries the price table
  'semgrep-edit-hook.js',   // PAN-4591: injected per launch by `pan skills launch-settings`
  'statusline.cjs',         // registered as `statusLine` by statusline-sync.ts
];

/** Every file that the writers copy to <OVERDECK_HOME>/bin/. */
export const HOOK_SCRIPT_NAMES: readonly string[] = [
  ...HOOK_BUNDLE_NAMES,
  'agent-isolation-guard',  // PAN-5754: named by the settings of each isolated launch
  'codex-notify-hook',      // named by Codex's own configuration
];

export function isHookBundle(name: string): boolean {
  return HOOK_BUNDLE_NAMES.includes(name);
}

/** Where a writer copies `name` from: bundles from the build, everything else from sync sources. */
export function hookScriptSourcePath(name: string, dirs: { sources: string; bundles: string }): string {
  return join(isHookBundle(name) ? dirs.bundles : dirs.sources, name);
}

/**
 * The events that the hook program answers, for every tool. PostToolUseFailure is one of them because
 * a failed call, such as an MCP call with an expired sign-in, sends no PostToolUse (PAN-2997).
 */
export const OVERDECK_HOOK_EVENTS: readonly HookType[] = [
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Stop',
  'SubagentStop',
  'SessionStart',
  'Notification',
  'UserPromptSubmit',
  'PreCompact',
  'PostCompact',
  'PermissionRequest',
];

const ALL_TOOLS = '.*';

function hookEntry(event: HookType, node: string, binDir: string, platform: NodeJS.Platform): HookConfig['hooks'][number] {
  if (platform === 'win32') return { type: 'command', command: node, args: [win32.join(binDir, HOOK_PROGRAM), event] };
  return { type: 'command', command: hookShellCommand(node, join(binDir, HOOK_PROGRAM), event) };
}

function startsProgram(hook: HookEntry, event: string, binDir: string): boolean {
  return overdeckHookOf(hook, binDir) === HOOK_PROGRAM && (hook.args?.at(-1) ?? hook.command?.split(' ').at(-1)) === event;
}

/**
 * True when the hook program is registered for `event` and covers every tool (PAN-5151). Under
 * another matcher, such as a hand-written `Bash`, the other tools would run without it, so a launch
 * under permission mode `auto` would still prompt for each of them.
 */
export function isOverdeckHookRegistered(settings: ClaudeSettings, event: HookType, binDir: string): boolean {
  return (settings?.hooks?.[event] ?? []).some((group) =>
    group.matcher === ALL_TOOLS && (group.hooks?.some((hook) => startsProgram(hook, event, binDir)) ?? false));
}

/** The Node that the present entries name, or null. */
export function registeredHookNode(settings: ClaudeSettings, binDir: string): string | null {
  const hook = Object.values(settings?.hooks ?? {})
    .flatMap((groups) => (Array.isArray(groups) ? groups : []))
    .flatMap((group) => group?.hooks ?? [])
    .find((entry) => overdeckHookOf(entry, binDir) === HOOK_PROGRAM);
  return hook?.args ? hook.command : registeredNode(hook?.command);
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
 * Brings `settings` (changed in place) to one entry for each event, and returns what changed, so that
 * the caller writes only then. Entries of retired hooks go. An entry that names an old Node gets the
 * new one in its place; an entry of another Overdeck home stays, so that two homes never replace each
 * other's in turn. Throws when no Node is there.
 */
export function applyOverdeckHookRegistrations(
  settings: ClaudeSettings,
  binDir: string,
  options: { platform?: NodeJS.Platform; resolveNode?: (options: HookNodeOptions) => string | null } = {},
): { added: string[]; removed: string[] } {
  const platform = options.platform ?? process.platform;
  const node = (options.resolveNode ?? resolveHookNode)({ registered: registeredHookNode(settings, binDir), platform });
  if (!node) throw new Error(NO_HOOK_NODE);

  const removed = pruneRetiredOverdeckHooks(settings, binDir);
  const hooks = (settings.hooks ??= {});
  // Twins, entries under another event, and entries under a matcher that leaves tools out.
  const seen = new Set<string>();
  const covers = new Set(Object.values(hooks).flatMap((groups) => (Array.isArray(groups) ? groups : []))
    .filter((group) => group?.matcher === ALL_TOOLS).flatMap((group) => group.hooks ?? []));
  removed.push(...removeHooks(settings, binDir, (name, hook, event) => {
    if (name !== HOOK_PROGRAM) return false;
    if (seen.has(event) || !covers.has(hook as HookConfig['hooks'][number]) || !startsProgram(hook, event, binDir)) return true;
    seen.add(event);
    return false;
  }));

  const added: string[] = [];
  for (const event of OVERDECK_HOOK_EVENTS) {
    const entry = hookEntry(event, node, binDir, platform);
    const groups = (hooks[event] ??= []);
    if (!Array.isArray(groups)) throw new Error(`hooks.${event} is not a list`);
    if (!seen.has(event)) {
      groups.push({ matcher: ALL_TOOLS, hooks: [entry] });
      added.push(event);
      continue;
    }
    for (const group of groups) {
      const index = group?.hooks?.findIndex((hook) => startsProgram(hook, event, binDir)) ?? -1;
      if (index < 0) continue;
      const { args, ...present } = group.hooks[index]!;
      const isOwn = [present.command, ...(args ?? [])].some((text) => text.includes(binDir));
      if (!isOwn || (present.command === entry.command && JSON.stringify(args) === JSON.stringify(entry.args))) continue;
      group.hooks[index] = { ...present, ...entry };
      added.push(event);
    }
  }
  return { added, removed };
}
