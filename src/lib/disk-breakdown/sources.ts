/**
 * PAN-5846 WI-4: the fixed disk breakdown sources — package-manager and tool
 * caches, Overdeck's own data dirs, and the protected roots Overdeck never
 * deletes — with each source's measuring cadence (D5). Worktrees and Docker
 * are listed by `measure.ts`. Pure: paths come from injected home, env and
 * the storage modules' own root helpers.
 */
import { join } from 'node:path';

import type { ResourceActionId } from '@overdeck/contracts';

import { claudeProjectsRoot } from '../runtimes/storage/claude-code.js';
import { codexHomeDir, codexSessionsRoot } from '../runtimes/storage/codex.js';
import { piSessionsRoot, piUserAgentDir } from '../runtimes/storage/pi.js';
import { PROTECTED_REASONS } from './build.js';

const MINUTE_MS = 60_000;

/** D5: how often each kind of source is measured. The collector ticks every minute. */
export const DISK_CADENCE_MS = {
  tick: MINUTE_MS,
  docker: 5 * MINUTE_MS,
  worktree: 15 * MINUTE_MS,
  cache: 30 * MINUTE_MS,
  overdeck: 30 * MINUTE_MS,
  protected: 60 * MINUTE_MS,
  closedState: 5 * MINUTE_MS,
  tools: 60 * MINUTE_MS,
} as const;

export interface DiskSourceDefinition {
  id: string;
  kind: 'cache' | 'overdeck' | 'protected';
  label: string;
  path: string;
  candidateAction: ResourceActionId | null;
  cadenceMs: number;
  /** Protected sources only. */
  protectedReason: string | null;
}

export interface DiskSourceDeps {
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  overdeckHome: string;
  projects: ReadonlyArray<{ key: string; path: string }>;
  /** Default: the Codex storage module's `codexHomeDir()` (honors CODEX_HOME). */
  codexHome?: () => string;
  /** Default: the Pi storage module's `piUserAgentDir()`. */
  piAgentDir?: () => string;
}

function envPath(env: DiskSourceDeps['env'], name: string): string | null {
  const value = env[name]?.trim();
  return value ? value : null;
}

function xdgCache(deps: DiskSourceDeps, name: string): string {
  const xdg = envPath(deps.env, 'XDG_CACHE_HOME');
  return xdg ? join(xdg, name) : join(deps.home, '.cache', name);
}

/** D11: npm's cache root (`$npm_config_cache`, else `~/.npm`). */
export function npmCacheRoot(deps: DiskSourceDeps): string {
  return envPath(deps.env, 'npm_config_cache') ?? join(deps.home, '.npm');
}

/** D11: bun's install cache (`$BUN_INSTALL_CACHE_DIR`, else `~/.bun/install/cache`). */
export function bunCacheRoot(deps: DiskSourceDeps): string {
  return envPath(deps.env, 'BUN_INSTALL_CACHE_DIR') ?? join(deps.home, '.bun', 'install', 'cache');
}

/** D11: uv's cache (`$UV_CACHE_DIR`, else `$XDG_CACHE_HOME/uv`, else `~/.cache/uv`). */
export function uvCacheRoot(deps: DiskSourceDeps): string {
  return envPath(deps.env, 'UV_CACHE_DIR') ?? xdgCache(deps, 'uv');
}

interface ProtectedRootDefinition {
  id: string;
  label: string;
  path: string;
  reason: string;
}

/** The roots Overdeck never deletes (D12): shown with a lock, never given an action. */
export function listProtectedRoots(deps: DiskSourceDeps): ProtectedRootDefinition[] {
  const codexHome = (deps.codexHome ?? codexHomeDir)();
  const piAgentDir = (deps.piAgentDir ?? piUserAgentDir)();
  const roots: ProtectedRootDefinition[] = [
    { id: 'protected:claude-projects', label: 'Claude Code conversations', path: claudeProjectsRoot(deps.home), reason: PROTECTED_REASONS.conversations },
    { id: 'protected:codex-sessions', label: 'Codex sessions', path: codexSessionsRoot(codexHome), reason: PROTECTED_REASONS.conversations },
    { id: 'protected:pi-sessions', label: 'Pi sessions', path: piSessionsRoot(piAgentDir), reason: PROTECTED_REASONS.conversations },
    { id: 'protected:opencode', label: 'OpenCode data', path: join(deps.home, '.local', 'share', 'opencode'), reason: PROTECTED_REASONS.conversations },
    { id: 'protected:overdeck-agents', label: 'Overdeck agents', path: join(deps.overdeckHome, 'agents'), reason: PROTECTED_REASONS.overdeckAgents },
    {
      id: 'protected:restic-cache',
      label: 'restic cache',
      path: envPath(deps.env, 'RESTIC_CACHE_DIR') ?? xdgCache(deps, 'restic'),
      reason: PROTECTED_REASONS.resticCache,
    },
  ];
  for (const project of deps.projects) {
    roots.push({ id: `protected:pan:${project.key}`, label: `${project.key} .pan/`, path: join(project.path, '.pan'), reason: PROTECTED_REASONS.panDir });
  }
  return roots;
}

/** Every non-Docker, non-worktree source: caches, Overdeck data, protected roots. */
export function listDiskSources(deps: DiskSourceDeps): DiskSourceDefinition[] {
  const npm = npmCacheRoot(deps);
  const cache = (id: string, label: string, path: string, candidateAction: ResourceActionId | null = null): DiskSourceDefinition => ({
    id, kind: 'cache', label, path, candidateAction, cadenceMs: DISK_CADENCE_MS.cache, protectedReason: null,
  });
  const overdeck = (id: string, label: string, dir: string): DiskSourceDefinition => ({
    id, kind: 'overdeck', label, path: join(deps.overdeckHome, dir), candidateAction: null, cadenceMs: DISK_CADENCE_MS.overdeck, protectedReason: null,
  });
  return [
    cache('cache:npm', 'npm cache', join(npm, '_cacache'), 'reclaim-cache-npm'),
    cache('cache:npx', 'npx cache', join(npm, '_npx')),
    cache('cache:bun', 'bun cache', bunCacheRoot(deps), 'reclaim-cache-bun'),
    cache('cache:pnpm', 'pnpm store', join(deps.home, '.local', 'share', 'pnpm', 'store')),
    cache('cache:uv', 'uv cache', uvCacheRoot(deps), 'reclaim-cache-uv'),
    cache('cache:pip', 'pip cache', join(deps.home, '.cache', 'pip')),
    cache('cache:playwright', 'Playwright browsers', join(deps.home, '.cache', 'ms-playwright')),
    overdeck('overdeck:logs', 'Overdeck logs', 'logs'),
    overdeck('overdeck:deployments', 'Overdeck deployments', 'deployments'),
    overdeck('overdeck:tmp', 'Overdeck scratch (~/.overdeck/tmp)', 'tmp'),
    ...listProtectedRoots(deps).map((root): DiskSourceDefinition => ({
      id: root.id,
      kind: 'protected',
      label: root.label,
      path: root.path,
      candidateAction: null,
      cadenceMs: DISK_CADENCE_MS.protected,
      protectedReason: root.reason,
    })),
  ];
}
