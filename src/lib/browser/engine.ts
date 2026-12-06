// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/PreviewBrowser.ts @ c60c07ab2a1
// upstream: packages/shared/src/HostProcess.ts @ c60c07ab2a1
/**
 * Browser engine resolution (PAN-6037, ORCA-58, PRD §5.3).
 *
 * Decides which Chromium the host launches, in the order `bundled` (Playwright's own
 * download) then `external` (`browser.executable`), or the one provider `browser.engine`
 * forces. Every case that cannot launch returns a typed failure reason with a message and,
 * when one exists, the exact fix command. Only `chromePlatform` (PreviewBrowser.ts) and the
 * libc probe (HostProcess.ts `LinuxLibc`) are ported; the rest is Overdeck code.
 *
 * Every dependency is injectable for tests. No sync child-process calls (NFR-1).
 */
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { Effect } from 'effect';
import { layer as NodeServicesLayer } from '@effect/platform-node/NodeServices';
import type { BrowserEngineFailureReason } from '@overdeck/contracts';

import { assessCpuPressure } from '../cloister/cpu-pressure.js';
import { assessMemoryPressure } from '../cloister/memory-governor.js';
import type { NormalizedBrowserConfig } from '../config-yaml/browser.js';
import * as HostProcess from './host-process.js';
import {
  browserSetupCommand,
  diagnoseLaunchFailure,
  PreviewBrowserRootError,
  type PreviewBrowserHostError,
} from './preview-browser-host.js';

const execFileAsync = promisify(execFile);

// Playwright needs its files on disk. createRequire also resolves it from a Node SEA executable.
const requirePlaywright = createRequire(import.meta.url);

export type BrowserEngineProvider = 'bundled' | 'external';

export interface BrowserEngineReady {
  readonly ok: true;
  readonly provider: BrowserEngineProvider;
  readonly executablePath: string;
  readonly version: string | null;
}

export interface BrowserEngineFailure {
  readonly ok: false;
  readonly reason: BrowserEngineFailureReason;
  readonly message: string;
  readonly fixCommand: string | null;
  readonly libraries?: readonly string[];
}

export type BrowserEngineResolution = BrowserEngineReady | BrowserEngineFailure;

/** Thrown where an operation needs a launchable engine and there is none. */
export class BrowserEngineError extends Error {
  readonly _tag = 'BrowserEngineError';
  constructor(readonly failure: BrowserEngineFailure) {
    super(failure.message);
    this.name = 'BrowserEngineError';
  }
}

export const ENGINE_SETUP_COMMAND = 'pan browser setup';
const VERSION_TIMEOUT_MS = 5_000;

/** Chrome for Testing platform name, or null where no build exists. */
export const chromePlatform = (platform: NodeJS.Platform, arch: NodeJS.Architecture) => {
  switch (platform) {
    case 'linux':
      return arch === 'x64' ? 'linux64' : arch === 'arm64' ? 'linux-arm64' : null;
    case 'darwin':
      return arch === 'arm64' ? 'mac-arm64' : arch === 'x64' ? 'mac-x64' : null;
    case 'win32':
      // There is no Windows arm64 build; Windows on Arm runs the x64 one under emulation.
      return arch === 'ia32' ? 'win32' : arch === 'x64' || arch === 'arm64' ? 'win64' : null;
    default:
      return null;
  }
};

let cachedLibc: 'gnu' | 'musl' | undefined;

/** The C library, read once per process (`process.report` builds a full diagnostic report). */
function linuxLibc(): 'gnu' | 'musl' {
  cachedLibc ??= readLinuxLibc();
  return cachedLibc;
}

function readLinuxLibc(): 'gnu' | 'musl' {
  try {
    const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: unknown } } | undefined;
    return typeof report?.header?.glibcVersionRuntime === 'string' ? 'gnu' : 'musl';
  } catch {
    return 'musl';
  }
}

export interface BrowserEngineDeps {
  readonly config: NormalizedBrowserConfig;
  /** Playwright's Chromium path; throws when playwright-core cannot be loaded. */
  readonly executablePath: () => string;
  /** Resolves when `path` is an executable file. */
  readonly access: (path: string) => Promise<void>;
  readonly platform: NodeJS.Platform;
  readonly arch: NodeJS.Architecture;
  readonly libc: () => 'gnu' | 'musl';
  readonly uid: number | undefined;
  readonly cpuPressure: () => Promise<{ readonly saturated: boolean }>;
  readonly memoryPressure: () => Promise<{ readonly band: string }>;
  /** playwright-core's browsers.json text. */
  readonly readBrowsersJson: () => Promise<string>;
  /** Output of `<executable> --version`; rejects on failure or after 5 s. */
  readonly execVersion: (executable: string) => Promise<string>;
  /** Explains a launch failure (ported diagnoseLaunchFailure). */
  readonly diagnose: (input: { executable: string; output: string }) => Promise<PreviewBrowserHostError | undefined>;
}

