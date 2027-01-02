import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineInstallRecord } from '../engine-installer.js';
import { ENGINE_SYNC_WAITS, ensureBrowserEngineStep, type EngineStepDeps } from '../engine-install-step.js';
import type { BrowserEngineResolution } from '../engine.js';
import type { RootPlan } from '../setup-root-steps.js';
import type { BrowserSetupResult } from '../setup.js';

const MISSING: BrowserEngineResolution = {
  ok: false,
  reason: 'engine_not_installed',
  message: "Overdeck's browser engine (Chromium) is not installed on this machine.",
  fixCommand: null,
};
const BUNDLED: BrowserEngineResolution = { ok: true, provider: 'bundled', executablePath: '/cache/chrome', version: '153.0' };
const EXTERNAL: BrowserEngineResolution = { ok: true, provider: 'external', executablePath: '/usr/bin/chromium', version: '150.0' };
const CLEAN: BrowserSetupResult = { exitCode: 0, ready: true, needsRoot: false, missingLibraries: [], needsFonts: false, sandboxBlocked: false };
const NEEDS_ROOT: BrowserSetupResult = { ...CLEAN, exitCode: 1, ready: false, needsRoot: true, sandboxBlocked: true };

function spinner() {
  return { start: vi.fn(), stop: vi.fn(), succeed: vi.fn(), info: vi.fn(), warn: vi.fn() };
}

function deps(options: {
  resolutions: BrowserEngineResolution[];
  setups?: BrowserSetupResult[];
  lines?: string[];
  overrides?: Partial<EngineStepDeps>;
}) {
  const resolutions = [...options.resolutions];
  const setups = [...(options.setups ?? [CLEAN])];
  const records: EngineInstallRecord[] = [];
  const runSetup = vi.fn(async (onLine: (line: string) => void) => {
    for (const line of options.lines ?? []) onLine(line);
    return setups.length > 1 ? setups.shift()! : setups[0]!;
  });
  const runSudo = vi.fn(async () => 0);
  const value: Partial<EngineStepDeps> = {
    platform: 'linux',
    uid: 1000,
    resolve: async () => (resolutions.length > 1 ? resolutions.shift()! : resolutions[0]!),
    runSetup,
    canPromptForSudo: () => false,
    planRootSteps: async (): Promise<RootPlan> => ({ steps: [], unsupported: null }),
    runSudo,
    writeTempFile: async () => '/home/op/.overdeck/tmp/profile',
    writeRecord: async (record) => void records.push(record),
    log: () => {},
    ...options.overrides,
  };
  return { value, runSetup, runSudo, records };
}

const texts = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.map((call) => String(call[0]));

