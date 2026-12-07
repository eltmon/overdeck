import * as NodeEvents from 'node:events';

import { Effect } from 'effect';
import type { BrowserContext } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import { makeExtensionSeams } from '../../host-extension-seams.js';
import { MANAGER_EXTENSION_ID } from '../manager-extension.js';
import { limitBrowserSession } from '../browser-session.js';
import { openPartitionRuntime, type PartitionRuntimeDeps } from '../partition-runtime.js';
import type { StoredExtension, StoredProfileExtension } from '../install-store.js';

// PAN-6048 WI-8: the partition extension runtime (§5.4) with a fake browser session.

const A = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
const B = 'nngceckbapebfimnlniiiahkandclblb';
const MANAGER_DIR = '/root/manager';

const install = (extensionId: string): StoredExtension => ({
  extensionId,
  source: 'webstore',
  sourcePath: null,
  version: '1',
  manifest: {},
  installedAt: 1,
  updatedAt: 1,
});

const row = (extensionId: string, enabled = true): StoredProfileExtension => ({
  profileId: 'default',
  extensionId,
  enabled,
  pinned: false,
  granted: { permissions: [], hostPermissions: [] },
  updatedAt: 1,
});

/** A partition context whose browser session answers `Extensions.loadUnpacked` with the folder's id. */
function fakePartition(options: { failLoads?: ReadonlySet<string> } = {}) {
  const sent: Array<[string, Record<string, unknown> | undefined]> = [];
  const evaluated: unknown[] = [];
  const manager = {
    url: () => `chrome-extension://${MANAGER_EXTENSION_ID}/worker.js`,
    evaluate: vi.fn(async (_fn: unknown, args: unknown) => void evaluated.push(args)),
  };
  let workers: unknown[] = [];
  const session = {
    send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      sent.push([method, params]);
      if (method !== 'Extensions.loadUnpacked') return {};
      const path = String(params?.path);
      const id = path === MANAGER_DIR ? MANAGER_EXTENSION_ID : path.split('/').at(-1);
      if (options.failLoads?.has(id ?? '')) throw new Error(`Could not load ${id}: Manifest file is missing.`);
      if (id === MANAGER_EXTENSION_ID) workers = [manager];
      return { id };
    }),
    detach: vi.fn(async () => undefined),
  };
  const events = new NodeEvents.EventEmitter();
  const context = {
    browser: () => ({ newBrowserCDPSession: async () => session }),
    serviceWorkers: () => workers,
    waitForEvent: vi.fn(async () => {
      if (workers.length === 0) throw new Error('timed out');
      return workers[0];
    }),
    on: (event: string, listener: () => void) => events.on(event, listener),
    off: (event: string, listener: () => void) => events.off(event, listener),
    close: () => events.emit('close'),
  };
  return {
    context: context as unknown as BrowserContext & { close: () => void },
    session,
    sent,
    evaluated,
    dropWorkers: () => {
      workers = [];
    },
  };
}

function deps(rows: StoredProfileExtension[], overrides: Partial<PartitionRuntimeDeps> = {}): PartitionRuntimeDeps {
  return {
    store: {
      listProfileStates: async () => rows,
      getInstall: async (extensionId) => install(extensionId),
      getProfileState: async () => null,
    },
    decide: async () => ({ enabled: true, locked: false, message: null }),
    root: '/root',
    prepare: vi.fn(async ({ extensionId }) => ({ directory: `/prep/${extensionId}`, extensionId, manifest: {} })),
    writeManager: async () => MANAGER_DIR,
    warn: () => undefined,
    workerWaitMs: 50,
    linkNativeHosts: vi.fn(async () => undefined),
    ...overrides,
  };
}

const loads = (sent: Array<[string, Record<string, unknown> | undefined]>) =>
  sent.filter(([method]) => method === 'Extensions.loadUnpacked').map(([, params]) => params?.path);

