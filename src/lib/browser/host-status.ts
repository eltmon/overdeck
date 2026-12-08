/**
 * The browser host's status (PAN-6037, PRD §5.5): engine state, tabs and Memory Saver, as
 * `GET /api/browser/status` answers it. Split out of server-browser.ts by PAN-6044 to keep that
 * file under its size cap; the host passes its current state in.
 */
import type { BrowserHostStatus } from '@overdeck/contracts';

import type { NormalizedBrowserConfig } from '../config-yaml/browser.js';
import { resolveEngine, type BrowserEngineDeps, type BrowserEngineFailure, type BrowserEngineReady } from './engine.js';
import { installingFailure, type BrowserEngineInstaller } from './engine-installer.js';
import { browserSetupCommand } from './preview-browser-host.js';

export async function readHostStatus(input: {
  readonly config: NormalizedBrowserConfig;
  readonly totalTabs: number;
  readonly liveTabs: number;
  readonly serverEpoch: string;
  /** The running engine, or null. */
  readonly engine: BrowserEngineReady | null;
  /** The last launch failure, or null. */
  readonly lastFailure: BrowserEngineFailure | null;
  readonly deps: {
    readonly hasFonts: () => Promise<boolean>;
    readonly engineDeps: (config: NormalizedBrowserConfig) => BrowserEngineDeps;
    readonly sandboxBlocked: (executable: string) => Promise<boolean>;
    /** PAN-6336: the engine install job; absent when the host has no installer. */
    readonly engineInstaller?: Pick<BrowserEngineInstaller, 'state'>;
  };
}): Promise<BrowserHostStatus> {
  const { config, deps, lastFailure } = input;
  const install = deps.engineInstaller?.state();
  const common = {
    serverEpoch: input.serverEpoch,
    warnings: (await deps.hasFonts().catch(() => true)) ? [] : (['no_fonts'] as Array<'no_fonts'>),
    tabs: { total: input.totalTabs, live: input.liveTabs, maxTabs: config.maxTabs },
    memorySaver: { enabled: config.memorySaver.enabled, idleHours: config.memorySaver.idleHours },
    ...(install ? { install } : {}),
  };
  const running = input.engine;
  if (running) {
    return {
      ...common,
      engine: { ok: true, provider: running.provider, executablePath: running.executablePath, version: running.version, running: true, sandbox: config.sandbox },
    };
  }
  const resolved = await resolveEngine(deps.engineDeps(config));
  let failure: BrowserEngineFailure | null = resolved.ok ? null : resolved;
  if (resolved.ok && config.sandbox && resolved.provider === 'bundled' && (await deps.sandboxBlocked(resolved.executablePath).catch(() => false))) {
    failure = {
      ok: false,
      reason: 'sandbox_blocked',
      message: `This host blocks the sandbox Overdeck's browser runs in (AppArmor on Ubuntu 23.10+). Run \`${browserSetupCommand()}\` on the host once to allow it.`,
      fixCommand: browserSetupCommand(),
    };
  }
  // PAN-6336: while a job runs the engine is installing, even once its executable exists:
  // Playwright extracts the archive before it marks the install complete.
  if (install?._tag === 'Running' && (failure === null || failure.reason === 'engine_not_installed')) {
    failure = installingFailure(install);
  }
  // A launch that failed after resolution says more than resolution does, unless it was only load
  // or an install in progress.
  if (failure === null && lastFailure !== null && lastFailure.reason !== 'resource_pressure' && lastFailure.reason !== 'engine_installing') failure = lastFailure;
  if (failure !== null) {
    return {
      ...common,
      engine: {
        ok: false,
        reason: failure.reason,
        message: failure.message,
        fixCommand: failure.fixCommand,
        ...(failure.libraries === undefined ? {} : { libraries: [...failure.libraries] }),
      },
    };
  }
  const ready = resolved as BrowserEngineReady;
  return {
    ...common,
    engine: { ok: true, provider: ready.provider, executablePath: ready.executablePath, version: ready.version, running: false, sandbox: config.sandbox },
  };
}
