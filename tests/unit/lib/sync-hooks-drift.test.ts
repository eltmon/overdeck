import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const dirs = vi.hoisted(() => ({
  base: '',
  overdeck: '',
  claude: '',
  syncSources: '',
}));

vi.mock('../../../src/lib/paths.js', () => ({
  OVERDECK_HOME: dirs.overdeck,
  SKILLS_DIR: join(dirs.overdeck, 'skills'),
  COMMANDS_DIR: join(dirs.overdeck, 'commands'),
  AGENTS_DIR: join(dirs.overdeck, 'agents'),
  BIN_DIR: join(dirs.overdeck, 'bin'),
  BUILT_HOOKS_DIR: join(dirs.base, 'built-hooks'),
  CLAUDE_DIR: dirs.claude,
  SYNC_SOURCES: {
    root: dirs.syncSources,
    skills: join(dirs.syncSources, 'skills'),
    devSkills: join(dirs.syncSources, 'dev-skills'),
    agents: join(dirs.syncSources, 'agents'),
    rules: join(dirs.syncSources, 'rules'),
    hooks: join(dirs.syncSources, 'hooks'),
    gitHooks: join(dirs.syncSources, 'hooks', 'git-hooks'),
    templates: join(dirs.syncSources, 'templates'),
    traefikTemplates: join(dirs.syncSources, 'templates', 'traefik'),
    claudeMdSections: join(dirs.syncSources, 'templates', 'claude-md', 'sections'),
  },
  CACHE_AGENTS_DIR: join(dirs.overdeck, 'agent-definitions'),
  CACHE_RULES_DIR: join(dirs.overdeck, 'rules'),
  CACHE_MANIFEST: join(dirs.overdeck, '.manifest.json'),
  SYNC_TARGET: {
    skills: join(dirs.claude, 'skills'),
    commands: join(dirs.claude, 'commands'),
    agents: join(dirs.claude, 'agents'),
  },
  isDevMode: () => false,
}));

vi.mock('../../../src/lib/projects.js', () => ({
  listProjectsSync: () => [],
}));

// Imported dynamically inside each test: the paths mock captures `dirs` when the
// factory first runs, which must be after beforeAll has filled in the temp paths.
const loadSync = () => import('../../../src/lib/sync.js');

function hookSource(name: string, content: string): void {
  mkdirSync(join(dirs.syncSources, 'hooks'), { recursive: true });
  writeFileSync(join(dirs.syncSources, 'hooks', name), content, 'utf-8');
}

function deployedHook(name: string, content: string): void {
  mkdirSync(join(dirs.overdeck, 'bin'), { recursive: true });
  writeFileSync(join(dirs.overdeck, 'bin', name), content, 'utf-8');
}

describe('hook sync reports what it actually changed (PAN-3327)', () => {
  beforeAll(() => {
    dirs.base = mkdtempSync(join(tmpdir(), 'pan-hook-drift-'));
    dirs.overdeck = join(dirs.base, 'overdeck');
    dirs.claude = join(dirs.base, 'home', '.claude');
    dirs.syncSources = join(dirs.base, 'sync-sources');
  });

  beforeEach(() => {
    rmSync(join(dirs.syncSources, 'hooks'), { recursive: true, force: true });
    rmSync(join(dirs.overdeck, 'bin'), { recursive: true, force: true });
    mkdirSync(join(dirs.syncSources, 'hooks'), { recursive: true });
  });

  afterAll(() => {
    rmSync(dirs.base, { recursive: true, force: true });
  });

  it('marks a byte-identical deployed hook as current, not updated', async () => {
    const { planHooksSync } = await loadSync();
    hookSource('codex-notify-hook', '#!/bin/bash\necho same\n');
    deployedHook('codex-notify-hook', '#!/bin/bash\necho same\n');

    expect(planHooksSync()).toEqual([
      expect.objectContaining({ name: 'codex-notify-hook', status: 'current' }),
    ]);
  });

  it('marks a diverged deployed hook as updated', async () => {
    const { planHooksSync } = await loadSync();
    hookSource('codex-notify-hook', '#!/bin/bash\necho fixed\n');
    deployedHook('codex-notify-hook', '#!/bin/bash\necho stale\n');

    expect(planHooksSync()).toEqual([
      expect.objectContaining({ name: 'codex-notify-hook', status: 'updated' }),
    ]);
  });

  it('marks a hook with no deployed copy as new', async () => {
    const { planHooksSync } = await loadSync();
    hookSource('codex-notify-hook', '#!/bin/bash\necho new\n');

    expect(planHooksSync()).toEqual([
      expect.objectContaining({ name: 'codex-notify-hook', status: 'new' }),
    ]);
  });

  it('separates changed from unchanged hooks and names the source tree', async () => {
    const { syncHooks } = await loadSync();
    hookSource('codex-notify-hook', '#!/bin/bash\necho fixed\n');
    deployedHook('codex-notify-hook', '#!/bin/bash\necho stale\n');
    hookSource('agent-isolation-guard', '#!/bin/bash\necho same\n');
    deployedHook('agent-isolation-guard', '#!/bin/bash\necho same\n');
    mkdirSync(join(dirs.base, 'built-hooks'), { recursive: true });
    writeFileSync(join(dirs.base, 'built-hooks', 'statusline.cjs'), 'new');

    const result = syncHooks();

    expect(result.errors).toEqual([]);
    expect(result.synced.sort()).toEqual(['agent-isolation-guard', 'codex-notify-hook', 'statusline.cjs']);
    expect(result.changed.sort()).toEqual(['codex-notify-hook', 'statusline.cjs']);
    expect(result.unchanged).toEqual(['agent-isolation-guard']);
    expect(result.sourceRoot).toBe(join(dirs.syncSources, 'hooks'));
    // The copy still happens for every hook — the counts describe it, not gate it.
    expect(readFileSync(join(dirs.overdeck, 'bin', 'codex-notify-hook'), 'utf-8')).toBe('#!/bin/bash\necho fixed\n');
  });

  it('replaces a deployed hook atomically (PAN-6029): a held fd keeps the old bytes', async () => {
    const { syncHooks } = await loadSync();
    hookSource('codex-notify-hook', '#!/bin/bash\necho fixed\n');
    deployedHook('codex-notify-hook', '#!/bin/bash\necho stale\n');

    const targetPath = join(dirs.overdeck, 'bin', 'codex-notify-hook');
    const oldInode = statSync(targetPath).ino;
    const fd = openSync(targetPath, 'r');
    try {
      syncHooks();

      const buf = Buffer.alloc(4096);
      const bytesRead = readSync(fd, buf, 0, buf.length, 0);
      expect(buf.subarray(0, bytesRead).toString('utf-8')).toBe('#!/bin/bash\necho stale\n');
      expect(readFileSync(targetPath, 'utf-8')).toBe('#!/bin/bash\necho fixed\n');
      expect(statSync(targetPath).ino).not.toBe(oldInode);
      expect(readdirSync(join(dirs.overdeck, 'bin')).some((name) => name.includes('.tmp-'))).toBe(false);
    } finally {
      closeSync(fd);
    }
  });
});

