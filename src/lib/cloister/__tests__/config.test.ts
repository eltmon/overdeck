import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../paths.js', () => ({
  OVERDECK_HOME: '/tmp/test-overdeck',
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    existsSync: vi.fn((path: string) => String(path) !== '/tmp/test-overdeck/cloister.toml'),
    mkdirSync: vi.fn(),
    readFileSync: vi.fn(),
    statSync: vi.fn(),
    writeFileSync: vi.fn(),
  };
});

import { existsSync, readFileSync, statSync, writeFileSync } from 'fs';
import {
  __setCloisterConfigCacheEnabledForTests,
  clearCloisterConfigCache,
  DEFAULT_CLOISTER_CONFIG,
  loadCloisterConfigSync,
  saveCloisterConfigSync,
} from '../config.js';

const mockedExistsSync = vi.mocked(existsSync);
const mockedReadFileSync = vi.mocked(readFileSync);
const mockedWriteFileSync = vi.mocked(writeFileSync);
const mockedStatSync = vi.mocked(statSync);

describe('loadCloisterConfig', () => {
  afterEach(() => {
    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => String(path) !== '/tmp/test-overdeck/cloister.toml');
    mockedReadFileSync.mockReset();
    mockedWriteFileSync.mockReset();
  });

  it('defines close-out defaults removing the workspace, keeping the branch, with inert auto keys', () => {
    expect(DEFAULT_CLOISTER_CONFIG.close_out).toEqual({
      remove_workspace: true,
      delete_feature_branch: false,
      // auto / auto_delay_minutes are inert since PAN-3917; kept only so existing files parse.
      auto: true,
      auto_delay_minutes: 60,
    });
  });

  it('defines stuck-remediation defaults', () => {
    expect(DEFAULT_CLOISTER_CONFIG.stuck_remediation).toEqual({
      enabled: true,
      stage1_minutes: 20,
      stage2_minutes: 45,
      stage3_minutes: 90,
      flywheel_stage1_minutes: 20,
      flywheel_stage2_minutes: 24,
      flywheel_stage3_minutes: 28,
    });
  });

  it('defines orphan-proposed reconciler defaults', () => {
    expect(DEFAULT_CLOISTER_CONFIG.orphanProposedReconciler).toEqual({
      enabled: true,
      minAttemptIntervalMs: 5 * 60 * 1000,
    });
  });

  it('loads stuck-remediation defaults when the config file has no block', () => {
    const config = loadCloisterConfigSync();

    expect(config.stuck_remediation).toEqual({
      enabled: true,
      stage1_minutes: 20,
      stage2_minutes: 45,
      stage3_minutes: 90,
      flywheel_stage1_minutes: 20,
      flywheel_stage2_minutes: 24,
      flywheel_stage3_minutes: 28,
    });
  });

  it('deep-merges a partial stuck-remediation block', () => {
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockReturnValue('[stuck_remediation]\nstage1_minutes = 10\n');

    const config = loadCloisterConfigSync();

    expect(config.stuck_remediation).toEqual({
      enabled: true,
      stage1_minutes: 10,
      stage2_minutes: 45,
      stage3_minutes: 90,
      flywheel_stage1_minutes: 20,
      flywheel_stage2_minutes: 24,
      flywheel_stage3_minutes: 28,
    });
  });

  it('deep-merges a partial flywheel stuck-remediation override', () => {
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockReturnValue('[stuck_remediation]\nflywheel_stage3_minutes = 30\n');

    const config = loadCloisterConfigSync();

    expect(config.stuck_remediation).toEqual({
      enabled: true,
      stage1_minutes: 20,
      stage2_minutes: 45,
      stage3_minutes: 90,
      flywheel_stage1_minutes: 20,
      flywheel_stage2_minutes: 24,
      flywheel_stage3_minutes: 30,
    });
  });

  it('loads a cloister.toml that still carries the retired specialists.review_agents list', () => {
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockReturnValue([
      '[specialists.review_agent]',
      'enabled = false',
      'auto_wake = false',
      '',
      '[[specialists.review_agents]]',
      'name = "security"',
      'model = "claude-opus-4-6"',
      'focus = ["auth"]',
      'enabled = true',
      '',
    ].join('\n'));

    const config = loadCloisterConfigSync();

    // The file parsed: its other settings apply instead of the defaults fallback.
    expect(config.specialists?.review_agent).toEqual({ enabled: false, auto_wake: false });
  });


  describe('cloister.toml cache (PAN-6441)', () => {
    let fileStat = { mtimeMs: 1_000, size: 40 };

    afterEach(() => {
      __setCloisterConfigCacheEnabledForTests(false);
      mockedStatSync.mockReset();
    });

    function enableCache(): void {
      __setCloisterConfigCacheEnabledForTests(true);
      fileStat = { mtimeMs: 1_000, size: 40 };
      mockedExistsSync.mockReturnValue(true);
      mockedStatSync.mockImplementation((() => fileStat) as never);
      mockedReadFileSync.mockReturnValue('[stuck_remediation]\nstage1_minutes = 10\n');
    }

    it('loadCloisterConfigSync caches parsed config while cloister.toml mtime/size are unchanged and invalidates on saveCloisterConfigSync', () => {
      enableCache();

      expect(loadCloisterConfigSync().stuck_remediation?.stage1_minutes).toBe(10);
      expect(loadCloisterConfigSync().stuck_remediation?.stage1_minutes).toBe(10);
      expect(mockedReadFileSync).toHaveBeenCalledTimes(1);

      // An edit by another process changes mtime or size: read fresh.
      mockedReadFileSync.mockReturnValue('[stuck_remediation]\nstage1_minutes = 12\n');
      fileStat = { mtimeMs: 2_000, size: 40 };
      expect(loadCloisterConfigSync().stuck_remediation?.stage1_minutes).toBe(12);
      expect(mockedReadFileSync).toHaveBeenCalledTimes(2);

      // An in-process save invalidates even when mtime and size look unchanged.
      saveCloisterConfigSync(DEFAULT_CLOISTER_CONFIG);
      mockedReadFileSync.mockReturnValue('[stuck_remediation]\nstage1_minutes = 14\n');
      expect(loadCloisterConfigSync().stuck_remediation?.stage1_minutes).toBe(14);
      expect(mockedReadFileSync).toHaveBeenCalledTimes(3);
    });

    it('gives every caller its own copy, so a mutation never reaches the next read', () => {
      enableCache();

      const first = loadCloisterConfigSync();
      first.stuck_remediation!.stage1_minutes = 999;
      expect(loadCloisterConfigSync().stuck_remediation?.stage1_minutes).toBe(10);
    });

    it('clearCloisterConfigCache() forces a fresh read', () => {
      enableCache();

      loadCloisterConfigSync();
      clearCloisterConfigCache();
      loadCloisterConfigSync();
      expect(mockedReadFileSync).toHaveBeenCalledTimes(2);
    });
  });
});
