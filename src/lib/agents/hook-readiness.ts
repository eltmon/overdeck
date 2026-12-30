import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { provisionClaudeHooks } from '../claude-hooks-provision.js';
import { isAutoApproveHookRegistered, type ClaudeSettings } from '../claude-hooks-registration.js';
import { resolvePermissionMode } from '../claude-permissions.js';
import type { ClaudePermissionMode } from '../config.js';
import { BIN_DIR } from '../paths.js';
import { logAgentLifecycle } from '../persistent-logger.js';
import { ensureJqInstalled, jqUsable } from '../prereqs/jq.js';
import type { RuntimeName } from '../runtimes/types.js';

const defaultSettingsPath = (): string => join(homedir(), '.claude', 'settings.json');

/** Get jq when it is missing, so the hooks repair themselves (PAN-8103), then register the hooks. */
async function provisionHooks(options: { settingsPath?: string; binDir?: string } = {}) {
  const jq = await ensureJqInstalled();
  if (!jqUsable(jq)) return { ok: false as const, reason: jq.message, error: jqMissingText(jq.message) };
  const result = await provisionClaudeHooks(options);
  if (result.ok) return { ...result, ok: true as const };
  const reason = result.reason ?? 'unknown reason';
  return { ok: false as const, reason, error: hooksMissingText(options.settingsPath ?? defaultSettingsPath(), reason) };
}

const jqMissingText = (reason: string): string =>
  `Claude Code cannot start yet: Overdeck could not get jq, which its hooks need (${reason}). `
  + 'Overdeck tries again by itself. Start the conversation again when Home shows that setup is done.';

const hooksMissingText = (settingsPath: string, reason: string): string =>
  `Claude Code cannot start: Overdeck could not register its hooks in ${settingsPath} (${reason}).`;

/**
 * Ensure Claude's global lifecycle hooks are registered before the process can
 * emit SessionStart. This must be awaited: provisioning after launch races the
 * one event that writes ready.json and acknowledges kickoff delivery.
 */
export async function ensureLifecycleHooksBeforeLaunch(
  agentId: string,
  harness: RuntimeName,
): Promise<void> {
  if (harness !== 'claude-code') return;

  const result = await provisionHooks();
  if (!result.ok) {
    logAgentLifecycle(agentId, `hook provisioning: failed harness=${harness} reason=${result.reason}`);
    throw new Error(result.error);
  }

  logAgentLifecycle(
    agentId,
    `hook provisioning: ready harness=${harness} changed=${result.changed} `
      + `binariesSynced=${result.binariesSynced} registered=${result.registered.length} pruned=${result.pruned.length}`,
  );
}

async function isRegisteredOnDisk(settingsPath: string, binDir: string): Promise<boolean> {
  if (!existsSync(join(binDir, 'auto-approve-hook'))) return false;
  try {
    const settings = JSON.parse(await readFile(settingsPath, 'utf-8')) as ClaudeSettings;
    return isAutoApproveHookRegistered(settings, binDir);
  } catch {
    return false;
  }
}

/**
 * Under resolved mode 'auto', make sure Overdeck's PreToolUse auto-approve
 * hook is registered before a Claude Code launch — otherwise every tool call
 * prompts on a machine nobody is watching (PAN-5151). Under 'bypass' this is
 * a no-op.
 */
export async function ensureAutoApproveHookReady(
  opts: { settingsPath?: string; binDir?: string; mode?: ClaudePermissionMode } = {},
): Promise<void> {
  const mode = opts.mode ?? resolvePermissionMode();
  if (mode !== 'auto') return;
  if (!opts.settingsPath && process.env.VITEST) return;
  const settingsPath = opts.settingsPath ?? defaultSettingsPath();
  const binDir = opts.binDir ?? BIN_DIR;
  if (await isRegisteredOnDisk(settingsPath, binDir)) return;
  const result = await provisionHooks({ settingsPath, binDir });
  if (!result.ok) throw new Error(result.error);
  if (await isRegisteredOnDisk(settingsPath, binDir)) return;
  throw new Error(hooksMissingText(settingsPath, 'the auto-approve hook is missing after the registration'));
}
