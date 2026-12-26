import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { LEGACY_HOOK_BIN_SEGMENT } from '../../../lib/legacy-names.js';
import { BUILT_HOOKS_DIR, SYNC_SOURCES } from '../../../lib/paths.js';
import { exitCli } from '../../exit.js';

import {
  addOverdeckHookIfMissing,
  parseHookHarness,
  pruneLegacyHookTwin,
  setupHooksCommand,
  type ClaudeSettings,
} from '../setup/hooks.js';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFileSync: vi.fn((command: string, args?: readonly string[], options?: unknown) => {
      if (command === 'jq') return Buffer.from('jq-1.7');
      return actual.execFileSync(command, args, options as never);
    }),
  };
});

// PAN-6656: setupHooksCommand now delegates to the shared jq installer, which the
// `execFileSync` mock above no longer reaches. Fake it so this suite never probes or
// downloads a real jq; keep `jqUsable` real through `vi.importActual`.
vi.mock('../../../lib/prereqs/jq.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/prereqs/jq.js')>();
  return {
    ...actual,
    ensureJqInstalled: vi.fn(async () => ({ status: 'present', message: 'jq already installed (jq-1.7) at /usr/bin/jq' })),
  };
});

// PAN-6079: hook bundles are build output. BUILT_HOOKS_DIR points at an empty
// temp dir so these tests never depend on a build, and SYNC_SOURCES is a mutable
// copy so a test can point the shell hooks at an incomplete tree.
vi.mock('../../../lib/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/paths.js')>();
  const fs = await import('fs');
  const os = await import('os');
  const path = await import('path');
  return {
    ...actual,
    BUILT_HOOKS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'pan-setup-built-hooks-')),
    SYNC_SOURCES: { ...actual.SYNC_SOURCES },
  };
});

vi.mock('../../exit.js', () => ({
  exitCli: vi.fn(async () => undefined as never),
}));

