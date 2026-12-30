import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Effect } from 'effect';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { isOverdeckHookRegistered, OVERDECK_HOOK_EVENTS, type ClaudeSettings } from '../../../lib/claude-hooks-registration.js';
import { BUILT_HOOKS_DIR } from '../../../lib/paths.js';
import { exitCli } from '../../exit.js';
import { parseHookHarness, setupHooksCommand } from '../setup/hooks.js';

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

// PAN-6079: hook bundles are build output, so BUILT_HOOKS_DIR points at a temp dir.
vi.mock('../../../lib/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/paths.js')>();
  const fs = await import('fs');
  const os = await import('os');
  const path = await import('path');
  return { ...actual, BUILT_HOOKS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'pan-setup-built-hooks-')) };
});
vi.mock('../../../lib/caveman/setup.js', () => ({ setupCavemanHooks: () => Effect.succeed(undefined), setupCavemanCompressScripts: () => Effect.succeed(false) }));

vi.mock('../../exit.js', () => ({
  exitCli: vi.fn(async () => undefined as never),
}));

let home: string;
let settingsPath: string;
let bin: string;
let log: MockInstance;
const printed = () => log.mock.calls.map(([line]) => String(line)).join('\n');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan setup hooks '));
  settingsPath = join(home, '.claude', 'settings.json');
  bin = join(home, '.overdeck', 'bin');
  vi.stubEnv('HOME', home);
  vi.stubEnv('OVERDECK_HOME', join(home, '.overdeck'));
  // Its release asset is not fetched: no network in a test.
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
  writeFileSync(join(BUILT_HOOKS_DIR, 'overdeck-hook.cjs'), '// built\n');
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(exitCli).mockClear();
  rmSync(home, { recursive: true, force: true });
});
afterAll(() => { rmSync(BUILT_HOOKS_DIR, { recursive: true, force: true }); });

describe('setup hooks', () => {
  it('parses hook harness choices', () => {
    expect(parseHookHarness(undefined)).toBeUndefined();
    expect(parseHookHarness('claude-code')).toBe('claude-code');
    expect(parseHookHarness('pi')).toBe('pi');
    expect(parseHookHarness('both')).toBe('both');
    expect(() => parseHookHarness('bogus')).toThrow('Invalid harness');
  });

  it('installs and registers the hooks, and names the bundles that are not built', async () => {
    await setupHooksCommand({ harness: 'claude-code' });

    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as ClaudeSettings;
    for (const event of OVERDECK_HOOK_EVENTS) expect(isOverdeckHookRegistered(settings, event, bin)).toBe(true);
    expect(readFileSync(join(bin, 'overdeck-hook.cjs'), 'utf8')).toBe('// built\n');
    expect(printed()).toContain('record-cost-event.js is not built');
    expect(exitCli).not.toHaveBeenCalled();
  });

  it('shows the change and writes no settings in a dry run', async () => {
    await setupHooksCommand({ harness: 'claude-code', dryRun: true });
    expect(existsSync(settingsPath)).toBe(false);
    expect(printed()).toContain('+ hooks');
  });

  it('ends with an error when the hook program is not built', async () => {
    rmSync(join(BUILT_HOOKS_DIR, 'overdeck-hook.cjs'));
    await setupHooksCommand({ harness: 'claude-code' });
    expect(exitCli).toHaveBeenCalledWith(1);
    expect(existsSync(settingsPath)).toBe(false);
    expect(printed()).toContain('overdeck-hook.cjs is not built');
  });
});