describe('hook bundles come from the build, never from sync sources (PAN-6079)', () => {
  const builtDir = () => join(dirs.base, 'built-hooks');
  const BUNDLES = ['overdeck-hook.cjs', 'record-cost-event.js', 'semgrep-edit-hook.js', 'statusline.cjs'];

  beforeAll(() => {
    dirs.base = dirs.base || mkdtempSync(join(tmpdir(), 'pan-hook-bundles-'));
    dirs.overdeck = join(dirs.base, 'overdeck');
    dirs.claude = join(dirs.base, 'home', '.claude');
    dirs.syncSources = join(dirs.base, 'sync-sources');
  });

  beforeEach(() => {
    rmSync(join(dirs.syncSources, 'hooks'), { recursive: true, force: true });
    rmSync(join(dirs.overdeck, 'bin'), { recursive: true, force: true });
    rmSync(builtDir(), { recursive: true, force: true });
    mkdirSync(join(dirs.syncSources, 'hooks'), { recursive: true });
    mkdirSync(builtDir(), { recursive: true });
  });

  afterAll(() => {
    rmSync(dirs.base, { recursive: true, force: true });
  });

  it('copies a bundle from the built dir to the bin dir', async () => {
    const { syncHooks } = await loadSync();
    writeFileSync(join(builtDir(), 'record-cost-event.js'), '// built\n', 'utf-8');

    const result = syncHooks();

    expect(result.errors).toEqual([]);
    expect(result.synced).toContain('record-cost-event.js');
    expect(result.bundlesDir).toBe(builtDir());
    expect(readFileSync(join(dirs.overdeck, 'bin', 'record-cost-event.js'), 'utf-8')).toBe('// built\n');
    expect(result.missingBundles.sort()).toEqual(['overdeck-hook.cjs', 'semgrep-edit-hook.js', 'statusline.cjs']);
  });

  it('brings back no hook of an old checkout, and reports the plan made before the files were copied (PAN-8130)', async () => {
    const { planHooksSync, syncHooks } = await loadSync();
    hookSource('stop-hook', '#!/bin/bash\n');
    hookSource('codex-notify-hook', 'new\n');
    deployedHook('codex-notify-hook', 'old\n');
    const plan = planHooksSync();
    deployedHook('codex-notify-hook', 'new\n');

    expect(syncHooks({ plan })).toMatchObject({ synced: ['codex-notify-hook'], changed: ['codex-notify-hook'], unchanged: [] });
    expect(readdirSync(join(dirs.overdeck, 'bin'))).not.toContain('stop-hook');
  });

  it('ignores a .js file placed only in sync sources', async () => {
    const { syncHooks } = await loadSync();
    hookSource('record-cost-event.js', '// committed, stale\n');
    hookSource('codex-notify-hook', '#!/bin/bash\necho stop\n');

    const result = syncHooks();

    expect(result.synced).toEqual(['codex-notify-hook']);
    expect(readdirSync(join(dirs.overdeck, 'bin'))).not.toContain('record-cost-event.js');
  });

  it('keeps a previously synced bundle byte-identical when the built dir is empty', async () => {
    const { syncHooks } = await loadSync();
    hookSource('codex-notify-hook', '#!/bin/bash\necho stop\n');
    writeFileSync(join(builtDir(), 'record-cost-event.js'), '// built v1\n', 'utf-8');
    syncHooks();
    const deployed = join(dirs.overdeck, 'bin', 'record-cost-event.js');
    const before = readFileSync(deployed);

    rmSync(join(builtDir(), 'record-cost-event.js'));
    const result = syncHooks();

    expect(result.pruned).toEqual([]);
    expect(readFileSync(deployed).equals(before)).toBe(true);
    expect(result.missingBundles.sort()).toEqual([...BUNDLES].sort());
  });
});

