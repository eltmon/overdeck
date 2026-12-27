/**
 * Caveman Workspace Settings Injection
 *
 * Injects caveman SessionStart + UserPromptSubmit hooks into a workspace's
 * .claude/settings.json at workspace creation time.
 *
 * Each workspace gets its own settings.json (not the global ~/.claude/settings.json)
 * so A/B test variants can be assigned per-workspace.
 *
 * The variant ("enabled" | "disabled" | "off") is stored in
 * <workspace>/.claude/.caveman-variant for later reading by agent spawn.
 */

import { existsSync } from 'fs';
import { chmod, mkdir, readFile, writeFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import { atomicWriteJson } from '../claude-settings-file.js';
import type { NormalizedCavemanConfig } from '../config-yaml.js';
import { areMemoryObservationsEnabled } from '../memory/settings.js';
import { getCavemanHooksDir } from './setup.js';

/** Caveman variant for A/B testing and cost tracking */
export type CavemanVariant = 'enabled' | 'disabled' | 'off';

const CAVEMAN_VARIANT_FILE = '.caveman-variant';
const MEMORY_HOOK_SCRIPT = 'overdeck-memory-hook.js';
/** PAN-7461: the workspace entries that repeat the global hooks, under any product name. */
const DUPLICATE_MEMORY_HOOK = /\/hooks\/memory\/[^/"]*-memory-hook\.js"?\s+(?:prompt-inject|session-start)\b/;

type HookEntry = { matcher?: string; hooks: Array<{ type: string; command: string; timeout?: number }> };

/**
 * Determine whether caveman is active for a given workspace and return the variant.
 *
 * - If caveman disabled globally → 'off'
 * - If ab_test: true → random 50/50 → 'enabled' or 'disabled'
 * - Otherwise → 'enabled'
 */
export function determineCavemanVariant(config: NormalizedCavemanConfig): CavemanVariant {
  if (!config.enabled) return 'off';
  if (config.abTest) {
    return Math.random() < 0.5 ? 'enabled' : 'disabled';
  }
  return 'enabled';
}

/**
 * Inject caveman hooks into a workspace's .claude/settings.json.
 *
 * Does a deep merge on the hooks key so that existing hooks (e.g. from
 * settings.local.json or project templates) are not overwritten.
 *
 * Also writes the variant file for later reading by agent spawn code.
 *
 * @param workspacePath  Absolute path to the workspace directory
 * @param variant        Pre-determined variant (call determineCavemanVariant first)
 */
export async function injectMemoryHookSettings(workspacePath: string): Promise<void> {
  const claudeDir = join(workspacePath, '.claude');
  await mkdir(claudeDir, { recursive: true });

  const settingsPath = join(claudeDir, 'settings.json');
  const settings = await readWorkspaceSettings(settingsPath);
  const hooks = (settings.hooks ?? {}) as Record<string, HookEntry[]>;
  settings.hooks = hooks;

  removeMemoryHooks(hooks, isDuplicateMemoryHook);
  // Remove memory hooks when observations are disabled; skip installation otherwise.
  if (!await areMemoryObservationsEnabled()) {
    removeMemoryHooks(hooks, (command) => command.includes(MEMORY_HOOK_SCRIPT));
    await writeFile(settingsPath, JSON.stringify(settings, null, 2), 'utf-8');
    return;
  }

  await addMemoryHooks(hooks);

  await writeFile(settingsPath, JSON.stringify(settings, null, 2), 'utf-8');
}

/**
 * True for a workspace hook that asks for prompt memory or a session briefing. The global
 * `user-prompt-submit-hook` and `session-start-hook` already do both in every directory (PAN-7461).
 */
export function isDuplicateMemoryHook(command: string): boolean {
  return DUPLICATE_MEMORY_HOOK.test(command);
}

/**
 * PAN-7461: remove the duplicate memory hooks from checkouts set up before the workspace hook kept
 * only `turn`, and rewrite the installed script, so sessions that loaded the old registration go
 * quiet too. A missing or unparseable settings file is left alone, and one that cannot be written does not
 * stop the others. Returns the settings files rewritten.
 */
export async function repairWorkspaceMemoryHooks(checkouts: string[]): Promise<string[]> {
  const updated: string[] = [];
  for (const checkout of checkouts) {
    for (const name of ['settings.json', 'settings.local.json']) {
      const path = join(checkout, '.claude', name);
      let settings: { hooks?: Record<string, HookEntry[]> } | null;
      try {
        settings = JSON.parse(await readFile(path, 'utf-8'));
      } catch {
        continue;
      }
      if (!settings?.hooks || removeMemoryHooks(settings.hooks, isDuplicateMemoryHook) === 0) continue;
      try {
        atomicWriteJson(path, settings);
        updated.push(path);
      } catch (error) {
        console.warn(`Could not remove the duplicate memory hook from ${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  if (existsSync(join(memoryHooksDir(), MEMORY_HOOK_SCRIPT))) await installTrustedMemoryHookScript();
  return updated;
}

/** Only `turn`: the global hooks already ask for prompt memory and the session briefing (PAN-7461). */
async function addMemoryHooks(hooks: Record<string, HookEntry[]>): Promise<void> {
  const scriptPath = await installTrustedMemoryHookScript();
  upsertHook(hooks, 'Stop', `node "${scriptPath}" turn`, 1);
}

/**
 * PAN-6284: the hooks Overdeck gives this workspace's settings.json, built from Overdeck's own scripts
 * and config, for a launch that does not load that file. Only the variant is read from the workspace,
 * and it is one of three words. `{}` for a directory `createWorkspace` did not set up (no variant file).
 */
export async function overdeckWorkspaceHooks(workspacePath: string): Promise<Record<string, HookEntry[]>> {
  const hooks: Record<string, HookEntry[]> = {};
  if (!existsSync(join(workspacePath, '.claude', CAVEMAN_VARIANT_FILE))) return hooks;
  if (await readCavemanVariant(workspacePath) === 'enabled' && existsSync(join(getCavemanHooksDir(), 'overdeck-caveman-activate.js'))) addCavemanHooks(hooks);
  if (await areMemoryObservationsEnabled()) await addMemoryHooks(hooks);
  return hooks;
}

/** Install the caveman hooks and variant into a workspace's Claude settings. */
export async function injectCavemanSettings(workspacePath: string, variant: CavemanVariant): Promise<void> {
  const claudeDir = join(workspacePath, '.claude');
  await mkdir(claudeDir, { recursive: true });

  // Write the variant file (read by spawnAgent to set OVERDECK_CAVEMAN_VARIANT)
  await writeFile(join(claudeDir, CAVEMAN_VARIANT_FILE), variant, 'utf-8');

  // If caveman is off or disabled for this workspace, no hook injection needed
  if (variant !== 'enabled') return;

  const hooksDir = getCavemanHooksDir();
  const activateScript = join(hooksDir, 'overdeck-caveman-activate.js');

  // If hooks aren't installed yet (pan admin hooks install not run), skip injection
  // and warn — workspace will work without caveman compression
  if (!existsSync(activateScript)) {
    console.warn(
      `⚠ Caveman hook files not found at ${hooksDir}. ` +
      `Run 'pan admin hooks install' to install them, then recreate the workspace.`
    );
    return;
  }

  const settingsPath = join(claudeDir, 'settings.json');
  const settings = await readWorkspaceSettings(settingsPath);
  const hooks = (settings.hooks ?? {}) as Record<string, HookEntry[]>;
  settings.hooks = hooks;
  addCavemanHooks(hooks);

  await writeFile(settingsPath, JSON.stringify(settings, null, 2), 'utf-8');
}

function addCavemanHooks(hooks: Record<string, HookEntry[]>): void {
  const activateScript = join(getCavemanHooksDir(), 'overdeck-caveman-activate.js');
  const modeTrackerScript = join(getCavemanHooksDir(), 'caveman-mode-tracker.js');

  // Inject SessionStart hook (caveman activation)
  if (!hooks.SessionStart) hooks.SessionStart = [];
  const sessionStartHook: HookEntry = {
    hooks: [{ type: 'command', command: `node "${activateScript}"`, timeout: 5 }],
  };
  // Dedup by command string (stable, key-ordering-independent)
  if (!hooks.SessionStart.some(h => h.hooks?.[0]?.command === `node "${activateScript}"`)) {
    hooks.SessionStart.push(sessionStartHook);
  }

  // Inject UserPromptSubmit hook (mode tracking for /caveman commands)
  if (!hooks.UserPromptSubmit) hooks.UserPromptSubmit = [];
  const userPromptHook: HookEntry = {
    hooks: [{ type: 'command', command: `node "${modeTrackerScript}"`, timeout: 5 }],
  };
  // Dedup by command string (stable, key-ordering-independent)
  if (!hooks.UserPromptSubmit.some(h => h.hooks?.[0]?.command === `node "${modeTrackerScript}"`)) {
    hooks.UserPromptSubmit.push(userPromptHook);
  }
}

async function readWorkspaceSettings(settingsPath: string): Promise<Record<string, unknown>> {
  if (!existsSync(settingsPath)) return {};
  try {
    return JSON.parse(await readFile(settingsPath, 'utf-8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function memoryHooksDir(): string {
  return join(process.env.OVERDECK_HOME || join(homedir(), '.overdeck'), 'hooks', 'memory');
}

async function installTrustedMemoryHookScript(): Promise<string> {
  const hooksDir = memoryHooksDir();
  await mkdir(hooksDir, { recursive: true, mode: 0o700 });
  await chmod(hooksDir, 0o700);
  const scriptPath = join(hooksDir, MEMORY_HOOK_SCRIPT);
  await writeFile(scriptPath, memoryHookScript(), { encoding: 'utf-8', mode: 0o600 });
  await chmod(scriptPath, 0o600);
  return scriptPath;
}

function upsertHook(hooks: Record<string, HookEntry[]>, hookType: string, command: string, timeout: number): void {
  const list = (hooks[hookType] ??= []);
  if (list.some((entry) => entry.hooks?.some((hook) => hook.command === command))) return;
  list.push({ matcher: '.*', hooks: [{ type: 'command', command, timeout }] });
}

/**
 * Drop each hook whose command matches, in place, and return how many went. A group or an event goes
 * only when that leaves it empty, so a user's own hook in the same group stays.
 */
function removeMemoryHooks(hooks: Record<string, HookEntry[]>, matches: (command: string) => boolean): number {
  let removed = 0;
  for (const [type, list] of Object.entries(hooks)) {
    if (!Array.isArray(list)) continue;
    const kept = list.flatMap((entry) => {
      if (!Array.isArray(entry?.hooks)) return [entry];
      const keptHooks = entry.hooks.filter((hook) => typeof hook?.command !== 'string' || !matches(hook.command));
      if (keptHooks.length === entry.hooks.length) return [entry];
      removed += entry.hooks.length - keptHooks.length;
      return keptHooks.length > 0 ? [{ ...entry, hooks: keptHooks }] : [];
    });
    if (kept.length > 0 || list.length === 0) hooks[type] = kept;
    else delete hooks[type];
  }
  return removed;
}

function memoryHookScript(): string {
  return `#!/usr/bin/env node
const { existsSync, readFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const endpoint = process.argv[2];
const baseUrl = process.env.OVERDECK_DASHBOARD_URL || 'http://localhost:3011';
const chunks = [];
process.stdin.on('data', chunk => chunks.push(chunk));
process.stdin.on('end', () => {
  // PAN-7461: only turn. An old registration may still pass another argument; it gets no request and no output.
  if (endpoint !== 'turn') return;
  const raw = Buffer.concat(chunks).toString('utf8') || '{}';
  let input;
  try { input = JSON.parse(raw); } catch { input = {}; }
  void post('/api/memory/turn', input, 500).catch(() => {});
});
async function post(path, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(baseUrl + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}
// PAN-5754: an isolated agent sends its own token and never reads internal-token.
function authHeaders() {
  const tokenFile = process.env.OVERDECK_AGENT_TOKEN_FILE;
  if (tokenFile) {
    let token = '';
    try { token = readFileSync(tokenFile, 'utf8').trim(); } catch {}
    return { Authorization: 'Bearer ' + token };
  }
  return { 'x-overdeck-internal-token': internalToken() };
}
function internalToken() {
  const path = join(process.env.OVERDECK_HOME || join(homedir(), '.overdeck'), 'internal-token');
  if (existsSync(path)) {
    const value = readFileSync(path, 'utf8').trim();
    if (value) return value;
  }
  return process.env.OVERDECK_INTERNAL_TOKEN || '';
}
`;
}

/** Read the caveman variant a workspace was set up with. */
export async function readCavemanVariant(workspacePath: string): Promise<CavemanVariant> {
  const variantFile = join(workspacePath, '.claude', CAVEMAN_VARIANT_FILE);
  if (!existsSync(variantFile)) return 'off';
  const content = (await readFile(variantFile, 'utf-8')).trim();
  if (content === 'enabled' || content === 'disabled' || content === 'off') {
    return content;
  }
  return 'off';
}