describe('setup hooks', () => {
  const originalHome = process.env.HOME;

  it('parses hook harness choices', () => {
    expect(parseHookHarness(undefined)).toBeUndefined();
    expect(parseHookHarness('claude-code')).toBe('claude-code');
    expect(parseHookHarness('pi')).toBe('pi');
    expect(parseHookHarness('both')).toBe('both');
    expect(() => parseHookHarness('bogus')).toThrow('Invalid harness');
  });

  afterEach(() => {
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
  });

  it('adds the PermissionRequest hook once', () => {
    const settings: ClaudeSettings = {};

    const first = addOverdeckHookIfMissing(
      settings,
      'PermissionRequest',
      '/home/user/.overdeck/bin',
      'permission-event-hook',
    );
    const second = addOverdeckHookIfMissing(
      settings,
      'PermissionRequest',
      '/home/user/.overdeck/bin',
      'permission-event-hook',
    );

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(settings.hooks?.PermissionRequest).toEqual([
      {
        matcher: '.*',
        hooks: [{ type: 'command', command: '/home/user/.overdeck/bin/permission-event-hook' }],
      },
    ]);
  });

  it.each([
    ['PreToolUse', 'pre-tool-hook', '.*'],
    ['PostToolUse', 'heartbeat-hook', '.*'],
    ['PostToolUse', 'permission-event-hook', '.*'],
    ['PostToolUseFailure', 'permission-event-hook', '.*'],
    ['Stop', 'stop-hook', '.*'],
    ['Stop', 'permission-event-hook', '.*'],
    ['SubagentStop', 'subagent-stop-hook', '.*'],
    ['PreToolUse', 'gh-issue-trailer-hook', 'Bash'],
    ['PreToolUse', 'ask-user-question-hook', 'AskUserQuestion'],
  ] as const)('adds restored tool-event hook %s:%s once', (hookType, scriptName, matcher) => {
    const settings: ClaudeSettings = {};

    const first = addOverdeckHookIfMissing(
      settings,
      hookType,
      '/home/user/.overdeck/bin',
      scriptName,
      matcher,
    );
    const second = addOverdeckHookIfMissing(
      settings,
      hookType,
      '/home/user/.overdeck/bin',
      scriptName,
      matcher,
    );

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(settings.hooks?.[hookType]).toEqual([
      {
        matcher,
        hooks: [{ type: 'command', command: `/home/user/.overdeck/bin/${scriptName}` }],
      },
    ]);
  });

  it('registers restored tool-event hooks globally during setup', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pan-setup-hooks-'));
    process.env.HOME = home;

    try {
      await setupHooksCommand({ harness: 'claude-code' });

      const settings = JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8')) as ClaudeSettings;
      expect(settings.hooks?.PreToolUse).toEqual(expect.arrayContaining([
        {
          matcher: '.*',
          hooks: [{ type: 'command', command: join(home, '.overdeck', 'bin', 'pre-tool-hook') }],
        },
        {
          matcher: 'Bash',
          hooks: [{ type: 'command', command: join(home, '.overdeck', 'bin', 'gh-issue-trailer-hook') }],
        },
        {
          matcher: 'AskUserQuestion',
          hooks: [{ type: 'command', command: join(home, '.overdeck', 'bin', 'ask-user-question-hook') }],
        },
      ]));
      expect(settings.hooks?.PostToolUse).toEqual(expect.arrayContaining([
        {
          matcher: '.*',
          hooks: [{ type: 'command', command: join(home, '.overdeck', 'bin', 'heartbeat-hook') }],
        },
        {
          matcher: '.*',
          hooks: [{ type: 'command', command: join(home, '.overdeck', 'bin', 'permission-event-hook') }],
        },
      ]));
      expect(settings.hooks?.Stop).toEqual(expect.arrayContaining([
        {
          matcher: '.*',
          hooks: [{ type: 'command', command: join(home, '.overdeck', 'bin', 'stop-hook') }],
        },
        {
          matcher: '.*',
          hooks: [{ type: 'command', command: join(home, '.overdeck', 'bin', 'permission-event-hook') }],
        },
      ]));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('replaces an existing hook binary atomically (PAN-6029): a held fd keeps the old bytes', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pan-setup-hooks-'));
    process.env.HOME = home;

    try {
      const binDir = join(home, '.overdeck', 'bin');
      mkdirSync(binDir, { recursive: true });
      const targetPath = join(binDir, 'pre-tool-hook');
      writeFileSync(targetPath, 'sentinel-old-bytes');
      const oldInode = statSync(targetPath).ino;
      const fd = openSync(targetPath, 'r');

      try {
        await setupHooksCommand({ harness: 'claude-code' });

        const buf = Buffer.alloc(4096);
        const bytesRead = readSync(fd, buf, 0, buf.length, 0);
        expect(buf.subarray(0, bytesRead).toString('utf-8')).toBe('sentinel-old-bytes');
        expect(readFileSync(targetPath, 'utf-8')).not.toBe('sentinel-old-bytes');
        expect(statSync(targetPath).ino).not.toBe(oldInode);
        expect(readdirSync(binDir).some((name) => name.includes('.tmp-'))).toBe(false);
      } finally {
        closeSync(fd);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('treats legacy overdeck/bin hook commands as already configured', () => {
    const settings: ClaudeSettings = {
      hooks: {
        PermissionRequest: [
          {
            matcher: '.*',
            hooks: [{ type: 'command', command: '$HOME/.overdeck/bin/permission-event-hook' }],
          },
        ],
      },
    };

    const added = addOverdeckHookIfMissing(
      settings,
      'PermissionRequest',
      '/home/user/.overdeck/bin',
      'permission-event-hook',
    );

    expect(added).toBe(false);
    expect(settings.hooks?.PermissionRequest).toHaveLength(1);
  });

  // PAN-2530: a re-sync after the PAN-1952 rebrand left the pre-rename
  // hook-directory twin registered alongside the new overdeck/bin one, so
  // ask-user-question-hook fired twice (one copy still carrying the old brand).
  it('prunes a stale pre-rename hook twin when installing the overdeck/bin hook', () => {
    const settings: ClaudeSettings = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'AskUserQuestion',
            hooks: [{ type: 'command', command: `/home/user/.${LEGACY_HOOK_BIN_SEGMENT}/ask-user-question-hook` }],
          },
        ],
      },
    };

    const added = addOverdeckHookIfMissing(
      settings,
      'PreToolUse',
      '/home/user/.overdeck/bin',
      'ask-user-question-hook',
      'AskUserQuestion',
    );

    // The legacy twin is gone and exactly one hook — the overdeck/bin one — remains.
    expect(added).toBe(true);
    expect(settings.hooks?.PreToolUse).toEqual([
      {
        matcher: 'AskUserQuestion',
        hooks: [{ type: 'command', command: '/home/user/.overdeck/bin/ask-user-question-hook' }],
      },
    ]);
  });

  it('pruneLegacyHookTwin removes only the matching legacy script and leaves others intact', () => {
    const settings: ClaudeSettings = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'AskUserQuestion',
            hooks: [{ type: 'command', command: `$HOME/.${LEGACY_HOOK_BIN_SEGMENT}/ask-user-question-hook` }],
          },
          {
            matcher: '.*',
            hooks: [{ type: 'command', command: '$HOME/.overdeck/bin/pre-tool-hook' }],
          },
        ],
      },
    };

    const first = pruneLegacyHookTwin(settings, 'PreToolUse', 'ask-user-question-hook');
    const second = pruneLegacyHookTwin(settings, 'PreToolUse', 'ask-user-question-hook');

    expect(first).toBe(true);
    expect(second).toBe(false); // idempotent — nothing left to prune
    expect(settings.hooks?.PreToolUse).toEqual([
      {
        matcher: '.*',
        hooks: [{ type: 'command', command: '$HOME/.overdeck/bin/pre-tool-hook' }],
      },
    ]);
  });
});

describe('setup hooks takes bundles from the build (PAN-6079)', () => {
  const originalHome = process.env.HOME;
  const originalHooks = SYNC_SOURCES.hooks;

  afterEach(() => {
    (SYNC_SOURCES as { hooks: string }).hooks = originalHooks;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    vi.mocked(exitCli).mockClear();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    rmSync(BUILT_HOOKS_DIR, { recursive: true, force: true });
  });

  it('warns about unbuilt bundles, keeps going and still installs the shell hooks', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pan-setup-hooks-'));
    process.env.HOME = home;
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await setupHooksCommand({ harness: 'claude-code' });

      expect(exitCli).not.toHaveBeenCalledWith(1);
      expect(readdirSync(join(home, '.overdeck', 'bin'))).toContain('pan-hook-lib.sh');
      expect(log.mock.calls.some(([line]) => String(line).includes('record-cost-event.js is not built'))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('still exits 1 when a shell hook is missing from sync sources', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pan-setup-hooks-'));
    process.env.HOME = home;
    const emptySources = mkdtempSync(join(tmpdir(), 'pan-setup-hook-sources-'));
    (SYNC_SOURCES as { hooks: string }).hooks = emptySources;
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await setupHooksCommand({ harness: 'claude-code' });

      expect(exitCli).toHaveBeenCalledWith(1);
      expect(log.mock.calls.some(([line]) => String(line).includes('Could not find pan-hook-lib.sh'))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(emptySources, { recursive: true, force: true });
    }
  });
});

