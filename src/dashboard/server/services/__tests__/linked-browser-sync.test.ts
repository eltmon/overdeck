import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { hostHarness, settle, stopServerBrowser } from '../../../../lib/browser/__tests__/browser-host-fakes.js';
import { browserHostLinkSeam, type BrowserHostLinkSeam } from '../../../../lib/browser/server-browser.js';
import { LinkedBrowserSync } from '../linked-browser-sync.js';

// PAN-6047 WI-15 (§5.8): reload on reconnect, clean up on unlink.

afterEach(async () => {
  await stopServerBrowser();
});

const tab = (tabId: string, environmentId: string | null, code: number | null): BrowserTabSnapshot =>
  ({
    tabId,
    owner: { kind: 'issue', issueId: 'PAN-1' },
    profileId: 'default',
    executionHost: environmentId === null ? { kind: 'local' } : { kind: 'linked', environmentId, label: environmentId },
    navStatus: code === null ? { _tag: 'Success', url: 'http://localhost:3000/', title: '' } : { _tag: 'LoadFailed', url: 'http://localhost:3000/', title: '', code, description: 'x' },
    lifecycle: { _tag: 'Live' },
  }) as unknown as BrowserTabSnapshot;

function fakeHost(tabs: BrowserTabSnapshot[]) {
  const reloadTab = vi.fn(async () => undefined);
  const closeEnvironment = vi.fn(async () => undefined);
  const host: BrowserHostLinkSeam = { listTabs: async () => tabs, reloadTab, closeEnvironment };
  return { host, reloadTab, closeEnvironment };
}

describe('LinkedBrowserSync', () => {
  it("reloads only the reconnected environment's tunnel failures, each once per connection", async () => {
    const { host, reloadTab } = fakeHost([
      tab('a', 'env-1', -130),
      tab('b', 'env-1', -120),
      tab('c', 'env-1', -102),
      tab('d', 'env-1', null),
      tab('e', 'env-2', -130),
      tab('f', null, -130),
    ]);
    const sync = new LinkedBrowserSync({ host: () => host, stopEnvironment: vi.fn(), warn: vi.fn() });
    await sync.onConnect({ environmentId: 'env-1' });
    expect(reloadTab.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
    await sync.onHeartbeat({ environmentId: 'env-1' });
    expect(reloadTab).toHaveBeenCalledTimes(2);
    await sync.onConnect({ environmentId: 'env-1' });
    expect(reloadTab).toHaveBeenCalledTimes(4);
  });

  it('stops the SOCKS servers and closes the partitions of an unlinked environment', async () => {
    const { host, closeEnvironment } = fakeHost([tab('a', 'env-1', null), tab('b', 'env-2', null)]);
    const stopEnvironment = vi.fn();
    const sync = new LinkedBrowserSync({ host: () => host, stopEnvironment, warn: vi.fn() });
    await sync.prune(['env-2']);
    expect(stopEnvironment.mock.calls).toEqual([['env-1']]);
    expect(closeEnvironment.mock.calls).toEqual([['env-1']]);
    await sync.prune(['env-2']);
    expect(stopEnvironment).toHaveBeenCalledTimes(1);
  });

  it("marks an unlinked environment's tabs Unloaded{restored} in the real host, and refuses to load them", async () => {
    const LAPTOP = { kind: 'linked', environmentId: 'env-lap', label: 'laptop' } as const;
    let linked = true;
    const harness = hostHarness({ deps: { validateExecutionHost: (host) => host, linkLabel: () => (linked ? 'laptop' : null) } });
    const service = await harness.host();
    const opened = await Effect.runPromise(service.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test', executionHost: LAPTOP }));
    const local = await Effect.runPromise(service.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://b.test' }));
    await settle();
    linked = false;
    const sync = new LinkedBrowserSync({ host: browserHostLinkSeam, stopEnvironment: vi.fn(), warn: vi.fn() });
    await sync.prune([]);
    await settle();
    expect((await Effect.runPromise(service.getTab(opened.tabId))).lifecycle).toEqual({ _tag: 'Unloaded', reason: 'restored' });
    expect((await Effect.runPromise(service.getTab(local.tabId))).lifecycle).toEqual({ _tag: 'Live' });
    const refused = await Effect.runPromise(Effect.flip(service.loadTab(opened.tabId)));
    expect(refused).toMatchObject({ _tag: 'BrowserExecutionHostError', reason: 'execution_host_gone' });
    expect(refused.message).toBe('This tab browsed through a machine that is no longer linked. Open it on this machine instead.');
    expect((await Effect.runPromise(service.getTab(opened.tabId))).navStatus).toMatchObject({ _tag: 'LoadFailed' });
  });

  it('ensures the browser bridge on descriptor and heartbeat, and prunes it with the links (WI-20)', async () => {
    const bridge = { ensure: vi.fn(async () => undefined), prune: vi.fn() };
    const sync = new LinkedBrowserSync({ host: () => fakeHost([]).host, stopEnvironment: vi.fn(), warn: vi.fn(), bridge });
    const link = { environmentId: 'env-a', label: 'laptop', access: 'operator', revokedAt: null };
    await sync.onConnect(link);
    await sync.onHeartbeat(link);
    expect(bridge.ensure.mock.calls).toEqual([
      [{ environmentId: 'env-a', label: 'laptop', access: 'operator', revokedAt: null }, { descriptor: true }],
      [{ environmentId: 'env-a', label: 'laptop', access: 'operator', revokedAt: null }, { descriptor: false }],
    ]);
    await sync.prune(['env-a']);
    expect(bridge.prune).toHaveBeenCalledWith(['env-a']);
  });
});
