import { mkdtemp, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedConfig } from '../../config-yaml/schema.js';
import {
  assertClaudeCodeSupportsModel,
  evaluateClaudeCodeRequirements,
  formatClaudeCodeTooOldMessage,
  listConfiguredModels,
  minClaudeCodeVersionFor,
  pickClaudeCodeInstall,
} from '../requirements.js';
import { getClaudeCodeStatus } from '../status.js';
import {
  claudeCodeUpgradePlan,
  detectClaudeInstall,
  listClaudeBinariesOnPath,
  parseClaudeCodeVersion,
  readClaudeCodeVersion,
  resetClaudeCodeVersionCacheForTests,
  type ClaudeInstall,
} from '../version.js';

type ConfigInput = Pick<NormalizedConfig, 'roles' | 'workhorses' | 'tieredExecution' | 'defaultConversationModel' | 'conversations'>;

describe('version', () => {
  afterEach(() => {
    resetClaudeCodeVersionCacheForTests();
  });

  describe('parseClaudeCodeVersion', () => {
    it('extracts the semver from a version banner', () => {
      expect(parseClaudeCodeVersion('2.1.284 (Claude Code)')).toBe('2.1.284');
    });

    it('returns null for garbage', () => {
      expect(parseClaudeCodeVersion('not a version')).toBeNull();
    });
  });

  describe('detectClaudeInstall', () => {
    const home = '/home/u';

    it.each([
      [
        '/home/u/.config/nvm/versions/node/v22.22.0/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe',
        'npm',
        '/home/u/.config/nvm/versions/node/v22.22.0',
      ],
      ['/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js', 'npm', '/usr/local'],
      ['/home/u/.local/share/claude/versions/2.1.284', 'native', undefined],
      ['/opt/homebrew/Caskroom/claude-code/2.1.284/claude', 'homebrew', undefined],
      ['/usr/bin/claude', 'unknown', undefined],
    ] as const)('classifies %s as %s', (realPath, method, npmPrefix) => {
      const install = detectClaudeInstall(realPath, home);
      expect(install.method).toBe(method);
      expect(install.npmPrefix).toBe(npmPrefix);
    });
  });

  describe('claudeCodeUpgradePlan', () => {
    it('writable npm install is runnable with a --prefix argv', async () => {
      const install: ClaudeInstall = { method: 'npm', realPath: '/usr/local/x', npmPrefix: '/usr/local' };
      const plan = await claudeCodeUpgradePlan(install, {
        platform: 'linux',
        canWrite: async () => true,
        isExecutable: async () => false,
      });
      expect(plan.runnable).toBe(true);
      expect(plan.argv).toContain('--prefix');
      expect(plan.argv).toContain('/usr/local');
    });

    it('unwritable npm install is not runnable and shows a sudo command', async () => {
      const install: ClaudeInstall = { method: 'npm', realPath: '/usr/local/x', npmPrefix: '/usr/local' };
      const plan = await claudeCodeUpgradePlan(install, {
        platform: 'linux',
        canWrite: async () => false,
        isExecutable: async () => false,
      });
      expect(plan.runnable).toBe(false);
      expect(plan.argv).toBeNull();
      expect(plan.display.startsWith('sudo npm install -g --prefix /usr/local')).toBe(true);
      expect(plan.reason).toBe('not-writable');
    });

    it('win32 is never runnable, regardless of install method', async () => {
      const install: ClaudeInstall = { method: 'native', realPath: 'C:\\claude.exe' };
      const plan = await claudeCodeUpgradePlan(install, { platform: 'win32' });
      expect(plan.runnable).toBe(false);
      expect(plan.argv).toBeNull();
      expect(plan.reason).toBe('unsupported-platform');
    });

    it('native installs run `claude update`', async () => {
      const install: ClaudeInstall = { method: 'native', realPath: '/home/u/.local/share/claude/versions/2.1.284' };
      const plan = await claudeCodeUpgradePlan(install, { platform: 'linux' });
      expect(plan.runnable).toBe(true);
      expect(plan.display).toBe('claude update');
    });

    it('unknown installs are not runnable', async () => {
      const install: ClaudeInstall = { method: 'unknown', realPath: '/usr/bin/claude' };
      const plan = await claudeCodeUpgradePlan(install, { platform: 'linux' });
      expect(plan.runnable).toBe(false);
      expect(plan.reason).toBe('unknown-install');
    });
  });

  describe('readClaudeCodeVersion cache', () => {
    it('shares one exec call within the TTL; refresh and a changed mtime bypass it', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'claude-code-version-test-'));
      const binaryPath = join(dir, 'claude');
      await writeFile(binaryPath, '#!/bin/sh\necho hi\n');

      let calls = 0;
      const exec = async () => {
        calls += 1;
        return { stdout: '2.1.284 (Claude Code)', stderr: '' };
      };

      const first = await readClaudeCodeVersion(binaryPath, { exec });
      const second = await readClaudeCodeVersion(binaryPath, { exec });
      expect(first).toBe('2.1.284');
      expect(second).toBe('2.1.284');
      expect(calls).toBe(1);

      await readClaudeCodeVersion(binaryPath, { exec, refresh: true });
      expect(calls).toBe(2);

      const future = new Date(Date.now() + 5000);
      await utimes(binaryPath, future, future);
      await readClaudeCodeVersion(binaryPath, { exec });
      expect(calls).toBe(3);
    });

    it('resolves to null when the exec fails', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'claude-code-version-test-'));
      const binaryPath = join(dir, 'claude');
      await writeFile(binaryPath, '#!/bin/sh\necho hi\n');

      const version = await readClaudeCodeVersion(binaryPath, {
        exec: async () => {
          throw new Error('ENOENT');
        },
      });
      expect(version).toBeNull();
    });
  });

  describe('listClaudeBinariesOnPath', () => {
    it('keeps executable claude binaries, in PATH order, deduped by real path', async () => {
      const executables = new Set(['/a/claude', '/b/claude']);
      const realPaths = new Map([
        ['/a/claude', '/real/claude'],
        ['/b/claude', '/real/claude'],
      ]);

      const result = await listClaudeBinariesOnPath('/a:/b:/c', {
        access: async (path) => {
          if (!executables.has(path)) throw new Error('EACCES');
        },
        realpath: async (path) => realPaths.get(path) ?? path,
      });

      expect(result).toEqual([{ path: '/a/claude', realPath: '/real/claude' }]);
    });
  });
});