const VERSION_CACHE_TTL_MS = 10 * 60_000;
/** How long a failed `--version` run is kept before the next spawn (PAN-6042 D-22). */
export const VERSION_FAILURE_TTL_MS = 60_000;

/**
 * Cache `run` per executable path: a success for 10 minutes, a failure for
 * 60 s. `GET /api/browser/status` is read:state, so agents may poll it; without
 * the failure TTL a broken external engine would spawn on every poll.
 */
export function createVersionCache(
  run: (executable: string) => Promise<string>,
): (executable: string) => Promise<string> {
  const cache = new Map<string, { at: number; ttl: number; value: Promise<string> }>();
  return (executable) => {
    const now = Date.now();
    const cached = cache.get(executable);
    if (cached && now - cached.at < cached.ttl) return cached.value;
    const value = run(executable);
    cache.set(executable, { at: now, ttl: VERSION_CACHE_TTL_MS, value });
    value.catch(() => {
      if (cache.get(executable)?.value === value) {
        cache.set(executable, { at: Date.now(), ttl: VERSION_FAILURE_TTL_MS, value });
      }
    });
    return value;
  };
}

const cachedExecVersion = createVersionCache((executable) =>
  execFileAsync(executable, ['--version'], { timeout: VERSION_TIMEOUT_MS }).then(
    ({ stdout, stderr }) => `${stdout}${stderr}`,
  ),
);

function playwrightPackageDir(): string {
  return dirname(requirePlaywright.resolve('playwright-core/package.json'));
}

/** The real host; `overrides` replace single dependencies. */
export function defaultEngineDeps(
  config: NormalizedBrowserConfig,
  overrides: Partial<BrowserEngineDeps> = {},
): BrowserEngineDeps {
  const uid = process.getuid?.();
  const platform = process.platform;
  return {
    config,
    executablePath: () =>
      (requirePlaywright('playwright-core') as typeof import('playwright-core')).chromium.executablePath(),
    access: (path) => access(path, constants.X_OK),
    platform,
    arch: process.arch,
    libc: linuxLibc,
    uid,
    cpuPressure: assessCpuPressure,
    memoryPressure: assessMemoryPressure,
    // The exports map blocks a direct require of browsers.json, so read it beside package.json.
    readBrowsersJson: () => readFile(join(playwrightPackageDir(), 'browsers.json'), 'utf8'),
    execVersion: (executable) => cachedExecVersion(executable),
    diagnose: (input) =>
      Effect.runPromise(
        diagnoseLaunchFailure({ ...input, setupCommand: browserSetupCommand() }).pipe(
          Effect.provideService(HostProcess.UserId, uid),
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provide(NodeServicesLayer),
        ),
      ),
    ...overrides,
  };
}

function failure(
  reason: BrowserEngineFailureReason,
  message: string,
  fixCommand: string | null = null,
  libraries?: readonly string[],
): BrowserEngineFailure {
  return libraries === undefined
    ? { ok: false, reason, message, fixCommand }
    : { ok: false, reason, message, fixCommand, libraries };
}

async function isExecutable(deps: BrowserEngineDeps, path: string): Promise<boolean> {
  try {
    await deps.access(path);
    return true;
  } catch {
    return false;
  }
}

async function bundledVersion(deps: BrowserEngineDeps): Promise<string | null> {
  try {
    const parsed = JSON.parse(await deps.readBrowsersJson()) as {
      browsers?: Array<{ name?: unknown; browserVersion?: unknown }>;
    };
    const entry = parsed.browsers?.find((browser) => browser.name === 'chromium');
    return typeof entry?.browserVersion === 'string' ? entry.browserVersion : null;
  } catch {
    return null;
  }
}

async function externalVersion(deps: BrowserEngineDeps, executable: string): Promise<string | null> {
  try {
    return /\d+(?:\.\d+){3}/.exec(await deps.execVersion(executable))?.[0] ?? null;
  } catch {
    return null;
  }
}

function rootFailure(): BrowserEngineFailure {
  return failure('running_as_root', new PreviewBrowserRootError().message);
}