describe('openPartitionRuntime (PAN-6048 §5.4)', () => {
  it('loads the manager, then every extension on in the profile', async () => {
    const partition = fakePartition();
    const runtime = await openPartitionRuntime(partition.context, 'default', deps([row(A), row(B), row(MANAGER_EXTENSION_ID), row('x'.repeat(32), false)]));
    expect(loads(partition.sent)).toEqual([MANAGER_DIR, `/prep/${A}`, `/prep/${B}`]);
    expect(runtime.status()).toEqual({ profileId: 'default', state: 'loaded', message: null });
    expect(runtime.extensions().map((extension) => [extension.extensionId, extension.running])).toEqual([
      [A, true],
      [B, true],
    ]);
  });

  it('is unsupported with the error text when the manager does not load, and loads nothing else', async () => {
    const partition = fakePartition({ failLoads: new Set([MANAGER_EXTENSION_ID]) });
    const runtimeDeps = deps([row(A)]);
    const runtime = await openPartitionRuntime(partition.context, 'default', runtimeDeps);
    expect(runtime.status().state).toBe('unsupported');
    expect(runtime.status().message).toContain('This browser engine cannot load extensions:');
    expect(runtime.status().message).toContain('Manifest file is missing');
    expect(loads(partition.sent)).toEqual([MANAGER_DIR]);
    expect(runtimeDeps.prepare).not.toHaveBeenCalled();
    await expect(runtime.enable(A)).rejects.toMatchObject({ code: 'engine_unsupported' });
  });

  it('keeps loading when one extension fails and reports it with load_failed', async () => {
    const partition = fakePartition({ failLoads: new Set([A]) });
    const runtime = await openPartitionRuntime(partition.context, 'default', deps([row(A), row(B)]));
    expect(loads(partition.sent)).toEqual([MANAGER_DIR, `/prep/${A}`, `/prep/${B}`]);
    const [first, second] = runtime.extensions();
    expect(first).toMatchObject({ extensionId: A, running: false, failure: { code: 'load_failed' } });
    expect(first?.failure?.message).toContain('Chromium could not load the extension.');
    expect(second).toMatchObject({ extensionId: B, running: true, failure: null });
  });

  it('turns every extension off through the manager when the switch goes off, without uninstalling', async () => {
    const partition = fakePartition();
    const runtime = await openPartitionRuntime(partition.context, 'default', deps([row(A), row(B)]));
    await runtime.setAllEnabled(false, 'Browser extensions are off.');
    expect(partition.evaluated).toEqual([
      [A, false],
      [B, false],
    ]);
    expect(partition.sent.some(([method]) => method === 'Extensions.uninstall')).toBe(false);
    expect(runtime.status()).toEqual({ profileId: 'default', state: 'off', message: 'Browser extensions are off.' });

    await runtime.setAllEnabled(true);
    expect(partition.evaluated.slice(2)).toEqual([
      [A, true],
      [B, true],
    ]);
    expect(runtime.status().state).toBe('loaded');
  });

  it('turns one off and on through the manager, reloads from the prepared folder and removes with uninstall', async () => {
    const partition = fakePartition();
    const runtimeDeps = deps([row(A)]);
    const runtime = await openPartitionRuntime(partition.context, 'default', runtimeDeps);
    await runtime.disable(A);
    await runtime.enable(A);
    expect(partition.evaluated).toEqual([
      [A, false],
      [A, true],
    ]);
    await runtime.reload(A);
    expect(loads(partition.sent)).toEqual([MANAGER_DIR, `/prep/${A}`, `/prep/${A}`]);
    expect(runtimeDeps.prepare).toHaveBeenCalledTimes(2);
    await runtime.enable(B);
    expect(loads(partition.sent).at(-1)).toBe(`/prep/${B}`);
    await runtime.remove(A);
    expect(partition.sent.at(-1)).toEqual(['Extensions.uninstall', { id: A }]);
    expect(runtime.extensions().map((extension) => extension.extensionId)).toEqual([B]);
  });

  it('loads the manager again when its worker went away', async () => {
    const partition = fakePartition();
    const runtime = await openPartitionRuntime(partition.context, 'default', deps([row(A)]));
    partition.dropWorkers();
    await runtime.disable(A);
    expect(loads(partition.sent)).toEqual([MANAGER_DIR, `/prep/${A}`, MANAGER_DIR]);
    expect(partition.evaluated).toEqual([[A, false]]);
  });

  it('loads nothing but the manager when the switch is off', async () => {
    const partition = fakePartition();
    const runtime = await openPartitionRuntime(
      partition.context,
      'default',
      deps([row(A)], { decide: async () => ({ enabled: false, locked: true, message: 'Acme IT turned off browser extensions on this machine.' }) }),
    );
    expect(loads(partition.sent)).toEqual([MANAGER_DIR]);
    expect(runtime.status()).toEqual({ profileId: 'default', state: 'off', message: 'Acme IT turned off browser extensions on this machine.' });
    await expect(runtime.enable(A)).rejects.toMatchObject({ code: 'extensions_off' });
  });

  it('links the native hosts of the extensions on in the profile, and none when the switch is off (D-18)', async () => {
    const on = deps([row(A), row(B, false)]);
    await openPartitionRuntime(fakePartition().context, 'default', on);
    expect(on.linkNativeHosts).toHaveBeenCalledWith('default', [A]);
    const off = deps([row(A)], { decide: async () => ({ enabled: false, locked: false, message: null }) });
    await openPartitionRuntime(fakePartition().context, 'default', off);
    expect(off.linkNativeHosts).toHaveBeenCalledWith('default', []);
  });

  it('runs live operations one at a time', async () => {
    const partition = fakePartition();
    const runtime = await openPartitionRuntime(partition.context, 'default', deps([]));
    const order: string[] = [];
    let release: () => void = () => undefined;
    const first = runtime.withLock(async () => {
      order.push('first:start');
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      order.push('first:end');
    });
    const second = runtime.withLock(async () => void order.push('second'));
    await Promise.resolve();
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['first:start', 'first:end', 'second']);
  });
});