describe('requirements', () => {
  describe('minClaudeCodeVersionFor', () => {
    it('returns the documented minimum for a model id', () => {
      expect(minClaudeCodeVersionFor('claude-sonnet-5-5')).toBe('2.1.284');
    });

    it('strips a trailing context-window suffix before resolving', () => {
      expect(minClaudeCodeVersionFor('claude-sonnet-5-5[1m]')).toBe('2.1.284');
    });

    it('returns undefined for an unknown model id', () => {
      expect(minClaudeCodeVersionFor('not-a-real-model')).toBeUndefined();
    });
  });

  describe('pickClaudeCodeInstall (PAN-6891)', () => {
    const FIRST = '/home/u/.local/bin/claude';
    const SECOND = '/opt/npm/bin/claude';
    const pick = (model: string | undefined, versions: Record<string, string>) => {
      const readVersion = vi.fn(async (path: string) => versions[path] ?? null);
      return { readVersion, picked: pickClaudeCodeInstall(FIRST, model, async () => Object.keys(versions), { readVersion }) };
    };

    it('returns the second install when only it meets the minimum', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      await expect(pick('claude-sonnet-5-5', { [FIRST]: '2.1.280', [SECOND]: '2.1.300' }).picked).resolves.toBe(SECOND);
      log.mockRestore();
    });

    it('returns the first install when none meets the minimum', async () => {
      await expect(pick('claude-sonnet-5-5', { [FIRST]: '2.1.280', [SECOND]: '2.1.281' }).picked).resolves.toBe(FIRST);
    });

    it.each([['no model', undefined], ['a model without a minimum', 'not-a-real-model']])('returns the first install and reads no version for %s', async (_label, model) => {
      const { readVersion, picked } = pick(model, { [FIRST]: '2.1.280', [SECOND]: '2.1.300' });
      await expect(picked).resolves.toBe(FIRST);
      expect(readVersion).not.toHaveBeenCalled();
    });
  });

  describe('listConfiguredModels', () => {
    it('walks weighted role models, sub-roles, workhorses, and enabled tiers, with sources', () => {
      const config = {
        workhorses: { mid: 'claude-sonnet-5-5' },
        roles: {
          work: {
            model: [
              { model: 'claude-sonnet-5-5', weight: 70 },
              { model: 'workhorse:mid', weight: 30 },
            ],
            sub: {
              parent: { model: 'parent' },
              security: { model: 'claude-fable-5-1' },
            },
          },
        },
        tieredExecution: {
          enabled: true,
          tiers: { quick: { model: 'claude-haiku-4-5', harness: 'claude-code', difficulties: [] } },
          difficultyToTier: {},
          byKind: {},
        },
        defaultConversationModel: 'claude-opus-4-7',
      } as never as ConfigInput;

      const models = listConfiguredModels(config);
      const byModel = new Map(models.map((m) => [m.model, m.sources]));

      expect(byModel.get('claude-sonnet-5-5')).toEqual(expect.arrayContaining(['roles.work.model', 'workhorses.mid']));
      expect(byModel.get('claude-fable-5-1')).toEqual(['roles.work.sub.security.model']);
      expect(byModel.get('claude-haiku-4-5')).toEqual(['tieredExecution.tiers.quick.model']);
      expect(byModel.get('claude-opus-4-7')).toEqual(['models.default_conversation_model']);
      expect(byModel.has('parent')).toBe(false);
      expect(byModel.has('claude-haiku-5-5')).toBe(false);
    });

    // PAN-5124 D8: title and compaction calls run Claude Code, so their models
    // are requirement sources and a too-old install shows before a call fails.
    it('lists the title and compaction models as one merged requirement source', () => {
      const config = {
        workhorses: {},
        roles: {},
        conversations: { titleModel: 'claude-haiku-5-5', compactionModel: 'claude-haiku-5-5' },
      } as never as ConfigInput;

      const models = listConfiguredModels(config);
      const haiku = models.filter((m) => m.model === 'claude-haiku-5-5');
      expect(haiku).toHaveLength(1);
      expect(haiku[0].sources).toEqual(expect.arrayContaining(['conversations.title_model', 'conversations.compaction_model']));

      const requirement = evaluateClaudeCodeRequirements('2.1.280', models).find((r) => r.model === 'claude-haiku-5-5');
      expect(requirement).toMatchObject({ minVersion: '2.1.293', satisfied: false });
    });

    it('returns the same entries without a conversations block', () => {
      const base = { workhorses: { mid: 'claude-sonnet-5-5' }, roles: {} };
      const withEmpty = listConfiguredModels({ ...base, conversations: {} } as never as ConfigInput);
      const without = listConfiguredModels(base as never as ConfigInput);
      expect(without).toEqual(withEmpty);
      expect(without.some((m) => m.sources.some((s) => s.startsWith('conversations.')))).toBe(false);
    });
  });

  describe('evaluateClaudeCodeRequirements', () => {
    it('marks a too-old install unsatisfied and a met minimum satisfied', () => {
      const models = [
        { model: 'claude-sonnet-5-5', sources: ['roles.work.model'] },
        { model: 'claude-fable-5-1', sources: ['roles.plan.model'] },
      ];
      const requirements = evaluateClaudeCodeRequirements('2.1.280', models);
      const byModel = new Map(requirements.map((r) => [r.model, r.satisfied]));
      expect(byModel.get('claude-sonnet-5-5')).toBe(false);
      expect(byModel.get('claude-fable-5-1')).toBe(true);
    });

    it('is null (unknown) when the installed version could not be read', () => {
      const requirements = evaluateClaudeCodeRequirements(null, [{ model: 'claude-sonnet-5-5', sources: [] }]);
      expect(requirements[0]?.satisfied).toBeNull();
    });
  });

  describe('formatClaudeCodeTooOldMessage', () => {
    it('names both versions, the binary path, and the upgrade command', () => {
      const message = formatClaudeCodeTooOldMessage({
        model: 'claude-sonnet-5-5',
        displayName: 'Claude Sonnet 5.5',
        installed: '2.1.280',
        required: '2.1.284',
        binaryPath: '/usr/local/bin/claude',
        upgradeCommand: 'npm install -g --prefix /usr/local @anthropic-ai/claude-code@latest',
      });
      expect(message).toContain('2.1.284');
      expect(message).toContain('2.1.280');
      expect(message).toContain('/usr/local/bin/claude');
      expect(message).toContain('npm install -g --prefix /usr/local @anthropic-ai/claude-code@latest');
      expect(message).toContain('No terminal session was created.');
    });
  });

  describe('assertClaudeCodeSupportsModel', () => {
    it('returns without throwing when the version cannot be read, and warns once', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await expect(
        assertClaudeCodeSupportsModel('/usr/local/bin/claude', 'claude-sonnet-5-5', {
          readVersion: async () => null,
        }),
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });

    it('returns without throwing when there is no model', async () => {
      await expect(assertClaudeCodeSupportsModel('/usr/local/bin/claude', undefined)).resolves.toBeUndefined();
    });

    const NPM_PLAN = {
      method: 'npm' as const,
      argv: ['npm', 'install', '-g', '--prefix', '/usr/local', '@anthropic-ai/claude-code@latest'],
      display: 'npm install -g --prefix /usr/local @anthropic-ai/claude-code@latest',
      runnable: true,
    };
    const NPM_INSTALL = { method: 'npm' as const, realPath: '/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js', npmPrefix: '/usr/local' };
    const TODAYS_MESSAGE = formatClaudeCodeTooOldMessage({
      model: 'claude-sonnet-5-5',
      displayName: 'Claude Sonnet 5.5',
      installed: '2.1.280',
      required: '2.1.284',
      binaryPath: '/usr/local/bin/claude',
      upgradeCommand: NPM_PLAN.display,
    });

    it('throws ClaudeCodeTooOldError when the installed version is older than the minimum', async () => {
      const launchUpdate = vi.fn();
      const error = await assertClaudeCodeSupportsModel('/usr/local/bin/claude', 'claude-sonnet-5-5', {
        readVersion: async () => '2.1.280',
        detectInstall: () => NPM_INSTALL,
        upgradePlan: async () => NPM_PLAN,
        resolveRealPath: async (p) => p,
        autoUpdateEnabled: async () => false,
        launchUpdate,
      }).catch((e: unknown) => e);
      expect(error).toMatchObject({
        name: 'ClaudeCodeTooOldError',
        model: 'claude-sonnet-5-5',
        installed: '2.1.280',
        required: '2.1.284',
      });
      // PAN-5108 FR-6: with auto-update off the message is byte-identical to today's and nothing runs.
      expect((error as Error).message).toBe(TODAYS_MESSAGE);
      expect(launchUpdate).not.toHaveBeenCalled();
    });

    it('updates once and lets the launch proceed when auto-update is on (PAN-5108 FR-4)', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const readVersion = vi.fn().mockResolvedValueOnce('2.1.280').mockResolvedValue('2.1.300');
      const launchUpdate = vi.fn(async (_argv: string[], _pathDir: string, _isSatisfied: () => Promise<boolean>) => ({ kind: 'ran' as const, code: 0, output: '' }));

      await expect(
        assertClaudeCodeSupportsModel('/usr/local/bin/claude', 'claude-sonnet-5-5', {
          readVersion,
          detectInstall: () => NPM_INSTALL,
          upgradePlan: async () => NPM_PLAN,
          resolveRealPath: async (p) => p,
          autoUpdateEnabled: async () => true,
          launchUpdate,
        }),
      ).resolves.toBeUndefined();
      expect(launchUpdate).toHaveBeenCalledTimes(1);
      expect(launchUpdate.mock.calls[0]![0]).toEqual(NPM_PLAN.argv);
      expect(launchUpdate.mock.calls[0]![1]).toBe('/usr/local/bin');
      expect(readVersion).toHaveBeenLastCalledWith('/usr/local/bin/claude', { refresh: true });
      log.mockRestore();
    });

    it('appends the failure sentence when the update fails (PAN-5108 FR-5)', async () => {
      const error = await assertClaudeCodeSupportsModel('/usr/local/bin/claude', 'claude-sonnet-5-5', {
        readVersion: async () => '2.1.280',
        detectInstall: () => NPM_INSTALL,
        upgradePlan: async () => NPM_PLAN,
        resolveRealPath: async (p) => p,
        autoUpdateEnabled: async () => true,
        launchUpdate: async () => ({ kind: 'ran', code: 1, output: 'npm ERR! EACCES' }),
      }).catch((e: unknown) => e);
      expect(error).toMatchObject({ name: 'ClaudeCodeTooOldError', installed: '2.1.280' });
      const message = (error as Error).message;
      expect(message.startsWith(TODAYS_MESSAGE)).toBe(true);
      expect(message).toBe(`${TODAYS_MESSAGE} Overdeck tried to update Claude Code automatically and it failed: npm ERR! EACCES.`);
    });

    it('checks its own minimum after a run that ran no command, and refuses with a note when still too old (review)', async () => {
      const error = await assertClaudeCodeSupportsModel('/usr/local/bin/claude', 'claude-sonnet-5-5', {
        readVersion: async () => '2.1.280',
        detectInstall: () => NPM_INSTALL,
        upgradePlan: async () => NPM_PLAN,
        resolveRealPath: async (p) => p,
        autoUpdateEnabled: async () => true,
        launchUpdate: async () => ({ kind: 'already-current' }),
      }).catch((e: unknown) => e);
      expect((error as Error).message).toBe(
        `${TODAYS_MESSAGE} Overdeck found no Claude Code update to run, but the launch binary still reports an older version.`,
      );
    });

    it('raises the unchanged refusal and runs nothing for a non-runnable plan (PAN-5108 FR-6)', async () => {
      const launchUpdate = vi.fn();
      const plan = { method: 'npm' as const, argv: null, display: 'sudo npm install -g @anthropic-ai/claude-code@latest', runnable: false, reason: 'not-writable' as const };
      const error = await assertClaudeCodeSupportsModel('/usr/local/bin/claude', 'claude-sonnet-5-5', {
        readVersion: async () => '2.1.280',
        detectInstall: () => NPM_INSTALL,
        upgradePlan: async () => plan,
        resolveRealPath: async (p) => p,
        autoUpdateEnabled: async () => true,
        launchUpdate,
      }).catch((e: unknown) => e);
      expect((error as Error).message).toBe(formatClaudeCodeTooOldMessage({
        model: 'claude-sonnet-5-5',
        displayName: 'Claude Sonnet 5.5',
        installed: '2.1.280',
        required: '2.1.284',
        binaryPath: '/usr/local/bin/claude',
        upgradeCommand: plan.display,
      }));
      expect(launchUpdate).not.toHaveBeenCalled();
    });
  });
});

