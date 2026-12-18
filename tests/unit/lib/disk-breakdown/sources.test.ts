import { describe, expect, it, vi } from 'vitest';

import { PROTECTED_REASONS } from '../../../../src/lib/disk-breakdown/build.js';
import { DISK_CADENCE_MS, listDiskSources, listProtectedRoots, type DiskSourceDeps } from '../../../../src/lib/disk-breakdown/sources.js';

/** PAN-5846 WI-4: the fixed disk sources and protected roots, with env overrides. No real home is read. */

function deps(overrides: Partial<DiskSourceDeps> = {}): DiskSourceDeps {
  return {
    home: '/home/u',
    env: {},
    overdeckHome: '/home/u/.overdeck',
    projects: [
      { key: 'overdeck', path: '/home/u/Projects/overdeck' },
      { key: 'myn', path: '/home/u/Projects/myn' },
    ],
    codexHome: () => '/home/u/.codex',
    piAgentDir: () => '/home/u/.pi/agent',
    ...overrides,
  };
}

function pathOf(id: string, source = deps()): string {
  const found = listDiskSources(source).find((candidate) => candidate.id === id);
  if (!found) throw new Error(`no source ${id}`);
  return found.path;
}

describe('listProtectedRoots', () => {
  it('lists the conversation, agent and backup roots plus one .pan root per project', () => {
    expect(listProtectedRoots(deps())).toEqual([
      { id: 'protected:claude-projects', label: 'Claude Code conversations', path: '/home/u/.claude/projects', reason: PROTECTED_REASONS.conversations },
      { id: 'protected:codex-sessions', label: 'Codex sessions', path: '/home/u/.codex/sessions', reason: PROTECTED_REASONS.conversations },
      { id: 'protected:pi-sessions', label: 'Pi sessions', path: '/home/u/.pi/agent/sessions', reason: PROTECTED_REASONS.conversations },
      { id: 'protected:opencode', label: 'OpenCode data', path: '/home/u/.local/share/opencode', reason: PROTECTED_REASONS.conversations },
      { id: 'protected:overdeck-agents', label: 'Overdeck agents', path: '/home/u/.overdeck/agents', reason: PROTECTED_REASONS.overdeckAgents },
      { id: 'protected:restic-cache', label: 'restic cache', path: '/home/u/.cache/restic', reason: PROTECTED_REASONS.resticCache },
      { id: 'protected:pan:overdeck', label: 'overdeck .pan/', path: '/home/u/Projects/overdeck/.pan', reason: PROTECTED_REASONS.panDir },
      { id: 'protected:pan:myn', label: 'myn .pan/', path: '/home/u/Projects/myn/.pan', reason: PROTECTED_REASONS.panDir },
    ]);
  });

  it('follows the Codex storage module, which honors CODEX_HOME, when no codexHome is injected', () => {
    vi.stubEnv('CODEX_HOME', '/srv/codex');
    try {
      const roots = listProtectedRoots(deps({ codexHome: undefined }));
      expect(roots.find((root) => root.id === 'protected:codex-sessions')?.path).toBe('/srv/codex/sessions');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('takes the restic cache from RESTIC_CACHE_DIR, then XDG_CACHE_HOME', () => {
    const restic = (env: Record<string, string>) => listProtectedRoots(deps({ env })).find((root) => root.id === 'protected:restic-cache')?.path;
    expect(restic({ RESTIC_CACHE_DIR: '/r' })).toBe('/r');
    expect(restic({ XDG_CACHE_HOME: '/xdg' })).toBe('/xdg/restic');
  });
});

describe('listDiskSources', () => {
  it('lists caches with their reclaim candidates, Overdeck data and the protected roots', () => {
    const sources = listDiskSources(deps());
    expect(sources.filter((source) => source.kind === 'cache').map((source) => [source.id, source.path, source.candidateAction])).toEqual([
      ['cache:npm', '/home/u/.npm/_cacache', 'reclaim-cache-npm'],
      ['cache:npx', '/home/u/.npm/_npx', null],
      ['cache:bun', '/home/u/.bun/install/cache', 'reclaim-cache-bun'],
      ['cache:pnpm', '/home/u/.local/share/pnpm/store', null],
      ['cache:uv', '/home/u/.cache/uv', 'reclaim-cache-uv'],
      ['cache:pip', '/home/u/.cache/pip', null],
      ['cache:playwright', '/home/u/.cache/ms-playwright', null],
    ]);
    expect(sources.filter((source) => source.kind === 'overdeck').map((source) => [source.id, source.label, source.path])).toEqual([
      ['overdeck:logs', 'Overdeck logs', '/home/u/.overdeck/logs'],
      ['overdeck:deployments', 'Overdeck deployments', '/home/u/.overdeck/deployments'],
      ['overdeck:tmp', 'Overdeck scratch (~/.overdeck/tmp)', '/home/u/.overdeck/tmp'],
    ]);
    const protectedSources = sources.filter((source) => source.kind === 'protected');
    expect(protectedSources.map((source) => source.id)).toContain('protected:pan:myn');
    expect(protectedSources.every((source) => source.candidateAction === null && source.protectedReason !== null)).toBe(true);
  });

  it('gives each kind its D5 cadence', () => {
    const cadence = (id: string) => listDiskSources(deps()).find((source) => source.id === id)?.cadenceMs;
    expect(cadence('cache:bun')).toBe(DISK_CADENCE_MS.cache);
    expect(cadence('overdeck:logs')).toBe(DISK_CADENCE_MS.overdeck);
    expect(cadence('protected:claude-projects')).toBe(DISK_CADENCE_MS.protected);
    expect([DISK_CADENCE_MS.docker, DISK_CADENCE_MS.worktree, DISK_CADENCE_MS.cache, DISK_CADENCE_MS.protected])
      .toEqual([300_000, 1_800_000, 1_800_000, 3_600_000]);
  });

  it('follows UV_CACHE_DIR, then XDG_CACHE_HOME, for the uv cache', () => {
    expect(pathOf('cache:uv', deps({ env: { UV_CACHE_DIR: '/fast/uv' } }))).toBe('/fast/uv');
    expect(pathOf('cache:uv', deps({ env: { XDG_CACHE_HOME: '/xdg' } }))).toBe('/xdg/uv');
  });

  it('follows npm_config_cache and BUN_INSTALL_CACHE_DIR', () => {
    const env = { npm_config_cache: '/n', BUN_INSTALL_CACHE_DIR: '/b' };
    expect(pathOf('cache:npm', deps({ env }))).toBe('/n/_cacache');
    expect(pathOf('cache:npx', deps({ env }))).toBe('/n/_npx');
    expect(pathOf('cache:bun', deps({ env }))).toBe('/b');
  });
});
