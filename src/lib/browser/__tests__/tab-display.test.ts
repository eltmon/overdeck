import type { BrowserStreamInput } from '@overdeck/contracts';
import { Effect, Exit, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { stepZoomPercent } from '../tab-display.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from './browser-host-fakes.js';

// PAN-6039 (WI-9, D-5): zoom and appearance per site, applied to every live tab of the site.

afterEach(async () => {
  await stopServerBrowser();
});

async function openOn(harness: HostHarness, url: string, profileId = 'default') {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url, profileId }));
  const context = profileId === 'default' ? harness.context : harness.contexts.get(profileId)!;
  const page = context.pagesOpened.at(-1)!;
  page.load(url, 'Page');
  await settle();
  return { snapshot, page, cdp: context.cdps.get(page)! };
}

async function viewerOf(harness: HostHarness, tabId: string) {
  const host = await harness.host();
  const scope = await Effect.runPromise(Scope.make());
  const viewer = await Effect.runPromise(
    host.attachViewer({ tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
  );
  await settle();
  return {
    send: async (message: BrowserStreamInput) => {
      await Effect.runPromise(viewer.input(message));
      await settle();
    },
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

const zoomOf = async (harness: HostHarness, tabId: string) => (await Effect.runPromise((await harness.host()).getTab(tabId))).zoomPercent;

describe('stepZoomPercent', () => {
  it('steps through the presets and holds at 25 % and 500 %', () => {
    expect(stepZoomPercent(100, 'in')).toBe(110);
    expect(stepZoomPercent(100, 'out')).toBe(90);
    expect(stepZoomPercent(500, 'in')).toBe(500);
    expect(stepZoomPercent(25, 'out')).toBe(25);
    expect(stepZoomPercent(105, 'in')).toBe(125);
  });
});

describe('site zoom and appearance on the host', () => {
  it('zooms every live tab of the site in the profile and stores the zoom; another profile keeps its zoom', async () => {
    const harness = hostHarness();
    const first = await openOn(harness, 'http://localhost:5173/');
    const second = await openOn(harness, 'http://localhost:5173/other');
    const elsewhere = await openOn(harness, 'http://localhost:5173/', 'p-2');
    const viewer = await viewerOf(harness, first.snapshot.tabId);
    await viewer.send({ type: 'adjust', zoom: 'in' });
    expect(await zoomOf(harness, first.snapshot.tabId)).toBe(110);
    expect(await zoomOf(harness, second.snapshot.tabId)).toBe(110);
    expect(await zoomOf(harness, elsewhere.snapshot.tabId)).toBeUndefined();
    expect(harness.displays.get('default localhost:5173')).toEqual({ zoomPercent: 110, appearance: null });
    expect(harness.displays.has('p-2 localhost:5173')).toBe(false);
    expect(second.cdp.sent.some((entry) => entry.method === 'Emulation.setDeviceMetricsOverride')).toBe(true);
    await viewer.close();
  });

  it('resets to the default zoom and removes the stored zoom', async () => {
    const harness = hostHarness({ config: { defaultZoom: 125 } });
    const tab = await openOn(harness, 'https://a.test/');
    const viewer = await viewerOf(harness, tab.snapshot.tabId);
    await viewer.send({ type: 'adjust', zoom: 'in' });
    expect(harness.displays.get('default a.test')).toEqual({ zoomPercent: 110, appearance: null });
    await viewer.send({ type: 'adjust', zoom: 'reset' });
    expect(await zoomOf(harness, tab.snapshot.tabId)).toBe(125);
    expect(harness.displays.has('default a.test')).toBe(false);
    await viewer.close();
  });

  it('applies a dark appearance and records it in the snapshot', async () => {
    const harness = hostHarness();
    const tab = await openOn(harness, 'https://a.test/');
    const viewer = await viewerOf(harness, tab.snapshot.tabId);
    await viewer.send({ type: 'adjust', appearance: 'dark' });
    expect(tab.cdp.sent.filter((entry) => entry.method === 'Emulation.setEmulatedMedia').at(-1)?.params).toEqual({
      media: '',
      features: [{ name: 'prefers-color-scheme', value: 'dark' }],
    });
    expect((await Effect.runPromise((await harness.host()).getTab(tab.snapshot.tabId))).appearance).toBe('dark');
    expect(harness.displays.get('default a.test')).toEqual({ zoomPercent: null, appearance: 'dark' });
    await viewer.close();
  });

  it('changes only the tab itself, and stores nothing, for a page with no site', async () => {
    const harness = hostHarness();
    const host = await harness.host();
    const blank = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' } }));
    await settle();
    const viewer = await viewerOf(harness, blank.tabId);
    await viewer.send({ type: 'adjust', zoom: 'out' });
    expect(await zoomOf(harness, blank.tabId)).toBe(90);
    expect(harness.displays.size).toBe(0);
    await viewer.close();
  });
});