describe('status', () => {
  it('reports not found without treating it as outdated', async () => {
    const status = await getClaudeCodeStatus(
      {},
      {
        resolveBinary: async () => null,
      },
    );
    expect(status).toMatchObject({ found: false, outdated: false, binaryPath: null, version: null, shadows: [] });
  });

  it('is outdated with a runnable npm plan when the installed version is too old for a configured model', async () => {
    const config: Pick<NormalizedConfig, 'roles' | 'workhorses' | 'tieredExecution' | 'defaultConversationModel'> = {
      roles: { work: { model: 'claude-sonnet-5-5' } },
    } as never;

    const status = await getClaudeCodeStatus(
      {},
      {
        resolveBinary: async () => '/usr/local/bin/claude',
        readVersion: async () => '2.1.280',
        resolveRealPath: async (p) => p,
        detectInstall: () => ({ method: 'npm', realPath: '/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js', npmPrefix: '/usr/local' }),
        upgradePlan: async () => ({
          method: 'npm',
          argv: ['npm', 'install', '-g', '--prefix', '/usr/local', '@anthropic-ai/claude-code@latest'],
          display: 'npm install -g --prefix /usr/local @anthropic-ai/claude-code@latest',
          runnable: true,
        }),
        loadConfig: () => config,
        listBinaries: async () => [],
      },
    );

    expect(status.found).toBe(true);
    expect(status.outdated).toBe(true);
    expect(status.upgrade?.runnable).toBe(true);
  });

  it('lists a second binary on PATH as a shadow with its own version', async () => {
    const versionsByPath = new Map([
      ['/usr/local/bin/claude', '2.1.284'],
      ['/opt/shadow/claude', '2.0.19'],
    ]);

    const status = await getClaudeCodeStatus(
      {},
      {
        resolveBinary: async () => '/usr/local/bin/claude',
        readVersion: async (path) => versionsByPath.get(path) ?? null,
        resolveRealPath: async (p) => p,
        detectInstall: () => ({ method: 'npm', realPath: '/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js', npmPrefix: '/usr/local' }),
        upgradePlan: async () => ({ method: 'npm', argv: null, display: 'claude update', runnable: false, reason: 'not-writable' }),
        loadConfig: () => ({} as never),
        listBinaries: async () => [
          { path: '/usr/local/bin/claude', realPath: '/usr/local/bin/claude' },
          { path: '/opt/shadow/claude', realPath: '/opt/shadow/claude' },
        ],
      },
    );

    expect(status.shadows).toEqual([{ path: '/opt/shadow/claude', realPath: '/opt/shadow/claude', version: '2.0.19' }]);
  });
});
