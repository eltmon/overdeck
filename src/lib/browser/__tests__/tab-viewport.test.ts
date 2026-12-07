import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserStreamInput } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import type { ServerTab, ViewerHandle, ViewerOutput } from '../host-types.js';
import { createSqliteTabStore } from '../tab-store.js';
import { applyViewportSize } from '../tab-viewport.js';
import { FakeCdp, hostHarness, settle, stopServerBrowser, type HostHarness } from './browser-host-fakes.js';

// PAN-6039 (WI-8, D-6): the tab's viewport setting and the one order of every size change.

afterEach(async () => {
  await stopServerBrowser();
});

describe('applyViewportSize', () => {
  it('sets the size, then touch, then the zoom, then sends the layout size to viewers', async () => {
    const calls: string[] = [];
    const cdp = new FakeCdp();
    cdp.reply = (method) => {
      calls.push(method);
      return undefined;
    };
    let viewport = { width: 1280, height: 800 };
    const page = {
      viewportSize: () => viewport,
      setViewportSize: async (size: { width: number; height: number }) => {
        calls.push(`setViewportSize ${size.width}x${size.height}`);
        viewport = size;
      },
    };
    const outputs: ViewerOutput[] = [];
    const viewer: ViewerHandle = { id: 'v', canOperate: true, selectMenu: null, contextPoint: null, push: (output) => void outputs.push(output) };
    const tab = {
      page,
      cdp,
      zoomFactor: 1.5,
      viewerSet: new Set([viewer]),
      closing: false,
      control: { controller: 'v' },
      chrome: { viewportSetting: { _tag: 'Fill' } },
    } as unknown as ServerTab;
    await applyViewportSize(tab, { width: 1500, height: 900 });
    expect(calls).toEqual(['setViewportSize 1500x900', 'Emulation.setTouchEmulationEnabled', 'Emulation.setDeviceMetricsOverride']);
    expect(outputs).toEqual([{ type: 'viewport', width: 1000, height: 600 }]);
  });
});

describe('viewport setting on the host', () => {
  const openLoaded = async (harness: HostHarness) => {
    const host = await harness.host();
    const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
    const page = harness.context.pagesOpened.at(-1)!;
    page.load('https://a.test/', 'A');
    await settle();
    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: snapshot.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
    await settle();
    const send = async (message: BrowserStreamInput) => {
      await Effect.runPromise(viewer.input(message));
      await settle();
    };
    return { host, snapshot, page, viewer, send, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
  };

  it("ignores the controller's resize under a Preset and applies it again back on Fill", async () => {
    const harness = hostHarness();
    const { page, send, host, snapshot, close } = await openLoaded(harness);
    await send({ type: 'adjust', viewport: { _tag: 'Preset', presetId: 'iphone-se', orientation: 'portrait' } });
    expect(page.viewportSize()).toEqual({ width: 375, height: 667 });
    expect((await Effect.runPromise(host.getTab(snapshot.tabId))).viewportSetting).toEqual({
      _tag: 'Preset',
      presetId: 'iphone-se',
      orientation: 'portrait',
    });
    await send({ type: 'resize', width: 1000, height: 700 });
    expect(page.viewportSize()).toEqual({ width: 375, height: 667 });
    await send({ type: 'adjust', viewport: { _tag: 'Fill' } });
    expect(page.viewportSize()).toEqual({ width: 1000, height: 700 });
    await close();
  });

  it('applies touch emulation for a phone preset and not for Freeform', async () => {
    const harness = hostHarness();
    const { page, send, close } = await openLoaded(harness);
    const cdp = harness.context.cdps.get(page)!;
    await send({ type: 'adjust', viewport: { _tag: 'Preset', presetId: 'pixel-7', orientation: 'landscape' } });
    await send({ type: 'adjust', viewport: { _tag: 'Freeform', width: 800, height: 600 } });
    const touch = cdp.sent.filter((entry) => entry.method === 'Emulation.setTouchEmulationEnabled').map((entry) => entry.params);
    expect(touch).toEqual([
      { enabled: true, maxTouchPoints: 5 },
      { enabled: false, maxTouchPoints: 1 },
    ]);
    expect(page.viewportSize()).toEqual({ width: 800, height: 600 });
    await close();
  });

  it('restores a stored Freeform setting when the tab loads after a restart', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pan-6039-viewport-'));
    const originalHome = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
    try {
      const first = hostHarness({ deps: { store: createSqliteTabStore() } });
      const { send, snapshot, close } = await openLoaded(first);
      await send({ type: 'adjust', viewport: { _tag: 'Freeform', width: 800, height: 600 } });
      await close();
      await stopServerBrowser();

      const second = hostHarness({ deps: { store: createSqliteTabStore() } });
      const host = await second.host();
      expect((await Effect.runPromise(host.getTab(snapshot.tabId))).viewportSetting).toEqual({ _tag: 'Freeform', width: 800, height: 600 });
      await Effect.runPromise(host.loadTab(snapshot.tabId));
      await settle();
      expect(second.context.pagesOpened.at(-1)!.viewportSize()).toEqual({ width: 800, height: 600 });
    } finally {
      await stopServerBrowser();
      closeOverdeckDatabase();
      if (originalHome === undefined) delete process.env.OVERDECK_HOME;
      else process.env.OVERDECK_HOME = originalHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('applies the default viewport to a new tab', async () => {
    const harness = hostHarness({ config: { defaultViewport: { _tag: 'Freeform', width: 1024, height: 700 } } });
    const { page, host, snapshot, close } = await openLoaded(harness);
    expect(page.viewportSize()).toEqual({ width: 1024, height: 700 });
    expect((await Effect.runPromise(host.getTab(snapshot.tabId))).viewportSetting).toEqual({ _tag: 'Freeform', width: 1024, height: 700 });
    await close();
  });

  it('sends a viewer that attaches at 200 % zoom the halved layout size', async () => {
    const harness = hostHarness({ deps: { siteDisplay: async () => ({ zoomPercent: 200, appearance: null }) } });
    const { viewer, close } = await openLoaded(harness);
    const outputs = await Effect.runPromise(Queue.clear(viewer.output));
    expect(outputs.filter((output) => output.type === 'viewport').at(-1)).toEqual({ type: 'viewport', width: 640, height: 400 });
    await close();
  });
});
