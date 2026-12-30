/**
 * Deletes the hook files that Overdeck shipped before: the TLDR hooks (PAN-4429) and the shell hooks
 * that overdeck-hook.cjs replaced (PAN-8130).
 *
 * A file that goes while a settings file still names it makes Claude Code report an error for each
 * tool call. So the order is fixed: `provisionClaudeHooks` first writes ~/.claude/settings.json
 * without the old entries, then this removes them from the `.claude` files of each checkout, which
 * setup copied there until PAN-8064, and only then the files go.
 */

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { atomicWriteJson } from './claude-settings-file.js';
import { pruneRetiredOverdeckHooks, pruneTldrMcpServer, RETIRED_SHELL_HOOKS, type HookSettings } from './retired-hooks-prune.js';

export interface RetireResult {
  /** Names of the files deleted from the bin folder. */
  deleted: string[];
  /** Settings and MCP files that lost an old entry. */
  filesUpdated: string[];
}

/** Rewrites one JSON file when `change` returns true. An unreadable file stays; Claude Code loads no hooks from it. */
function updateJson(path: string, change: (content: Record<string, unknown>) => boolean): boolean {
  if (!existsSync(path)) return false;
  let content: unknown;
  try {
    content = JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return false;
  }
  if (!content || typeof content !== 'object' || Array.isArray(content) || !change(content as Record<string, unknown>)) return false;
  atomicWriteJson(path, content);
  return true;
}

/** The retired files that `binDir` still holds. */
export function retiredFilesIn(binDir: string): string[] {
  return RETIRED_SHELL_HOOKS.filter((name) => existsSync(join(binDir, name)));
}

/**
 * Call it only after ~/.claude/settings.json lost its old entries. When an entry cannot be removed
 * from a checkout, this throws and deletes no file.
 */
export function retireOldHooks(options: { checkouts: readonly string[]; binDir: string; mcpPath: string }): RetireResult {
  const { checkouts, binDir, mcpPath } = options;
  const settings = checkouts.flatMap((checkout) => ['settings.json', 'settings.local.json'].map((name) => join(checkout, '.claude', name)));
  const servers = [mcpPath, ...checkouts.map((checkout) => join(checkout, '.claude', 'mcp.json'))];
  const filesUpdated = [
    ...settings.filter((path) => updateJson(path, (content) => pruneRetiredOverdeckHooks(content as HookSettings, binDir).length > 0)),
    ...servers.filter((path) => updateJson(path, pruneTldrMcpServer)),
  ];
  const deleted = retiredFilesIn(binDir);
  for (const name of deleted) rmSync(join(binDir, name));
  return { deleted, filesUpdated };
}
