/**
 * Command-level regression test for `pan sync` (PAN-1201 layered model).
 *
 * `pan sync` no longer distributes through `<devroot>/.claude/`. It mirrors a
 * project's own skills/ tree from the current working directory, and renders
 * the layered context into harness CLAUDE.md files via syncContextLayers().
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// ── Module-level mocks (hoisted before imports) ────────────────────────────

const mockMirrorProjectSkills = vi.fn().mockReturnValue({ added: [], updated: [], removed: [] });
const mockCheckDevrootDeprecation = vi.fn().mockReturnValue(null);
const mockLoadConfig = vi.fn().mockReturnValue({ sync: {} });
const mockPlanSync = vi.fn().mockReturnValue({ skills: [], commands: [], agents: [], rules: [], devSkills: [] });
const emptySyncResult = { created: [], updated: [], adopted: [], skipped: [], conflicts: [], replacedVendored: [], pruned: [], keptModified: [], diffs: [] };
const mockExecuteSync = vi.fn().mockReturnValue(emptySyncResult);
const mockExecuteAgentSkillsSync = vi.fn().mockReturnValue(emptySyncResult);
const mockSyncContextLayers = vi.fn().mockReturnValue({ globalWritten: false, globalStubCreated: false, projectsWritten: [], errors: [], firstInjections: [], legacyBeadsCleanups: [] });
const mockRefreshCache = vi.fn().mockReturnValue({ skills: { copied: 0, total: 0 }, agents: { copied: 0, total: 0 }, rules: { copied: 0, total: 0 }, pruned: [], keptModified: [] });
const mockMigrateStalePersonalContent = vi.fn().mockReturnValue({ removedSymlinks: [], preservedUserContent: [] });
const mockRemoveLegacySkills070 = vi.fn().mockReturnValue([]);
const mockPlanHooksSync = vi.fn().mockReturnValue([]);
const mockSyncHooks = vi.fn().mockReturnValue({ synced: [], errors: [], pruned: [], keptModified: [], missingBundles: [], bundlesDir: '/tmp/package-root/dist/hooks' });
const mockSyncStatusline = vi.fn().mockReturnValue({ synced: [], errors: [] });
const mockListProjects = vi.fn().mockReturnValue([]);
const mockCleanupLegacyRuntimeSymlinks = vi.fn().mockReturnValue({ cleaned: [], total: 0 });
const mockMigrateSyncTargets = vi.fn().mockReturnValue({ migrated: [], skipped: [] });
const mockMigrateOverdeckToPan = vi.fn().mockReturnValue({ migrated: [], skipped: [], errors: [] });
const mockRunMultiToolSync = vi.fn().mockReturnValue([]);
const mockResolveAlsoSyncTools = vi.fn().mockReturnValue([]);
const mockEnsurePlaywrightIsolation = vi.fn().mockReturnValue(false);
const mockEnsureExcalidrawMcp = vi.fn().mockReturnValue(false);
const mockBackupBeforeSync = vi
  .fn()
  .mockReturnValue({ backup: { targets: [], timestamp: 'now', path: '' }, pruned: 0 });
const mockTightenOverdeckHome = vi.fn().mockResolvedValue({ tightened: [] });
const mockEnsureAgentIsolationEnabledExplicit = vi.fn().mockResolvedValue('present');
const mockCleanupAgentDirectories = vi.fn().mockResolvedValue({ totalOrphaned: 0, removed: [], protected: [], wouldRemove: [] });
const mockStartupSyncNeeded = vi.fn().mockReturnValue({ needed: true, reason: 'test' });
const mockProvisionClaudeHooks = vi.fn().mockResolvedValue({
  ok: true,
  changed: false,
  binariesSynced: 14,
  registered: [],
  pruned: [],
  retired: [],
});
const mockRepairWorkspaceMemoryHooks = vi.fn().mockResolvedValue([]);
const mockExecSync = vi.fn();
const mockSpinnerSucceed = vi.fn();
const mockSpinnerWarn = vi.fn();
const mockRunGh = vi.fn().mockResolvedValue({ stdout: 'OPEN\n' });

vi.mock('../../../src/lib/sync.js', () => ({
  planSync: mockPlanSync,
  executeSync: mockExecuteSync,
  syncContextLayers: mockSyncContextLayers,
  refreshCache: mockRefreshCache,
  migrateStalePersonalContent: mockMigrateStalePersonalContent,
  removeLegacySkills070: mockRemoveLegacySkills070,
  planHooksSync: mockPlanHooksSync,
  syncHooks: mockSyncHooks,
  syncStatusline: mockSyncStatusline,
  mirrorProjectSkills: mockMirrorProjectSkills,
  syncPiSettings: vi.fn(() => ({ status: 'skipped', path: '/tmp/none', reason: 'pi not on PATH' })),
  isStartupSyncNeeded: mockStartupSyncNeeded,
  writeSyncManifest: vi.fn(),
}));

vi.mock('../../../src/lib/harness-skill-sync.js', () => ({
  executeAgentSkills: mockExecuteAgentSkillsSync,
  // PAN-6196: the dry-run report path reads this; no existing test case reached it before.
  planAgentSkills: vi.fn().mockReturnValue([]),
}));

vi.mock('../../../src/lib/config.js', () => ({
  loadConfig: mockLoadConfig,
  loadConfigSync: mockLoadConfig,
  checkDevrootDeprecation: mockCheckDevrootDeprecation,
  getDashboardApiUrl: vi.fn().mockReturnValue('http://localhost:3000'),
}));

// PAN-4585: sync.ts separately loads the layered YAML config to gate the
// opt-in Semgrep install step. Mocked off so this suite stays config-free.
vi.mock('../../../src/lib/config-yaml.js', () => ({
  loadConfigSync: vi.fn().mockReturnValue({ config: { security: { semgrep: { enabled: false } } } }),
}));

vi.mock('../../../src/lib/projects.js', () => ({
  listProjectsSync: mockListProjects,
  // PAN-7445: PAN-<n> resolves to a GitHub repository, so a per-workspace lookup would reach runGh.
  loadProjectsConfigSync: () => ({ projects: { overdeck: { github_repo: 'eltmon/overdeck', issue_prefix: 'PAN' } } }),
  getIssuePrefix: (project: { issue_prefix?: string }) => project.issue_prefix,
}));

vi.mock('../../../src/lib/github-quota/run-gh.js', () => ({ runGh: mockRunGh }));

vi.mock('../../../src/lib/config-migration.js', () => ({
  cleanupLegacyRuntimeSymlinks: mockCleanupLegacyRuntimeSymlinks,
  migrateSyncTargets: mockMigrateSyncTargets,
}));

vi.mock('../../../src/lib/workspace-manager.js', () => ({
  migrateOverdeckToPan: mockMigrateOverdeckToPan,
}));

vi.mock('../../../src/lib/multi-tool-sync.js', () => ({
  runMultiToolSync: mockRunMultiToolSync,
  resolveAlsoSyncTools: mockResolveAlsoSyncTools,
}));

vi.mock('../../../src/lib/claude-mcp.js', () => ({
  ensurePlaywrightIsolation: mockEnsurePlaywrightIsolation,
  ensureExcalidrawMcp: mockEnsureExcalidrawMcp,
}));

vi.mock('../../../src/lib/backup.js', () => ({
  backupBeforeSync: mockBackupBeforeSync,
  resolveBackupKeep: () => 10,
}));

vi.mock('../../../src/lib/agent-directory-cleanup.js', () => ({
  cleanupAgentDirectories: mockCleanupAgentDirectories,
}));

vi.mock('../../../src/lib/claude-hooks-provision.js', () => ({
  provisionClaudeHooks: mockProvisionClaudeHooks,
}));

// PAN-5743: the owner-only sweep is mocked, so this test never changes a real mode.
vi.mock('../../../src/lib/caveman/workspace.js', () => ({ repairWorkspaceMemoryHooks: mockRepairWorkspaceMemoryHooks }));

vi.mock('../../../src/lib/home-permissions.js', () => ({
  tightenOverdeckHome: mockTightenOverdeckHome,
}));

// PAN-6196: the seeder is mocked — it otherwise writes /tmp/pan-sync-mirror-test-home/config.yaml.
vi.mock('../../../src/lib/agent-isolation/explicit-default.js', () => ({
  ensureAgentIsolationEnabledExplicit: mockEnsureAgentIsolationEnabledExplicit,
}));

vi.mock('../../../src/lib/paths.js', () => ({
  getOverdeckHome: () => '/tmp/pan-sync-mirror-test-home',
  SYNC_TARGET: { skills: '/tmp/skills', commands: '/tmp/commands', agents: '/tmp/agents' },
  SYNC_SOURCES: { root: '/tmp/sync-sources', gitHooks: '/tmp/git-hooks', hooks: '/tmp/hooks', skills: '/tmp/src-skills' },
  SKILLS_DIR: '/tmp/pan-skills',
  AGENT_SKILLS_DIR: '/tmp/agent-skills',
  isDevMode: vi.fn().mockReturnValue(false),
  AGENTS_DIR: '/tmp/agents',
  // PAN-3327: sync reports which tree it distributes from, so it asks whether
  // the CLI is running from a frozen `pan reload` generation. A normal package
  // root is not one.
  packageRoot: '/tmp/package-root',
  isDeploymentGenerationRoot: vi.fn().mockReturnValue(false),
}));

// PAN-6073: the agent-isolation step downloads socat and probes package managers; never here.
vi.mock('../../../src/lib/isolation-prereqs/step.js', () => ({
  installIsolationPrerequisites: vi.fn().mockResolvedValue(undefined),
  isolationPrerequisitesReady: vi.fn().mockResolvedValue(true),
}));
// PAN-8209: the fleet policy step reads the agent directory; policy-compile.test.ts and policy-table.test.ts cover it.
vi.mock('../../../src/cli/commands/fleet-playbooks-step.js', () => ({ fleetPlaybooksStep: vi.fn(async () => ({ errors: 0, warnings: 0, done: true })) }));
vi.mock('../../../src/cli/commands/fleet-policy-step.js', () => ({ fleetPolicyStep: vi.fn(async () => ({ errors: 0, warnings: 0, done: true })) }));
// PAN-6336: the browser engine step would download Chromium; no test reaches a real download.
vi.mock('../../../src/lib/browser/engine-install-step.js', () => ({ ensureBrowserEngineStep: vi.fn(async () => {}) }));

vi.mock('ora', () => ({
  default: () => ({
    start: () => ({
      text: '', succeed: mockSpinnerSucceed, fail: vi.fn(), warn: mockSpinnerWarn, stop: vi.fn(), info: vi.fn(),
    }),
  }),
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execSync: mockExecSync };
});

// ── Tests ──────────────────────────────────────────────────────────────────

describe('syncCommand — layered sync (PAN-1201)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mockMirrorProjectSkills.mockReturnValue({ added: [], updated: [], removed: [] });
    mockCheckDevrootDeprecation.mockReturnValue(null);
    mockLoadConfig.mockReturnValue({ sync: {} });
    mockListProjects.mockReturnValue([]);
    mockPlanSync.mockReturnValue({ skills: [], commands: [], agents: [], rules: [], devSkills: [] });
    mockExecuteSync.mockReturnValue(emptySyncResult);
    mockExecuteAgentSkillsSync.mockReturnValue(emptySyncResult);
    mockRefreshCache.mockReturnValue({
      skills: { copied: 0, total: 0 },
      agents: { copied: 0, total: 0 },
      rules: { copied: 0, total: 0 },
      pruned: [],
      keptModified: [],
    });
    mockSyncContextLayers.mockReturnValue({ globalWritten: false, globalStubCreated: false, projectsWritten: [], errors: [], firstInjections: [], legacyBeadsCleanups: [] });
    mockCleanupAgentDirectories.mockResolvedValue({ totalOrphaned: 0, removed: [], protected: [], wouldRemove: [] });
    mockStartupSyncNeeded.mockReturnValue({ needed: true, reason: 'test' });
    mockProvisionClaudeHooks.mockResolvedValue({
      ok: true,
      changed: false,
      binariesSynced: 14,
      registered: [],
      pruned: [], retired: [],
    });
    mockRepairWorkspaceMemoryHooks.mockResolvedValue([]);
    mockExecSync.mockReturnValue(Buffer.from(''));
  });

  it('removes the duplicate memory hook from the checkouts and says so only when a file changed (PAN-7461)', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { syncCommand } = await import('../../../src/cli/commands/sync.js');
    const printed = () => consoleSpy.mock.calls.filter((call) => String(call[0]).includes('duplicate memory hook'));

    await syncCommand({});
    expect(mockRepairWorkspaceMemoryHooks).toHaveBeenCalledWith([]);
    expect(printed()).toHaveLength(0);

    mockRepairWorkspaceMemoryHooks.mockResolvedValue(['/a/.claude/settings.json', '/b/.claude/settings.json']);
    await syncCommand({});
    expect(String(printed()[0]![0])).toContain('Removed the duplicate memory hook from 2 settings file(s)');
    consoleSpy.mockRestore();
  });

  it('mirrors project skills from the current working directory', async () => {
    const { syncCommand } = await import('../../../src/cli/commands/sync.js');
    await syncCommand({});
    expect(mockMirrorProjectSkills).toHaveBeenCalledWith(process.cwd());
  });

  it('renders the layered context into harness CLAUDE.md files', async () => {
    const { syncCommand } = await import('../../../src/cli/commands/sync.js');
    await syncCommand({});
    expect(mockSyncContextLayers).toHaveBeenCalledTimes(1);
  });

  it('repairs Claude hook registrations as part of an explicit sync', async () => {
    const { syncCommand } = await import('../../../src/cli/commands/sync.js');
    await syncCommand({});

    expect(mockProvisionClaudeHooks).toHaveBeenCalledTimes(1);
  });

  it('moves the settings to the new hooks before syncHooks deletes a file, and keeps the old files when that failed (PAN-8130)', async () => {
    const { syncCommand } = await import('../../../src/cli/commands/sync.js');
    await syncCommand({});
    expect(mockProvisionClaudeHooks.mock.invocationCallOrder[0]).toBeLessThan(mockSyncHooks.mock.invocationCallOrder[0]!);
    expect(mockSyncHooks).toHaveBeenLastCalledWith(expect.objectContaining({ keep: [] }));

    mockProvisionClaudeHooks.mockResolvedValueOnce({ ok: false, reason: 'no', changed: false, registered: [], retired: [] });
    await syncCommand({});
    expect(mockSyncHooks).toHaveBeenLastCalledWith(expect.objectContaining({ keep: expect.arrayContaining(['stop-hook', 'pan-hook-lib.sh']) }));
  });

  it('prints the devroot deprecation warning when sync.devroot is still set', async () => {
    mockCheckDevrootDeprecation.mockReturnValue('[WARN] sync.devroot is deprecated');
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { syncCommand } = await import('../../../src/cli/commands/sync.js');
    await syncCommand({});

    const warned = consoleSpy.mock.calls.some(
      ([msg]) => typeof msg === 'string' && msg.includes('sync.devroot is deprecated'),
    );
    expect(warned).toBe(true);
    consoleSpy.mockRestore();
  });

  it('logs skill mirror results when files are added or updated', async () => {
    mockMirrorProjectSkills.mockReturnValue({ added: ['new-skill'], updated: ['existing-skill'], removed: [] });
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { syncCommand } = await import('../../../src/cli/commands/sync.js');
    await syncCommand({});

    const mirrorLog = consoleSpy.mock.calls.find(
      ([msg]) => typeof msg === 'string' && msg.includes('Skills mirror'),
    );
    expect(mirrorLog).toBeDefined();
    expect(mirrorLog![0]).toContain('1 added');
    expect(mirrorLog![0]).toContain('1 updated');
    consoleSpy.mockRestore();
  });

  it('does not log a skill mirror line when there are no changes', async () => {
    mockMirrorProjectSkills.mockReturnValue({ added: [], updated: [], removed: [] });
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { syncCommand } = await import('../../../src/cli/commands/sync.js');
    await syncCommand({});

    const mirrorLog = consoleSpy.mock.calls.find(
      ([msg]) => typeof msg === 'string' && msg.includes('Skills mirror'),
    );
    expect(mirrorLog).toBeUndefined();
    consoleSpy.mockRestore();
  });

  it('reports stale pruning counts in cache and distribution summaries', async () => {
    mockRefreshCache.mockReturnValue({
      skills: { copied: 0, total: 0 },
      agents: { copied: 0, total: 0 },
      rules: { copied: 0, total: 0 },
      pruned: ['skills/old/SKILL.md'],
      keptModified: [],
    });
    mockExecuteSync.mockReturnValue({ ...emptySyncResult, pruned: ['skills/old/SKILL.md'] });
    mockExecuteAgentSkillsSync.mockReturnValue({
      ...emptySyncResult,
      pruned: ['skills/old-agent/SKILL.md'],
    });

    const { syncCommand } = await import('../../../src/cli/commands/sync.js');
    await syncCommand({});

    expect(mockSpinnerSucceed.mock.calls.some(
      ([message]) => typeof message === 'string'
        && message.includes('Cache refreshed')
        && message.includes('pruned 1 stale'),
    )).toBe(true);
    expect(mockSpinnerSucceed.mock.calls.some(
      ([message]) => typeof message === 'string'
        && message.includes('Synced 0 Claude items')
        && message.includes('pruned 2 stale'),
    )).toBe(true);
  });

  it('lists user-modified stale files kept during distribution', async () => {
    mockExecuteSync.mockReturnValue({
      ...emptySyncResult,
      keptModified: ['skills/custom/SKILL.md'],
    });
    mockExecuteAgentSkillsSync.mockReturnValue({
      ...emptySyncResult,
      keptModified: ['skills/agent-custom/SKILL.md'],
    });
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { syncCommand } = await import('../../../src/cli/commands/sync.js');
    await syncCommand({});

    const output = consoleSpy.mock.calls.flatMap((args) => args).join('\n');
    expect(output).toContain('Kept user-modified stale file(s):');
    expect(output).toContain('skills/custom/SKILL.md');
    expect(output).toContain('~/.agents/skills/agent-custom/SKILL.md');
    consoleSpy.mockRestore();
  });

  it('reports replaced locally edited files in vendored skills', async () => {
    mockExecuteAgentSkillsSync.mockReturnValue({
      ...emptySyncResult,
      replacedVendored: ['okf/SKILL.md'],
    });
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { syncCommand } = await import('../../../src/cli/commands/sync.js');
    await syncCommand({});

    const output = consoleSpy.mock.calls.flatMap((args) => args).join('\n');
    expect(output).toContain('Replaced locally edited file(s) in vendored skills');
    expect(output).toContain('~/.agents/skills/okf/SKILL.md');
    consoleSpy.mockRestore();
  });

  it('skips execution under --if-changed when startup sync inputs are unchanged', async () => {
    mockStartupSyncNeeded.mockReturnValue({ needed: false, reason: 'inputs unchanged' });
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { syncCommand } = await import('../../../src/cli/commands/sync.js');
    await syncCommand({ ifChanged: true });

    expect(mockStartupSyncNeeded).toHaveBeenCalledTimes(1);
    expect(mockRefreshCache).not.toHaveBeenCalled();
    expect(mockMirrorProjectSkills).not.toHaveBeenCalled();
    expect(consoleSpy.mock.calls.some(
      ([msg]) => typeof msg === 'string' && msg.includes('[sync] skipped'),
    )).toBe(true);
    consoleSpy.mockRestore();
  });

  it('still executes a full sync by default when inputs are unchanged', async () => {
    mockStartupSyncNeeded.mockReturnValue({ needed: false, reason: 'inputs unchanged' });

    const { syncCommand } = await import('../../../src/cli/commands/sync.js');
    await syncCommand({});

    expect(mockStartupSyncNeeded).not.toHaveBeenCalled();
    expect(mockRefreshCache).toHaveBeenCalledTimes(1);
    expect(mockMirrorProjectSkills).toHaveBeenCalledWith(process.cwd());
  });

  it('PAN-8209: records the inputs only when the ownership table is written, so the next start tries again', async () => {
    const { writeSyncManifest } = await import('../../../src/lib/sync.js');
    const { fleetPolicyStep } = await import('../../../src/cli/commands/fleet-policy-step.js');
    const { syncCommand } = await import('../../../src/cli/commands/sync.js');
    vi.mocked(writeSyncManifest).mockClear();
    vi.mocked(fleetPolicyStep).mockResolvedValueOnce({ errors: 0, warnings: 0, done: false });
    await syncCommand({});
    expect(writeSyncManifest).not.toHaveBeenCalled();
    await syncCommand({});
    expect(writeSyncManifest).toHaveBeenCalledTimes(1);
  });

  it('PAN-5743: makes the Overdeck home owner-only on every sync', async () => {
    const { syncCommand } = await import('../../../src/cli/commands/sync.js');
    mockTightenOverdeckHome.mockClear();
    await syncCommand({});
    expect(mockTightenOverdeckHome).toHaveBeenCalledWith('/tmp/pan-sync-mirror-test-home');
  });

  it('PAN-6196: runs the agents.isolation.enabled seeder on a normal sync', async () => {
    const { syncCommand } = await import('../../../src/cli/commands/sync.js');
    mockEnsureAgentIsolationEnabledExplicit.mockClear();
    await syncCommand({});
    expect(mockEnsureAgentIsolationEnabledExplicit).toHaveBeenCalledTimes(1);
  });

  it('PAN-6196: skips the agents.isolation.enabled seeder on a dry run', async () => {
    const { syncCommand } = await import('../../../src/cli/commands/sync.js');
    mockEnsureAgentIsolationEnabledExplicit.mockClear();
    await syncCommand({ dryRun: true });
    expect(mockEnsureAgentIsolationEnabledExplicit).not.toHaveBeenCalled();
  });

  it('PAN-7445: a sync with 30 workspaces starts no gh', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pan-sync-workspaces-'));
    for (let n = 1; n <= 30; n++) {
      mkdirSync(join(root, 'workspaces', `feature-pan-${n}`), { recursive: true });
    }
    mockListProjects.mockReturnValue([{ key: 'overdeck', config: { name: 'overdeck', path: root } }]);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const { syncCommand } = await import('../../../src/cli/commands/sync.js');
      await syncCommand({});

      expect(mockRunGh).not.toHaveBeenCalled();
      expect(mockExecSync.mock.calls.map(([command]) => command)).not.toContain('which gh');
      const output = [logSpy, warnSpy, mockSpinnerSucceed, mockSpinnerWarn]
        .flatMap((spy) => spy.mock.calls.flat())
        .join('\n');
      expect(output).not.toContain('xBRIEF');
      expect(output).not.toContain('pan scope approve');
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
