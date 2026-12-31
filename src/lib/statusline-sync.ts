/**
 * PAN-8130: installs Overdeck's status line for Claude Code. The status line belongs to the user:
 * `statusLine` in ~/.claude/settings.json changes only when it is missing or is Overdeck's own.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { copyFileAtomicSync } from './atomic-copy.js';
import { atomicWriteJson, backupSettings, pruneBackups } from './claude-settings-file.js';
import { hookShellCommand, NO_HOOK_NODE, registeredNode, resolveHookNode } from './hook-node.js';
import { BIN_DIR, BUILT_HOOKS_DIR } from './paths.js';

export const STATUSLINE_BUNDLE = 'statusline.cjs';

export interface StatuslineSyncOptions {
  /** The folder of Claude Code's settings. */
  claudeDir?: string;
  binDir?: string;
  bundlesDir?: string;
  platform?: NodeJS.Platform;
}

const forwardSlashes = (path: string): string => path.replaceAll('\\', '/');

/** The bash script that Overdeck wrote into ~/.claude before; a file of the user can have the same name. */
function isOldOverdeckScript(path: string): boolean {
  try {
    return readFileSync(path, 'utf8').split('\n')[1]?.startsWith('# Claude Code status line') ?? false;
  } catch {
    return false;
  }
}

/** True for a missing status line and for one that Overdeck wrote. */
function mayReplace(statusLine: unknown, script: string, claudeDir: string): boolean {
  if (statusLine === undefined || statusLine === null) return true;
  const command = (statusLine as { command?: unknown }).command;
  if (typeof command !== 'string') return false;
  if (forwardSlashes(command).includes(forwardSlashes(script))) return true;
  const old = join(claudeDir, 'statusline-command.sh');
  return [old, '~/.claude/statusline-command.sh'].includes(command.replace(/^bash /, '').replace(/^(['"])(.*)\1$/, '$2')) && isOldOverdeckScript(old);
}

/**
 * Copies the status line to `<OVERDECK_HOME>/bin` and registers it. `synced` stays empty when the
 * program is not built. An unreadable settings file is an error and is left as it is.
 */
export function syncStatusline(options: StatuslineSyncOptions = {}): { synced: string[]; errors: string[] } {
  const claudeDir = options.claudeDir ?? join(homedir(), '.claude');
  const binDir = options.binDir ?? BIN_DIR;
  const source = join(options.bundlesDir ?? BUILT_HOOKS_DIR, STATUSLINE_BUNDLE);
  if (!existsSync(source)) return { synced: [], errors: [] };
  try {
    const script = join(binDir, STATUSLINE_BUNDLE);
    mkdirSync(binDir, { recursive: true });
    copyFileAtomicSync(source, script, 0o755);

    const settingsPath = join(claudeDir, 'settings.json');
    const settings = existsSync(settingsPath) ? (JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>) : {};
    if (!mayReplace(settings.statusLine, script, claudeDir)) return { synced: ['claude'], errors: [] };

    const present = (settings.statusLine ?? {}) as { type?: unknown; command?: unknown };
    const command = commandFor(script, present.command, options.platform ?? process.platform);
    if (present.type !== 'command' || present.command !== command) {
      settings.statusLine = { padding: 0, ...present, type: 'command', command };
      backupSettings(settingsPath);
      atomicWriteJson(settingsPath, settings);
      pruneBackups(settingsPath);
    }
    return { synced: ['claude'], errors: [] };
  } catch (error) {
    return { synced: [], errors: [`claude: ${error instanceof Error ? error.message : String(error)}`] };
  }
}

function commandFor(script: string, present: unknown, platform: NodeJS.Platform): string {
  // Claude Code runs it in Git Bash or PowerShell; both understand this form.
  if (platform === 'win32') return `node "${forwardSlashes(script)}"`;
  const node = resolveHookNode({ registered: registeredNode(present) });
  if (!node) throw new Error(NO_HOOK_NODE);
  return hookShellCommand(node, script);
}