const EXECUTABLE_NOT_FOUND_MESSAGE =
  'browser.engine is external, but browser.executable is missing or not executable: set browser.executable in ~/.overdeck/config.yaml to an absolute path.';

/** Which engine the host would launch, or why it cannot launch one (D-4, D-5). */
export async function resolveEngine(deps: BrowserEngineDeps): Promise<BrowserEngineResolution> {
  const { config } = deps;
  const platformName = chromePlatform(deps.platform, deps.arch);
  const bundledSupported = platformName !== null && !(deps.platform === 'linux' && deps.libc() === 'musl');

  let found: { provider: BrowserEngineProvider; executablePath: string } | null = null;
  if (config.engine !== 'external') {
    if (bundledSupported) {
      let bundledPath: string;
      try {
        bundledPath = deps.executablePath();
      } catch (error) {
        return failure(
          'driver_missing',
          `Overdeck could not load its browser engine driver, playwright-core (${firstLine(error)}). The desktop app does not bundle the engine driver yet; run Overdeck from its npm install, or reinstall it.`,
        );
      }
      if (await isExecutable(deps, bundledPath)) found = { provider: 'bundled', executablePath: bundledPath };
    } else if (config.engine === 'bundled') {
      return unsupportedPlatform(deps);
    }
  }
  if (found === null && config.engine !== 'bundled') {
    if (config.executable !== null && (await isExecutable(deps, config.executable))) {
      found = { provider: 'external', executablePath: config.executable };
    } else if (config.engine === 'external') {
      return failure('executable_not_found', EXECUTABLE_NOT_FOUND_MESSAGE);
    }
  }
  if (found === null) {
    if (!bundledSupported) return unsupportedPlatform(deps);
    return failure(
      'engine_not_installed',
      "Overdeck's browser engine (Chromium) is not installed. Run `pan browser setup` to download it.",
      ENGINE_SETUP_COMMAND,
    );
  }
  if (deps.uid === 0 && config.sandbox) return rootFailure();
  const version =
    found.provider === 'bundled' ? await bundledVersion(deps) : await externalVersion(deps, found.executablePath);
  return { ok: true, ...found, version };
}

function unsupportedPlatform(deps: BrowserEngineDeps): BrowserEngineFailure {
  const where = deps.platform === 'linux' && deps.libc() === 'musl' ? 'linux (musl)' : `${deps.platform}-${deps.arch}`;
  return failure(
    'unsupported_platform',
    `Playwright has no Chromium build for ${where}. Install Chromium yourself, then set browser.engine: external and browser.executable in ~/.overdeck/config.yaml.`,
  );
}

/**
 * D-13: refuse a cold engine launch under CPU saturation or hard memory pressure unless
 * forced. Opening a tab in a running engine never calls this.
 */
export async function assertLaunchHeadroom(
  options: { readonly force?: boolean },
  deps: Pick<BrowserEngineDeps, 'cpuPressure' | 'memoryPressure'>,
): Promise<void> {
  if (options.force === true) return;
  const [cpu, memory] = await Promise.all([deps.cpuPressure(), deps.memoryPressure()]);
  if (!cpu.saturated && memory.band !== 'hard') return;
  const what = cpu.saturated ? 'the CPU is saturated' : 'memory is under hard pressure';
  throw new BrowserEngineError(
    failure(
      'resource_pressure',
      `Overdeck did not start the browser engine because ${what}. Try again when the machine is less busy, or force the launch (--force, or force: true).`,
    ),
  );
}

/** Maps a Playwright launch error to a failure reason, through the ported diagnoseLaunchFailure. */
export async function classifyLaunchFailure(
  cause: unknown,
  executable: string,
  deps: Pick<BrowserEngineDeps, 'diagnose'>,
): Promise<BrowserEngineFailure> {
  const output = cause instanceof Error ? cause.message : String(cause);
  let diagnosed: PreviewBrowserHostError | undefined;
  try {
    diagnosed = await deps.diagnose({ executable, output });
  } catch {
    diagnosed = undefined;
  }
  switch (diagnosed?._tag) {
    case 'PreviewBrowserRootError':
      return failure('running_as_root', diagnosed.message);
    case 'PreviewBrowserSandboxError':
      return failure('sandbox_blocked', diagnosed.message, diagnosed.setupCommand);
    case 'PreviewBrowserLibrariesError':
      return failure('missing_libraries', diagnosed.message, diagnosed.setupCommand, diagnosed.libraries);
    default:
      return failure('launch_failed', `Chromium failed to start: ${firstLine(cause)}`);
  }
}

function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split('\n').find((line) => line.trim().length > 0)?.trim() ?? text;
}