describe('ensureBrowserEngineStep (PAN-6336)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('downloads nothing in the sync of the first hour, but still in an install (PAN-8319)', async () => {
    vi.stubEnv(ENGINE_SYNC_WAITS, '1');
    const s = spinner();
    const d = deps({ resolutions: [MISSING] });
    await ensureBrowserEngineStep('sync', s, d.value);
    expect(texts(s.info)).toEqual(['The browser engine comes after the first conversation.']);
    expect(d.runSetup).not.toHaveBeenCalled();
    expect(d.records).toEqual([]);

    const second = deps({ resolutions: [MISSING, BUNDLED] });
    await ensureBrowserEngineStep('install', spinner(), second.value);
    expect(second.runSetup).toHaveBeenCalledOnce();
  });

  it('skips setup for a ready external engine in both modes and for a ready engine off Linux', async () => {
    for (const [mode, resolution, platform] of [
      ['sync', EXTERNAL, 'linux'],
      ['install', EXTERNAL, 'linux'],
      ['sync', BUNDLED, 'darwin'],
      ['install', BUNDLED, 'win32'],
    ] as const) {
      const s = spinner();
      const d = deps({ resolutions: [resolution], overrides: { platform } });
      await ensureBrowserEngineStep(mode, s, d.value);
      expect(texts(s.info)[0]).toContain('Browser engine ready');
      expect(d.runSetup).not.toHaveBeenCalled();
    }
  });

  it('checks the host of a ready bundled engine on Linux and prints the ready line when nothing is left', async () => {
    const s = spinner();
    const d = deps({ resolutions: [BUNDLED] });
    await ensureBrowserEngineStep('sync', s, d.value);
    expect(d.runSetup).toHaveBeenCalledTimes(1);
    expect(texts(s.info)).toEqual(['Browser engine ready: Chromium 153.0 (bundled)']);
    expect(d.records).toEqual([]);
  });

  it('warns in sync mode when a ready bundled engine still needs root steps', async () => {
    const s = spinner();
    const d = deps({ resolutions: [BUNDLED], setups: [NEEDS_ROOT] });
    await ensureBrowserEngineStep('sync', s, d.value);
    expect(d.runSetup).toHaveBeenCalledTimes(1);
    expect(texts(s.warn)[0]).toContain('pan sync never asks for a password');
    expect([...texts(s.info), ...texts(s.succeed)].some((text) => text.includes('Browser engine ready'))).toBe(false);
    expect(d.runSudo).not.toHaveBeenCalled();
  });

  it('downloads a missing engine on darwin arm64, succeeds and records ok', async () => {
    const s = spinner();
    const d = deps({ resolutions: [MISSING, BUNDLED], lines: ['|■■■   |  30% of 167.3 MiB'], overrides: { platform: 'darwin' } });
    await ensureBrowserEngineStep('sync', s, d.value);
    expect(d.runSetup).toHaveBeenCalledTimes(1);
    expect(texts(s.start)).toContain('Installing the browser engine (Chromium)... 30%');
    expect(texts(s.succeed)).toEqual(['Browser engine ready: Chromium 153.0 (bundled)']);
    expect(d.records).toEqual([{ finishedAt: expect.any(String), trigger: 'sync', ok: true, message: null }]);
  });

  it('warns and records a failure when the engine is still missing after setup', async () => {
    const s = spinner();
    const d = deps({ resolutions: [MISSING, MISSING], setups: [{ ...CLEAN, exitCode: 1, ready: false }], lines: ['Error: getaddrinfo ENOTFOUND cdn'] });
    await ensureBrowserEngineStep('install', s, d.value);
    expect(texts(s.warn)).toEqual(['Browser engine install failed: Error: getaddrinfo ENOTFOUND cdn']);
    expect(d.records).toEqual([{ finishedAt: expect.any(String), trigger: 'install', ok: false, message: 'Error: getaddrinfo ENOTFOUND cdn' }]);
  });

  it('does nothing as root', async () => {
    const s = spinner();
    const d = deps({ resolutions: [MISSING], overrides: { uid: 0 } });
    await ensureBrowserEngineStep('install', s, d.value);
    expect(d.runSetup).not.toHaveBeenCalled();
    expect(texts(s.info)[0]).toContain('pan runs as root');
  });

  it('warns about a reason no download fixes', async () => {
    const s = spinner();
    const d = deps({ resolutions: [{ ok: false, reason: 'unsupported_platform', message: 'No Chromium build here.', fixCommand: null }] });
    await ensureBrowserEngineStep('sync', s, d.value);
    expect(texts(s.warn)).toEqual(['Browser engine: No Chromium build here.']);
    expect(d.runSetup).not.toHaveBeenCalled();
  });

  it('runs each planned root step through sudo in an interactive pan install, never with Overdeck as the command', async () => {
    const plan: RootPlan = {
      steps: [
        { kind: 'install-file', describe: 'write the profile', path: '/etc/apparmor.d/overdeck-chromium', text: 'profile' },
        { kind: 'run', describe: 'load the profile', command: 'apparmor_parser', args: ['-r', '/etc/apparmor.d/overdeck-chromium'] },
        { kind: 'run', describe: 'refresh', command: 'apt-get', args: ['update'] },
      ],
      unsupported: null,
    };
    const planRootSteps = vi.fn(async () => plan);
    const s = spinner();
    const d = deps({
      resolutions: [MISSING, BUNDLED],
      setups: [NEEDS_ROOT, CLEAN],
      overrides: { canPromptForSudo: () => true, planRootSteps },
    });
    await ensureBrowserEngineStep('install', s, d.value);
    expect(planRootSteps).toHaveBeenCalledWith('/cache/chrome', NEEDS_ROOT);
    expect(d.runSudo.mock.calls).toEqual([
      ['install', ['-m', '0644', '-o', 'root', '-g', 'root', '/home/op/.overdeck/tmp/profile', '/etc/apparmor.d/overdeck-chromium']],
      ['apparmor_parser', ['-r', '/etc/apparmor.d/overdeck-chromium']],
      ['apt-get', ['update']],
    ]);
    for (const [command] of d.runSudo.mock.calls as unknown as Array<[string]>) {
      expect(command).not.toBe(process.execPath);
      expect(command.endsWith('dist/cli/index.js')).toBe(false);
    }
    expect(d.runSetup).toHaveBeenCalledTimes(2);
    expect(texts(s.succeed)).toEqual(['Browser engine ready, host setup done']);
  });

  it('stops at the first failed root step', async () => {
    const plan: RootPlan = {
      steps: [
        { kind: 'run', describe: 'refresh the package lists', command: 'apt-get', args: ['update'] },
        { kind: 'run', describe: 'install fonts', command: 'apt-get', args: ['install', '-y', 'fontconfig'] },
      ],
      unsupported: null,
    };
    const s = spinner();
    const d = deps({ resolutions: [BUNDLED], setups: [NEEDS_ROOT], overrides: { canPromptForSudo: () => true, planRootSteps: async () => plan } });
    d.runSudo.mockResolvedValueOnce(100);
    await ensureBrowserEngineStep('install', s, d.value);
    expect(d.runSudo).toHaveBeenCalledTimes(1);
    expect(texts(s.warn)).toEqual([
      'Root-only browser setup stopped at "refresh the package lists" (exit 100). Run pan install in a terminal to finish it.',
    ]);
  });

  it('shows the unsupported sentence and runs no sudo when root work cannot be planned', async () => {
    const s = spinner();
    const d = deps({
      resolutions: [BUNDLED],
      setups: [NEEDS_ROOT],
      overrides: { canPromptForSudo: () => true, planRootSteps: async () => ({ steps: [], unsupported: 'Install them with your package manager.' }) },
    });
    await ensureBrowserEngineStep('install', s, d.value);
    expect(texts(s.warn)).toEqual(['Install them with your package manager.']);
    expect(d.runSudo).not.toHaveBeenCalled();
  });

  it('warns without sudo in a pan install that cannot prompt', async () => {
    const s = spinner();
    const d = deps({ resolutions: [MISSING, BUNDLED], setups: [NEEDS_ROOT] });
    await ensureBrowserEngineStep('install', s, d.value);
    expect(texts(s.warn)[0]).toContain('nobody can type a password here');
    expect(d.runSudo).not.toHaveBeenCalled();
    expect(d.records[0]).toMatchObject({ ok: true });
  });

  it('never throws', async () => {
    const s = spinner();
    const d = deps({
      resolutions: [MISSING],
      overrides: {
        resolve: async () => {
          throw new Error('boom');
        },
      },
    });
    await expect(ensureBrowserEngineStep('sync', s, d.value)).resolves.toBeUndefined();
    expect(texts(s.warn)).toEqual(['Browser engine: boom']);
  });
});
