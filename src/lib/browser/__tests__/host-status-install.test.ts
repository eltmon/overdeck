import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { type BrowserTabOwner, type BrowserEngineInstall } from '@overdeck/contracts';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { installingFailure } from '../engine-installer.js';
import type { BrowserEngineFailure, BrowserEngineResolution } from '../engine.js';
import { readHostStatus } from '../host-status.js';
import { ServerBrowser } from '../server-browser.js';
import { fakeEngineDeps, hostHarness, stopServerBrowser } from './browser-host-fakes.js';

const MISSING = {
  access: async () => {
    throw new Error('missing');
  },
};

const running = (progress: number | null): BrowserEngineInstall => ({
  _tag: 'Running',
  trigger: 'first-use',
  startedAt: '2026-12-08T10:00:00.000Z',
  progress,
});

function statusInput(options: {
  readonly engine?: Parameters<typeof fakeEngineDeps>[1];
  readonly install?: BrowserEngineInstall;
  readonly lastFailure?: BrowserEngineFailure | null;
}) {
  return {
    config: DEFAULT_NORMALIZED_BROWSER,
    totalTabs: 0,
    liveTabs: 0,
    serverEpoch: 'epoch',
    engine: null,
    lastFailure: options.lastFailure ?? null,
    deps: {
      hasFonts: async () => true,
      engineDeps: (config: typeof DEFAULT_NORMALIZED_BROWSER) => fakeEngineDeps(config, options.engine),
      sandboxBlocked: async () => false,
      ...(options.install ? { engineInstaller: { state: () => options.install! } } : {}),
    },
  };
}

afterEach(async () => {
  await stopServerBrowser();
});

describe('readHostStatus with an engine install (PAN-6336)', () => {
  it('reports engine_installing with the progress while a job runs and the engine is missing', async () => {
    const status = await readHostStatus(statusInput({ engine: MISSING, install: running(42) }));
    expect(status.engine).toMatchObject({ ok: false, reason: 'engine_installing', fixCommand: null });
    if (!status.engine.ok) expect(status.engine.message).toContain('42%');
    expect(status.install).toMatchObject({ _tag: 'Running', progress: 42 });
  });

  it('keeps reporting installing while the job runs even once the executable exists', async () => {
    const status = await readHostStatus(statusInput({ install: running(99) }));
    expect(status.engine).toMatchObject({ ok: false, reason: 'engine_installing' });
  });

  it('ignores a stale engine_installing launch failure once the engine is ready', async () => {
    const status = await readHostStatus(
      statusInput({ install: { _tag: 'Idle' }, lastFailure: installingFailure(running(null)) }),
    );
    expect(status.engine).toMatchObject({ ok: true, running: false });
  });

  it('reports engine_not_installed and the failed job after a failed install', async () => {
    const failed: BrowserEngineInstall = {
      _tag: 'Failed',
      trigger: 'first-use',
      startedAt: '2026-12-08T10:00:00.000Z',
      finishedAt: '2026-12-08T10:01:00.000Z',
      message: 'offline',
    };
    const status = await readHostStatus(statusInput({ engine: MISSING, install: failed }));
    expect(status.engine).toMatchObject({ ok: false, reason: 'engine_not_installed', fixCommand: null });
    expect(status.install).toEqual(failed);
  });

  it('omits install when the host has no installer', async () => {
    const status = await readHostStatus(statusInput({ engine: MISSING }));
    expect(status).not.toHaveProperty('install');
  });
});

describe('ServerBrowser first-use install (PAN-6336)', () => {
  const issue: BrowserTabOwner = { kind: 'issue', issueId: 'PAN-1' };

  it('fails openTab with engine_installing and asks the installer once', async () => {
    let installing = false;
    const refusal = vi.fn((resolution: BrowserEngineResolution) => {
      if (resolution.ok || resolution.reason !== 'engine_not_installed') return resolution.ok ? null : resolution;
      installing = true;
      return installingFailure(running(null));
    });
    const fake = { state: (): BrowserEngineInstall => (installing ? running(null) : { _tag: 'Idle' }), refusal };
    const harness = hostHarness({ engine: MISSING, deps: { engineInstaller: fake } });
    const refused = await harness.run(
      Effect.gen(function* () {
        return yield* (yield* ServerBrowser).openTab({ owner: issue });
      }).pipe(Effect.flip),
    );
    expect(refused).toMatchObject({ _tag: 'BrowserUnavailableError', reason: 'engine_installing', fixCommand: null });
    expect(refusal).toHaveBeenCalledTimes(1);
    expect(refusal.mock.calls[0]?.[0]).toMatchObject({ reason: 'engine_not_installed' });
    expect(harness.createContexts).not.toHaveBeenCalled();

    const status = await harness.run(
      Effect.gen(function* () {
        return yield* (yield* ServerBrowser).status;
      }),
    );
    expect(status.engine).toMatchObject({ ok: false, reason: 'engine_installing' });
    expect(status.install).toMatchObject({ _tag: 'Running' });
  });

  it('does not launch an engine that resolves while an install job still runs', async () => {
    const fake = {
      state: (): BrowserEngineInstall => running(80),
      refusal: vi.fn(() => installingFailure(running(80))),
    };
    const harness = hostHarness({ deps: { engineInstaller: fake } });
    const refused = await harness.run(
      Effect.gen(function* () {
        return yield* (yield* ServerBrowser).openTab({ owner: issue });
      }).pipe(Effect.flip),
    );
    expect(refused).toMatchObject({ _tag: 'BrowserUnavailableError', reason: 'engine_installing' });
    expect(fake.refusal.mock.calls[0]?.[0]).toMatchObject({ ok: true });
    expect(harness.createContexts).not.toHaveBeenCalled();
  });
});
