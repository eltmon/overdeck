/**
 * Non-interactive Claude Code hook provisioning for machines that never run
 * the pan CLI — the desktop app (PAN-2595).
 *
 * Mirrors what `pan admin hooks install` does, minus everything interactive:
 * copy the shell hook scripts from sync-sources/hooks/ and the tsdown hook
 * bundles from <packageRoot>/dist/hooks/ (PAN-6079; a bundle that is not built
 * is skipped and its deployed copy left in place) into ~/.overdeck/bin/, then
 * delta-register them in ~/.claude/settings.json via the shared table
 * (src/lib/claude-hooks-registration.ts). Safe-settings guarantees hold
 * (PAN-1137): an unparseable settings.json is never overwritten — we skip
 * with a reason instead of process.exit — and every write is backed up and
 * atomic. Idempotent: a machine with everything registered results in no
 * write at all.
 *
 * Never throws; returns a result the caller can log. Runs async probes only
 * (no execSync — this is server-boot-reachable code).
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { copyFileAtomicSync } from './atomic-copy.js';
import {
  applyOverdeckHookRegistrations,
  HOOK_SCRIPT_NAMES,
  hookScriptSourcePath,
  isHookBundle,
  type ClaudeSettings,
} from './claude-hooks-registration.js';
import { atomicWriteJson, backupSettings, pruneBackups } from './claude-settings-file.js';
import { BIN_DIR, BUILT_HOOKS_DIR, SYNC_SOURCES } from './paths.js';

const execFileAsync = promisify(execFile);

export interface ProvisionClaudeHooksResult {
  ok: boolean;
  /** Human-readable reason when ok=false or when provisioning was skipped. */
  reason?: string;
  /** Whether settings.json was written (false when already fully registered). */
  changed: boolean;
  binariesSynced: number;
  registered: string[];
  pruned: string[];
  /** Hook bundles not built in the bundles dir; skipped, deployed copies left in place (PAN-6079). */
  missingBundles: string[];
}

async function commandAvailable(cmd: string, args: string[]): Promise<boolean> {
  try {
    await execFileAsync(cmd, args, { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

export async function provisionClaudeHooks(
  options: { settingsPath?: string; binDir?: string; bundlesDir?: string } = {},
): Promise<ProvisionClaudeHooksResult> {
  const none: Omit<ProvisionClaudeHooksResult, 'ok' | 'reason'> = {
    changed: false,
    binariesSynced: 0,
    registered: [],
    pruned: [],
    missingBundles: [],
  };

  // Under a test runner the default settingsPath still resolves to the
  // developer's REAL ~/.claude/settings.json while binDir follows the test's
  // temp OVERDECK_HOME — provisioning would register hook commands under a
  // per-run mkdtemp dir into the live settings file, where they outlive the
  // temp dir and fire "not found" hook errors on every matching tool call
  // (observed: dozens of /tmp/pan-agent-role-* linear-mcp-auth-hook entries
  // accumulated by agent-state-role.test.ts runs reaching the spawn path).
  // Tests that exercise provisioning pass explicit settingsPath/binDir.
  if (!options.settingsPath && process.env.VITEST) {
    return {
      ok: true,
      reason: 'test runner detected with default settingsPath — skipping real ~/.claude/settings.json provisioning',
      ...none,
    };
  }

  const settingsPath = options.settingsPath ?? join(homedir(), '.claude', 'settings.json');
  const binDir = options.binDir ?? BIN_DIR;

  try {
    if (!existsSync(SYNC_SOURCES.hooks)) {
      return { ok: false, reason: `hook sources not shipped in this install (${SYNC_SOURCES.hooks})`, ...none };
    }
    // The hook scripts are jq-dependent bash; without jq they fail silently on
    // every tool call. Skip and let the setup checklist surface the gap.
    if (!(await commandAvailable('jq', ['--version']))) {
      return { ok: false, reason: 'jq is not installed — hooks require it (see the setup checklist)', ...none };
    }

    // Copy the explicit script list (NOT syncHooksSync — its extension filter
    // skips pan-hook-lib.sh, the shared library every hook sources).
    mkdirSync(binDir, { recursive: true });
    let binariesSynced = 0;
    const missingBundles: string[] = [];
    const dirs = { sources: SYNC_SOURCES.hooks, bundles: options.bundlesDir ?? BUILT_HOOKS_DIR };
    for (const scriptName of HOOK_SCRIPT_NAMES) {
      const sourcePath = hookScriptSourcePath(scriptName, dirs);
      if (!existsSync(sourcePath) && isHookBundle(scriptName)) {
        missingBundles.push(scriptName);
        continue;
      }
      if (!existsSync(sourcePath)) {
        return { ok: false, reason: `hook script missing from install: ${sourcePath}`, ...none };
      }
      copyFileAtomicSync(sourcePath, join(binDir, scriptName), 0o755);
      binariesSynced++;
    }

    // Read settings ourselves: parse failure means SKIP, never overwrite
    // (PAN-1137). A missing file is a legitimate fresh install.
    let settings: ClaudeSettings = {};
    if (existsSync(settingsPath)) {
      try {
        settings = JSON.parse(await readFile(settingsPath, 'utf-8')) as ClaudeSettings;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          reason: `${settingsPath} is not valid JSON (${msg}) — refusing to write; fix or restore a .pan-backup first`,
          ...none,
          binariesSynced,
          missingBundles,
        };
      }
    }

    const { added, removed } = applyOverdeckHookRegistrations(settings, binDir);

    if (added.length === 0 && removed.length === 0) {
      return { ok: true, changed: false, binariesSynced, registered: [], pruned: [], missingBundles };
    }

    backupSettings(settingsPath);
    atomicWriteJson(settingsPath, settings);
    pruneBackups(settingsPath);
    return { ok: true, changed: true, binariesSynced, registered: added, pruned: removed, missingBundles };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: msg, ...none };
  }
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
    if (!result.ok) {
      console.warn(`[overdeck] Claude hook provisioning skipped: ${result.reason}`);
    } else if (result.changed) {
      console.log(`[overdeck] Claude hooks provisioned: ${result.binariesSynced} scripts, registered ${result.registered.length} hook(s)${result.pruned.length ? `, pruned ${result.pruned.length} stale` : ''}`);
    } else {
      console.log('[overdeck] Claude hooks already provisioned (no settings change)');
    }
  } catch (err) {
    console.warn('[overdeck] Claude hook provisioning failed:', err instanceof Error ? err.message : String(err));
  }
}
