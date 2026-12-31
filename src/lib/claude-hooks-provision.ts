/**
 * Installs and registers Overdeck's Claude Code hooks without a question: for `pan sync`,
 * `pan admin hooks install`, each Claude Code launch, and the boot of the desktop app, whose users
 * never run the pan CLI (PAN-2595).
 *
 * The order keeps running sessions safe (PAN-8130): copy the files to <OVERDECK_HOME>/bin/, check
 * that the hook program is there, write ~/.claude/settings.json, and only then delete the files of
 * retired hooks. A step that fails leaves all later ones undone. An unparseable settings.json is
 * never written (PAN-1137), each write is backed up and atomic, and without a change there is none.
 *
 * Bundles come from <packageRoot>/dist/hooks/ (PAN-6079); one that is not built is skipped and its
 * deployed copy stays. Never throws, and starts no program: the server calls this.
 */

import { existsSync, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { copyFileAtomicSync } from './atomic-copy.js';
import {
  applyOverdeckHookRegistrations,
  HOOK_PROGRAM,
  HOOK_SCRIPT_NAMES,
  hookScriptSourcePath,
  isHookBundle,
  type ClaudeSettings,
} from './claude-hooks-registration.js';
import { atomicWriteJson, backupSettings, pruneBackups } from './claude-settings-file.js';
import { listCandidateCheckouts } from './legacy-tldr-cleanup.js';
import { BIN_DIR, BUILT_HOOKS_DIR, SYNC_SOURCES } from './paths.js';
import { retiredFilesIn, retireOldHooks } from './retired-hooks.js';

export interface ProvisionClaudeHooksResult {
  ok: boolean;
  /** Human-readable reason when ok=false or when provisioning was skipped. */
  reason?: string;
  /** Whether settings.json was written (false when already fully registered). */
  changed: boolean;
  binariesSynced: number;
  /** Events that got an entry or another Node. */
  registered: string[];
  /** `<event>:<file>` of the entries removed. */
  pruned: string[];
  /** Hook bundles not built in the bundles dir; skipped, deployed copies left in place (PAN-6079). */
  missingBundles: string[];
  /** Files of retired hooks deleted from the bin folder. */
  retired: string[];
  /** Why files of retired hooks are still there; the new hooks work all the same. */
  warning?: string;
}

export interface ProvisionClaudeHooksOptions {
  settingsPath?: string;
  binDir?: string;
  bundlesDir?: string;
  /** The checkouts whose `.claude` files can hold old entries. */
  listCheckouts?: () => string[];
  /** Look through the checkouts also when nothing old is left here (`pan sync`). */
  sweep?: boolean;
  /** Copy the files, but write no settings and delete nothing. */
  dryRun?: boolean;
}

export async function provisionClaudeHooks(options: ProvisionClaudeHooksOptions = {}): Promise<ProvisionClaudeHooksResult> {
  const result: ProvisionClaudeHooksResult = { ok: false, changed: false, binariesSynced: 0, registered: [], pruned: [], missingBundles: [], retired: [] };
  const failed = (reason: string): ProvisionClaudeHooksResult => ({ ...result, reason });

  // Under a test runner the default settingsPath still resolves to the
  // developer's REAL ~/.claude/settings.json while binDir follows the test's
  // temp OVERDECK_HOME — provisioning would register hook commands under a
  // per-run mkdtemp dir into the live settings file, where they outlive the
  // temp dir and fire "not found" hook errors on every matching tool call.
  // Tests that exercise provisioning pass explicit settingsPath/binDir.
  if (!options.settingsPath && process.env.VITEST) {
    return { ...failed('test runner detected with default settingsPath — skipping real ~/.claude/settings.json provisioning'), ok: true };
  }

  const settingsPath = options.settingsPath ?? join(homedir(), '.claude', 'settings.json');
  const binDir = options.binDir ?? BIN_DIR;
  const dirs = { sources: SYNC_SOURCES.hooks, bundles: options.bundlesDir ?? BUILT_HOOKS_DIR };

  try {
    if (!existsSync(dirs.sources)) return failed(`hook sources not shipped in this install (${dirs.sources})`);
    mkdirSync(binDir, { recursive: true });
    for (const name of HOOK_SCRIPT_NAMES) {
      const sourcePath = hookScriptSourcePath(name, dirs);
      if (existsSync(sourcePath)) {
        copyFileAtomicSync(sourcePath, join(binDir, name), 0o755);
        result.binariesSynced++;
      } else if (isHookBundle(name)) {
        result.missingBundles.push(name);
      } else {
        return failed(`hook script missing from install: ${sourcePath}`);
      }
    }
    if (!existsSync(join(binDir, HOOK_PROGRAM))) {
      return failed(`${HOOK_PROGRAM} is not built (${dirs.bundles}) — run npm run build`);
    }

    // A missing file is a legitimate fresh install; an unreadable one is never written (PAN-1137).
    let settings: ClaudeSettings = {};
    if (existsSync(settingsPath)) {
      try {
        settings = JSON.parse(await readFile(settingsPath, 'utf-8')) as ClaudeSettings;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return failed(`${settingsPath} is not valid JSON (${msg}) — refusing to write; fix or restore a .pan-backup first`);
      }
    }

    const { added, removed } = applyOverdeckHookRegistrations(settings, binDir);
    result.registered = added;
    result.pruned = removed;
    if (options.dryRun) return { ...result, ok: true };
    if (added.length > 0 || removed.length > 0) {
      backupSettings(settingsPath);
      atomicWriteJson(settingsPath, settings);
      pruneBackups(settingsPath);
      result.changed = true;
    }
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }

  if (options.sweep || result.pruned.length > 0 || retiredFilesIn(binDir).length > 0) {
    try {
      const checkouts = (options.listCheckouts ?? listCandidateCheckouts)();
      result.retired = retireOldHooks({ checkouts, binDir, mcpPath: join(dirname(settingsPath), 'mcp.json') }).deleted;
    } catch (err) {
      result.warning = `old hook files were left in ${binDir}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return { ...result, ok: true };
}

/**
 * Desktop installs never run `pan install`, so provision the Claude Code hook
 * bundle (auto-approve, heartbeat, cost, lifecycle) at boot (PAN-2595). Moved
 * out of main.ts to keep that file at its line ceiling (PAN-5151). Never
 * throws; logs the outcome.
 */
export async function provisionClaudeHooksForDesktopBoot(): Promise<void> {
  try {
    const result = await provisionClaudeHooks();
    if (result.missingBundles.length > 0) {
      console.warn(`[overdeck] Claude hook bundles not built in ${BUILT_HOOKS_DIR}: ${result.missingBundles.join(', ')}; left the deployed copies in place`);
    }
    if (result.warning) console.warn(`[overdeck] Claude hooks: ${result.warning}`);
    if (!result.ok) {
      console.warn(`[overdeck] Claude hook provisioning skipped: ${result.reason}`);
    } else if (result.changed) {
      console.log(`[overdeck] Claude hooks provisioned: ${result.binariesSynced} files, registered ${result.registered.length} hook(s)${result.pruned.length ? `, pruned ${result.pruned.length} stale` : ''}`);
    } else {
      console.log('[overdeck] Claude hooks already provisioned (no settings change)');
    }
  } catch (err) {
    console.warn('[overdeck] Claude hook provisioning failed:', err instanceof Error ? err.message : String(err));
  }
}
