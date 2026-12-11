import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER, type NormalizedBrowserConfig } from '../../config-yaml/browser.js';
import {
  assertLaunchHeadroom,
  BrowserEngineError,
  chromePlatform,
  classifyLaunchFailure,
  createVersionCache,
  resolveEngine,
  VERSION_FAILURE_TTL_MS,
  type BrowserEngineDeps,
} from '../engine.js';
import {
  PreviewBrowserLibrariesError,
  PreviewBrowserRootError,
  PreviewBrowserSandboxError,
} from '../preview-browser-host.js';

const BUNDLED = '/home/me/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome';
const EXTERNAL = '/usr/bin/chromium';
const BROWSERS_JSON = JSON.stringify({
  browsers: [
    { name: 'chromium', revision: '1243', browserVersion: '153.0.8010.12' },
    { name: 'chromium-headless-shell', revision: '1243', browserVersion: '153.0.8010.99' },
  ],
});

function deps(
  options: {
    config?: Partial<NormalizedBrowserConfig>;
    executables?: readonly string[];
  } & Partial<BrowserEngineDeps> = {},
): BrowserEngineDeps {
  const { config, executables = [BUNDLED], ...overrides } = options;
  return {
    config: { ...DEFAULT_NORMALIZED_BROWSER, ...config },
    executablePath: () => BUNDLED,
    access: async (path) => {
      if (!executables.includes(path)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    platform: 'linux',
    arch: 'x64',
    libc: () => 'gnu',
    uid: 1000,
    cpuPressure: async () => ({ saturated: false }),
    memoryPressure: async () => ({ band: 'ok' }),
    readBrowsersJson: async () => BROWSERS_JSON,
    execVersion: async () => 'Chromium 149.0.7832.0 snap\n',
    diagnose: async () => undefined,
    ...overrides,
  };
}

describe('resolveEngine (PAN-6037)', () => {
  it('reports engine_not_installed without a fix command when nothing is installed', async () => {
    const result = await resolveEngine(deps({ executables: [] }));
    expect(result).toEqual({
      ok: false,
      reason: 'engine_not_installed',
      message: "Overdeck's browser engine (Chromium) is not installed on this machine.",
      fixCommand: null,
    });
  });

  it('prefers the bundled engine in auto mode and reads its version from browsers.json', async () => {
    const result = await resolveEngine(deps({ config: { executable: EXTERNAL }, executables: [BUNDLED, EXTERNAL] }));
    expect(result).toEqual({ ok: true, provider: 'bundled', executablePath: BUNDLED, version: '153.0.8010.12' });
  });

  it('falls back to browser.executable in auto mode when the bundled engine is absent', async () => {
    const result = await resolveEngine(deps({ config: { executable: EXTERNAL }, executables: [EXTERNAL] }));
    expect(result).toEqual({ ok: true, provider: 'external', executablePath: EXTERNAL, version: '149.0.7832.0' });
  });

  it('uses the external path when engine: external is forced, even with a bundled engine', async () => {
    const result = await resolveEngine(
      deps({ config: { engine: 'external', executable: EXTERNAL }, executables: [BUNDLED, EXTERNAL] }),
    );
    expect(result).toMatchObject({ ok: true, provider: 'external', executablePath: EXTERNAL });
  });

  it('never falls back to the external engine when engine: bundled is forced', async () => {
    const result = await resolveEngine(deps({ config: { engine: 'bundled', executable: EXTERNAL }, executables: [EXTERNAL] }));
    expect(result).toMatchObject({ ok: false, reason: 'engine_not_installed' });
  });

  it('reports a null version when the external binary cannot print one', async () => {
    const result = await resolveEngine(
      deps({
        config: { engine: 'external', executable: EXTERNAL },
        executables: [EXTERNAL],
        execVersion: async () => {
          throw new Error('spawn EACCES');
        },
      }),
    );
    expect(result).toMatchObject({ ok: true, provider: 'external', version: null });
  });

  it('reports a null version when browsers.json has no chromium entry', async () => {
    const result = await resolveEngine(deps({ readBrowsersJson: async () => '{"browsers":[]}' }));
    expect(result).toMatchObject({ ok: true, provider: 'bundled', version: null });
  });

  it('reports executable_not_found when engine: external has no usable executable', async () => {
    expect(await resolveEngine(deps({ config: { engine: 'external' } }))).toMatchObject({
      ok: false,
      reason: 'executable_not_found',
      fixCommand: null,
    });
    const missing = await resolveEngine(deps({ config: { engine: 'external', executable: EXTERNAL }, executables: [] }));
    expect(missing).toMatchObject({ ok: false, reason: 'executable_not_found' });
    if (!missing.ok) expect(missing.message).toContain('browser.executable');
  });

  it('reports driver_missing when playwright-core cannot be loaded', async () => {
    const result = await resolveEngine(
      deps({
        executablePath: () => {
          throw new Error("Cannot find module 'playwright-core'");
        },
      }),
    );
    expect(result).toMatchObject({ ok: false, reason: 'driver_missing', fixCommand: null });
    if (!result.ok) {
      expect(result.message).toBe(
        "Overdeck could not load its browser engine driver, playwright-core (Cannot find module 'playwright-core'). Update or reinstall Overdeck.",
      );
      expect(result.message).not.toContain('desktop app');
    }
  });

  it('reports unsupported_platform where Playwright has no build and no external engine is set', async () => {
    expect(await resolveEngine(deps({ platform: 'freebsd' }))).toMatchObject({ ok: false, reason: 'unsupported_platform' });
    expect(await resolveEngine(deps({ libc: () => 'musl' }))).toMatchObject({ ok: false, reason: 'unsupported_platform' });
    expect(await resolveEngine(deps({ arch: 'ia32' }))).toMatchObject({ ok: false, reason: 'unsupported_platform' });
  });

  it('still uses an external engine on a platform with no bundled build', async () => {
    const result = await resolveEngine(deps({ libc: () => 'musl', config: { executable: EXTERNAL }, executables: [EXTERNAL] }));
    expect(result).toMatchObject({ ok: true, provider: 'external' });
  });

  it('refuses to run sandboxed as root, and allows it with browser.sandbox: false', async () => {
    const root = await resolveEngine(deps({ uid: 0 }));
    expect(root).toMatchObject({ ok: false, reason: 'running_as_root' });
    if (!root.ok) expect(root.message).toContain('browser.sandbox: false');
    expect(await resolveEngine(deps({ uid: 0, config: { sandbox: false } }))).toMatchObject({ ok: true });
  });
});

describe('version cache (PAN-6042 D-22)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const external = (execVersion: BrowserEngineDeps['execVersion']) =>
    deps({ config: { engine: 'external', executable: EXTERNAL }, executables: [EXTERNAL], execVersion });

  it('spawns --version once for 100 status reads when it succeeds', async () => {
    const run = vi.fn(async () => 'Chromium 149.0.7832.0\n');
    const engine = external(createVersionCache(run));
    for (let i = 0; i < 100; i++) {
      await expect(resolveEngine(engine)).resolves.toMatchObject({ version: '149.0.7832.0' });
    }
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('spawns --version once per 60 s when it fails', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => {
      throw new Error('spawn EACCES');
    });
    const engine = external(createVersionCache(run));
    for (let i = 0; i < 100; i++) {
      await expect(resolveEngine(engine)).resolves.toMatchObject({ ok: true, version: null });
    }
    expect(run).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(VERSION_FAILURE_TTL_MS - 1);
    await resolveEngine(engine);
    expect(run).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await resolveEngine(engine);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('caches each executable path separately', async () => {
    const run = vi.fn(async (executable: string) => `${executable} 1.2.3.4`);
    const cached = createVersionCache(run);
    await cached('/a');
    await cached('/b');
    await cached('/a');
    expect(run.mock.calls.map(([executable]) => executable)).toEqual(['/a', '/b']);
  });
});

describe('chromePlatform', () => {
  it.each([
    ['linux', 'x64', 'linux64'],
    ['linux', 'arm64', 'linux-arm64'],
    ['darwin', 'arm64', 'mac-arm64'],
    ['win32', 'arm64', 'win64'],
    ['linux', 'ia32', null],
    ['aix', 'ppc64', null],
  ] as const)('%s/%s → %s', (platform, arch, expected) => {
    expect(chromePlatform(platform, arch)).toBe(expected);
  });
});

describe('assertLaunchHeadroom (D-13)', () => {
  it.each([
    [{ saturated: true }, { band: 'ok' }],
    [{ saturated: false }, { band: 'hard' }],
  ])('refuses a cold launch under pressure (%j, %j)', async (cpu, memory) => {
    const pressure = { cpuPressure: async () => cpu, memoryPressure: async () => memory };
    const refusal = await assertLaunchHeadroom({}, pressure).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(BrowserEngineError);
    expect((refusal as BrowserEngineError).failure.reason).toBe('resource_pressure');
    await expect(assertLaunchHeadroom({ force: true }, pressure)).resolves.toBeUndefined();
  });

  it('allows a launch at soft memory pressure, and never reads pressure when forced', async () => {
    await expect(
      assertLaunchHeadroom({}, { cpuPressure: async () => ({ saturated: false }), memoryPressure: async () => ({ band: 'soft' }) }),
    ).resolves.toBeUndefined();
    const cpuPressure = vi.fn(async () => ({ saturated: true }));
    await assertLaunchHeadroom({ force: true }, { cpuPressure, memoryPressure: async () => ({ band: 'hard' }) });
    expect(cpuPressure).not.toHaveBeenCalled();
  });
});

describe('classifyLaunchFailure', () => {
  const classify = (diagnosed: Awaited<ReturnType<BrowserEngineDeps['diagnose']>>, cause: unknown = new Error('boom')) =>
    classifyLaunchFailure(cause, BUNDLED, { diagnose: async () => diagnosed });

  it('maps a blocked sandbox to sandbox_blocked with the sudo setup command', async () => {
    const result = await classify(new PreviewBrowserSandboxError({ setupCommand: 'sudo pan browser setup' }));
    expect(result).toMatchObject({ reason: 'sandbox_blocked', fixCommand: 'sudo pan browser setup' });
  });

  it('maps missing libraries to missing_libraries and names them', async () => {
    const result = await classify(
      new PreviewBrowserLibrariesError({ setupCommand: 'sudo pan browser setup', libraries: ['libnss3.so'] }),
    );
    expect(result).toMatchObject({ reason: 'missing_libraries', libraries: ['libnss3.so'], fixCommand: 'sudo pan browser setup' });
  });

  it('maps the root refusal to running_as_root', async () => {
    expect(await classify(new PreviewBrowserRootError())).toMatchObject({ reason: 'running_as_root' });
  });

  it('maps anything else to launch_failed with the first line of the error', async () => {
    const result = await classify(undefined, new Error('\nbrowserType.launch: Target page crashed\n  at x'));
    expect(result).toMatchObject({ reason: 'launch_failed', message: 'Chromium failed to start: browserType.launch: Target page crashed' });
  });

  it('passes the launch output to the diagnosis and survives a diagnosis that throws', async () => {
    const diagnose = vi.fn(async () => {
      throw new Error('ldd missing');
    });
    const result = await classifyLaunchFailure(new Error('No usable sandbox!'), BUNDLED, { diagnose });
    expect(diagnose).toHaveBeenCalledWith({ executable: BUNDLED, output: 'No usable sandbox!' });
    expect(result.reason).toBe('launch_failed');
  });
});