describe('limitBrowserSession (D-14)', () => {
  it('sends Extensions.*, Target.getTargets and Target.closeTarget only', async () => {
    const send = vi.fn(async () => ({}));
    const session = limitBrowserSession({ send, detach: async () => undefined } as never);
    await session.send('Extensions.uninstall', { id: A });
    await session.send('Target.getTargets');
    await session.send('Target.closeTarget', { targetId: 't' });
    await expect(session.send('Target.attachToTarget', { targetId: 't' })).rejects.toThrow('does not send Target.attachToTarget');
    await expect(session.send('Runtime.evaluate')).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(3);
  });
});

describe('makeExtensionSeams', () => {
  it('opens a runtime per eligible partition, marks Incognito and Agents ineligible, ignores isolated contexts and drops on close', async () => {
    const seams = makeExtensionSeams({ warn: () => undefined, runtimeDeps: deps([row(A)]) });
    const isolated = fakePartition();
    await seams.onContextOpen(isolated.context, 'default', 'isolation-1');
    expect(isolated.sent).toEqual([]);

    const incognito = fakePartition();
    await seams.onContextOpen(incognito.context, 'incognito', undefined);
    await seams.onContextOpen(fakePartition().context, 'agents', undefined);
    expect((await Effect.runPromise(seams.service.extensionRuntime('incognito')))?.status().state).toBe('ineligible');
    expect((await Effect.runPromise(seams.service.extensionRuntime('agents')))?.status().state).toBe('ineligible');
    expect(incognito.sent).toEqual([]);

    const partition = fakePartition();
    await seams.onContextOpen(partition.context, 'default', undefined);
    expect((await Effect.runPromise(seams.service.extensionRuntime('default')))?.status().state).toBe('loaded');
    expect((await Effect.runPromise(seams.service.extensionRuntimes)).map((runtime) => runtime.profileId).sort()).toEqual([
      'agents',
      'default',
      'incognito',
    ]);

    partition.context.close();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(await Effect.runPromise(seams.service.extensionRuntime('default'))).toBeNull();
    expect(partition.session.detach).toHaveBeenCalled();
    expect(partition.sent.some(([method]) => method === 'Extensions.uninstall')).toBe(false);
  });
});

describe('makeExtensionSeams onEngineStarted (D-20)', () => {
  it('calls listeners when the first partition opens, and at once when one is already open', async () => {
    const seams = makeExtensionSeams({ warn: () => undefined, runtimeDeps: deps([]) });
    const early = vi.fn();
    await Effect.runPromise(seams.service.onEngineStarted(early));
    expect(early).not.toHaveBeenCalled();
    await seams.onContextOpen(fakePartition().context, 'default', undefined);
    expect(early).toHaveBeenCalledTimes(1);
    await seams.onContextOpen(fakePartition().context, 'p-0a1b2c3d', undefined);
    expect(early).toHaveBeenCalledTimes(1);
    const late = vi.fn();
    await Effect.runPromise(seams.service.onEngineStarted(late));
    expect(late).toHaveBeenCalledTimes(1);
  });
});
