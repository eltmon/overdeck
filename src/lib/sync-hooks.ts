/**
 * Distribution of hook scripts from `sync-sources/hooks/` to `~/.overdeck/bin/`.
 *
 * This is how a merged change to agent behavior actually reaches running
 * agents, so the plan reports per-file drift rather than assuming every copy
 * is an update: in PAN-3327 the CLI resolved into a frozen `pan reload`
 * generation, copied that snapshot's hooks over the identical stale files
 * already deployed, and reported success. The tree being distributed is chosen
 * by `resolveSyncSourcesRoot()` in `paths.ts`; the counts here say what moved.
 *
 * The tsdown hook bundles (`HOOK_BUNDLE_NAMES`) are build output, so they come
 * from `BUILT_HOOKS_DIR` (`<packageRoot>/dist/hooks/`), never from sync sources
 * (PAN-6079). A bundle that is not built is reported in `missingBundles` and its
 * deployed copy is never pruned: an unbuilt checkout must not delete the live
 * cost hook.
 */
import { existsSync, mkdirSync } from 'fs';
import { join } from 'path';

import { copyFileAtomicSync } from './atomic-copy.js';
import {
  hashFile,
  pruneStaleManifestEntries,
  readManifest,
  setManifestEntry,
  writeManifest,
} from './manifest.js';
import { HOOK_BUNDLE_NAMES, HOOK_SCRIPT_NAMES, hookScriptSourcePath } from './claude-hooks-registration.js';
import { BIN_DIR, BUILT_HOOKS_DIR, SYNC_SOURCES } from './paths.js';

/**
 * Hook item for sync planning
 */
export interface HookItem {
  name: string;
  sourcePath: string;
  targetPath: string;
  status: 'new' | 'updated' | 'current';
}

export interface HooksSyncResult {
  synced: string[];
  errors: string[];
  /** Hooks whose deployed copy differed from the source and was replaced. */
  changed: string[];
  /** Hooks that were already byte-identical on disk. */
  unchanged: string[];
  /** The tree the hooks were distributed from, for operator-facing output. */
  sourceRoot: string;
  /** Previously synced hooks whose source was deleted, removed from the bin dir. */
  pruned: string[];
  /** Previously synced hooks whose source was deleted but were edited on disk; kept. */
  keptModified: string[];
  /** The directory the hook bundles were copied from (PAN-6079). */
  bundlesDir: string;
  /** Hook bundles not built in `bundlesDir`; their deployed copies were left in place. */
  missingBundles: string[];
}

/** The hook bundles with no file in `bundlesDir` (PAN-6079). */
export function missingHookBundles(bundlesDir: string = BUILT_HOOKS_DIR): string[] {
  return HOOK_BUNDLE_NAMES.filter((name) => !existsSync(join(bundlesDir, name)));
}

function planHookItem(name: string, sourcePath: string): HookItem {
  const targetPath = join(BIN_DIR, name);
  let status: HookItem['status'] = 'new';
  if (existsSync(targetPath)) {
    status = hashFile(sourcePath) === hashFile(targetPath) ? 'current' : 'updated';
  }
  return { name, sourcePath, targetPath, status };
}

/**
 * Records which files in ~/.overdeck/bin/ `syncHooks()` wrote (PAN-3881), so a
 * hook deleted from `sync-sources/hooks/` is removed on the next sync without
 * ever touching a file sync did not write.
 */
function hooksManifestPath(): string {
  return join(BIN_DIR, '.overdeck-manifest.json');
}

/**
 * Plan hooks sync (checks what would be updated)
 */
export function planHooksSync(bundlesDir: string = BUILT_HOOKS_DIR): HookItem[] {
  // By the list, not by what the folder holds: a checkout from before PAN-8130 must not bring its
  // shell hooks back.
  return HOOK_SCRIPT_NAMES
    .map((name) => ({ name, sourcePath: hookScriptSourcePath(name, { sources: SYNC_SOURCES.hooks, bundles: bundlesDir }) }))
    .filter(({ sourcePath }) => existsSync(sourcePath))
    .map(({ name, sourcePath }) => planHookItem(name, sourcePath));
}

/**
 * Sync hooks (copy scripts to ~/.overdeck/bin/)
 *
 * `plan` is the drift to report; `pan sync` makes it before `provisionClaudeHooks` copies the same
 * files. `keep` names files that stay although their source is gone: the old hooks, as long as the
 * settings could not be moved to the new ones (PAN-8130).
 */
export function syncHooks(options: { plan?: HookItem[]; keep?: readonly string[] } = {}): HooksSyncResult {
  const bundlesDir = BUILT_HOOKS_DIR;
  const result: HooksSyncResult = {
    synced: [],
    errors: [],
    changed: [],
    unchanged: [],
    sourceRoot: SYNC_SOURCES.hooks,
    pruned: [],
    keptModified: [],
    bundlesDir,
    missingBundles: missingHookBundles(bundlesDir),
  };

  // Ensure bin directory exists
  mkdirSync(BIN_DIR, { recursive: true });

  const manifestPath = hooksManifestPath();
  const manifest = readManifest(manifestPath);
  const plan = options.plan ?? planHooksSync(bundlesDir);

  for (const hook of plan) {
    try {
      copyFileAtomicSync(hook.sourcePath, hook.targetPath, 0o755);
      setManifestEntry(manifest, hook.name, hashFile(hook.targetPath), 'overdeck');
      result.synced.push(hook.name);
      if (hook.status === 'current') result.unchanged.push(hook.name);
      else result.changed.push(hook.name);
    } catch (error) {
      result.errors.push(`${hook.name}: ${error}`);
    }
  }

  // Remove hooks this sync wrote earlier whose source is gone. Only manifest
  // entries are candidates, and a copy edited since it was written is kept.
  // An unreadable sources dir yields an empty plan; never treat that as
  // "every hook was deleted". A bundle is never pruned: one missing from the
  // build means "not built", not "deleted" (PAN-6079).
  if (existsSync(SYNC_SOURCES.hooks)) {
    try {
      const keep = new Set([...plan.map((hook) => hook.name), ...HOOK_BUNDLE_NAMES, ...(options.keep ?? [])]);
      const prune = pruneStaleManifestEntries(BIN_DIR, manifest, keep);
      result.pruned.push(...prune.pruned);
      result.keptModified.push(...prune.keptModified);
    } catch (error) {
      result.errors.push(`prune: ${error}`);
    }
  }

  try {
    writeManifest(manifestPath, manifest);
  } catch (error) {
    result.errors.push(`manifest: ${error}`);
  }

  return result;
}
