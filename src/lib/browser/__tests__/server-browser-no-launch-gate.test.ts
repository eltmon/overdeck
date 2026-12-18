import type { BrowserTabOwner } from '@overdeck/contracts';
import { Effect } from 'effect';
import type { BrowserContext } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { assessCpuPressure } from '../../cloister/cpu-pressure.js';
import { assessMemoryPressure } from '../../cloister/memory-governor.js';
import { defaultEngineDeps } from '../engine.js';
import { fakeEngineDeps, hostHarness, settle, stopServerBrowser } from './browser-host-fakes.js';

// The real engine-deps defaults with every fake on top, so a default that reads pressure reaches the mocks.
const realDefaults = () => hostHarness({ deps: { engineDeps: (config) => defaultEngineDeps(config, fakeEngineDeps(config)) } });

// PAN-6435: a busy machine never stops the browser engine from starting.
vi.mock('../../cloister/cpu-pressure.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../cloister/cpu-pressure.js')>()),
  assessCpuPressure: vi.fn(async () => ({ saturated: true, signal: 'psi-some-avg60', reading: 95, threshold: 50, psiSomeAvg10: 95 })),
}));
vi.mock('../../cloister/memory-governor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../cloister/memory-governor.js')>()),
  assessMemoryPressure: vi.fn(async () => ({ band: 'hard' })),
}));

const issue: BrowserTabOwner = { kind: 'issue', issueId: 'PAN-6435' };

afterEach(async () => {
  await stopServerBrowser();
});

describe('the browser engine never gates a launch on CPU or memory pressure (PAN-6435)', () => {
  it('starts a cold engine under a saturated CPU and hard memory pressure', async () => {
    const harness = realDefaults();
    const tab = await Effect.runPromise((await harness.host()).openTab({ owner: issue, url: 'https://a.test' }));
    expect(tab.tabId).toBeDefined();
    expect(harness.createContexts).toHaveBeenCalledTimes(1);
    expect(assessCpuPressure).not.toHaveBeenCalled();
    expect(assessMemoryPressure).not.toHaveBeenCalled();
  });

  it('opens a cold non-default partition under the same pressure', async () => {
    const harness = realDefaults();
    await Effect.runPromise((await harness.host()).openTab({ owner: issue, url: 'https://a.test' }));
    const tab = await Effect.runPromise((await harness.host()).openTab({ owner: issue, profileId: 'p-1' }));
    expect(tab.profileId).toBe('p-1');
    expect(harness.contextOpens.get('p-1')).toBe(1);
    expect(assessCpuPressure).not.toHaveBeenCalled();
    expect(assessMemoryPressure).not.toHaveBeenCalled();
  });

  it('relaunches a partition closed unexpectedly under the same pressure', async () => {
    const harness = realDefaults();
    const tab = await Effect.runPromise((await harness.host()).openTab({ owner: issue, profileId: 'p-1' }));
    await settle();
    const context = harness.contexts.get('p-1')!;
    await context.close();
    harness.contextsOptions()!.onContextClose!(context as unknown as BrowserContext);
    await settle();
    await Effect.runPromise((await harness.host()).loadTab(tab.tabId));
    expect(harness.contextOpens.get('p-1')).toBe(2);
    expect(assessCpuPressure).not.toHaveBeenCalled();
    expect(assessMemoryPressure).not.toHaveBeenCalled();
  });
});
