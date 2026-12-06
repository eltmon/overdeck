import { AGENT_BROWSER_PROFILE_ID, type BrowserStreamInput, type BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dashboardHandoffConfig } from '../dashboard-handoff-match.js';
import { DASHBOARD_HANDOFF_BINDING, DASHBOARD_HANDOFF_WORLD } from '../dashboard-handoff-script.js';
import { closeDashboardHandoff, forgetDashboardHandoff, requestDashboardHandoff } from '../dashboard-handoff.js';
import type { ServerTab, ViewerOutput } from '../host-types.js';
import { hostHarness, settle, stopServerBrowser, type FakeCdp, type FakePage, type HostHarness } from './browser-host-fakes.js';

// PAN-6219 (WI-5): a viewer's click on an allow-listed dashboard link, reported by the page
// script, becomes a prompt for that viewer only; every ineligible report is dropped (D-6, D-7).
// The harness's navigation policy blocks `overdeck.localhost`, so those URLs are dashboard URLs.

const T = 1_800_000_000_000;
const BOTS = 'https://overdeck.localhost/bots?connect=hermes';

beforeEach(() => {
  // Only Date is faked: the harness settles with real microtasks and immediates.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T);
});

afterEach(async () => {
  vi.useRealTimers();
  await stopServerBrowser();
});

async function openTab(harness: HostHarness, profileId?: string): Promise<{ snapshot: BrowserTabSnapshot; page: FakePage; cdp: FakeCdp }> {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(
    host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://shop.test/', ...(profileId ? { profileId } : {}) }),
  );
  const context = profileId ? harness.contexts.get(profileId)! : harness.context;
  const page = context.pagesOpened.at(-1)!;
  page.load('https://shop.test/', 'Shop');
  await settle();
  return { snapshot, page, cdp: context.cdps.get(page)! };
}

async function attach(harness: HostHarness, tabId: string) {
  const host = await harness.host();
  const scope = await Effect.runPromise(Scope.make());
  const viewer = await Effect.runPromise(
    host.attachViewer({ tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
  );
  const seen: ViewerOutput[] = [];
  const read = async () => {
    await settle();
    seen.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
    return seen;
  };
  const send = (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message));
  return {
    send,
    /** A left click: its release stamps `activatedAt` at the current fake time. */
    click: () =>
      send({ type: 'mouse', action: 'up', x: 5, y: 5, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 }).then(settle),
    prompts: async () =>
      (await read()).filter((output): output is Extract<ViewerOutput, { type: 'dashboardHandoff' }> => output.type === 'dashboardHandoff'),
    closed: async () => (await read()).filter((output) => output.type === 'dashboardHandoffClosed'),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

const report = (cdp: FakeCdp, href: string, name = DASHBOARD_HANDOFF_BINDING) =>
  cdp.emit('Runtime.bindingCalled', { name, payload: href, executionContextId: 7 });

const sentParams = (cdp: FakeCdp, method: string) =>
  cdp.sent.filter((entry) => entry.method === method).map((entry) => entry.params);

describe('dashboard hand-off install', () => {
  it('adds the binding to the overdeck-handoff world and injects the script there', async () => {
    const harness = hostHarness();
    const { cdp } = await openTab(harness);
    expect(sentParams(cdp, 'Runtime.addBinding')).toContainEqual({
      name: DASHBOARD_HANDOFF_BINDING,
      executionContextName: DASHBOARD_HANDOFF_WORLD,
    });
    const scripts = sentParams(cdp, 'Page.addScriptToEvaluateOnNewDocument') as Array<{ worldName?: string; source: string }>;
    const handoff = scripts.find((entry) => entry.worldName === DASHBOARD_HANDOFF_WORLD);
    expect(handoff).toMatchObject({ runImmediately: true });
    expect(handoff?.source).toContain('"overdeck.localhost"');
  });

  it('installs nothing in the agents profile, and a report there offers nothing', async () => {
    const harness = hostHarness();
    const { snapshot, cdp } = await openTab(harness, AGENT_BROWSER_PROFILE_ID);
    expect(sentParams(cdp, 'Runtime.addBinding')).not.toContainEqual(expect.objectContaining({ name: DASHBOARD_HANDOFF_BINDING }));
    expect(
      (sentParams(cdp, 'Page.addScriptToEvaluateOnNewDocument') as Array<{ worldName?: string }>).some(
        (entry) => entry.worldName === DASHBOARD_HANDOFF_WORLD,
      ),
    ).toBe(false);
    const controller = await attach(harness, snapshot.tabId);
    await controller.click();
    report(cdp, BOTS);
    expect(await controller.prompts()).toEqual([]);
  });
});

describe('dashboard hand-off prompt', () => {
  it('offers an allow-listed click to the clicking controller only, without navigating', async () => {
    const harness = hostHarness();
    const { snapshot, page, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    const watcher = await attach(harness, snapshot.tabId);
    await controller.click();
    vi.setSystemTime(T + 100);
    const gotos = [...page.gotos];
    report(cdp, BOTS);
    const prompts = await controller.prompts();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({ type: 'dashboardHandoff', route: 'bots', connect: 'hermes', origin: 'https://shop.test' });
    expect(await watcher.prompts()).toEqual([]);
    expect(page.gotos).toEqual(gotos);
    expect(page.url()).toBe('https://shop.test/');
    expect(sentParams(cdp, 'Page.navigate')).toEqual([]);
  });

  it('drops a non-listed URL, an unknown platform, a stale click and a foreign binding', async () => {
    const harness = hostHarness();
    const { snapshot, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    await controller.click();
    report(cdp, 'https://overdeck.localhost/settings');
    report(cdp, 'https://overdeck.localhost/bots?connect=nope');
    report(cdp, 'https://example.com/bots?connect=hermes');
    report(cdp, BOTS, '__overdeckChrome');
    vi.setSystemTime(T + 2_500);
    report(cdp, BOTS);
    expect(await controller.prompts()).toEqual([]);
  });

  it('drops a report while no viewer controls the tab', async () => {
    const harness = hostHarness();
    const { snapshot, cdp } = await openTab(harness);
    const viewer = await attach(harness, snapshot.tabId);
    await viewer.click();
    await viewer.send({ type: 'releaseControl' });
    await settle();
    report(cdp, BOTS);
    expect(await viewer.prompts()).toEqual([]);
  });

  it('replaces a pending prompt with a newer one and closes it when the main frame navigates', async () => {
    const harness = hostHarness();
    const { snapshot, page, cdp } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    await controller.click();
    report(cdp, BOTS);
    report(cdp, 'https://overdeck.localhost/bots');
    const [first, second] = await controller.prompts();
    expect(second).toMatchObject({ connect: null });
    expect(await controller.closed()).toEqual([{ type: 'dashboardHandoffClosed', id: first!.id }]);
    page.load('https://shop.test/next', 'Next');
    await settle();
    expect(await controller.closed()).toEqual([
      { type: 'dashboardHandoffClosed', id: first!.id },
      { type: 'dashboardHandoffClosed', id: second!.id },
    ]);
  });

  it('lets only the offered viewer answer the prompt', async () => {
    const harness = hostHarness();
    const { snapshot, page, cdp } = await openTab(harness);
    const first = await attach(harness, snapshot.tabId);
    const second = await attach(harness, snapshot.tabId);
    await first.click();
    report(cdp, BOTS);
    const [offer] = await first.prompts();
    await second.send({ type: 'takeControl' });
    await settle();
    await second.send({ type: 'dashboardHandoff', id: offer!.id, open: true });
    await settle();
    expect(await second.prompts()).toEqual([]);
    await first.send({ type: 'takeControl' });
    await settle();
    await first.send({ type: 'dashboardHandoff', id: offer!.id, open: true });
    await settle();
    page.load('https://shop.test/next', 'Next');
    expect(await first.closed()).toEqual([]);
  });

  it("drops a report when the controller's click predates the last handoff", async () => {
    const harness = hostHarness();
    const { snapshot, cdp } = await openTab(harness);
    const first = await attach(harness, snapshot.tabId);
    const second = await attach(harness, snapshot.tabId);
    await first.click();
    await second.send({ type: 'takeControl' });
    await settle();
    await second.click();
    // The first viewer takes control back; its own click is from an earlier control generation.
    await first.send({ type: 'takeControl' });
    await settle();
    report(cdp, BOTS);
    expect(await first.prompts()).toEqual([]);
    expect(await second.prompts()).toEqual([]);
    // A fresh click under the current control is eligible again.
    await first.click();
    report(cdp, BOTS);
    expect(await first.prompts()).toHaveLength(1);
  });

  it('drops the pending prompt when its viewer detaches', () => {
    const pushed: ViewerOutput[] = [];
    const viewer = { id: 'v1', canOperate: true, push: (output: ViewerOutput) => void pushed.push(output), activatedAt: T, activatedGeneration: 2 };
    const tab = {
      profileId: 'default',
      closing: false,
      control: { controller: 'v1', generation: 2 },
      viewerSet: new Set([viewer]),
      page: { url: () => 'https://shop.test/' },
    } as unknown as ServerTab;
    const config = dashboardHandoffConfig({ trustedOrigins: [], ports: [], blockedHosts: ['overdeck.localhost'], privateNetwork: 'loopback' });
    requestDashboardHandoff(tab, BOTS, config, () => T + 100);
    expect(pushed.map((output) => output.type)).toEqual(['dashboardHandoff']);
    forgetDashboardHandoff(tab, 'other-viewer');
    forgetDashboardHandoff(tab, 'v1');
    // Nothing is pending any more, so closing tells nobody.
    closeDashboardHandoff(tab);
    expect(pushed.map((output) => output.type)).toEqual(['dashboardHandoff']);
  });

  it('leaves the prompt pending when another viewer answers it', async () => {
    const harness = hostHarness();
    const { snapshot, page, cdp } = await openTab(harness);
    const first = await attach(harness, snapshot.tabId);
    const second = await attach(harness, snapshot.tabId);
    await first.click();
    report(cdp, BOTS);
    const [offer] = await first.prompts();
    await second.send({ type: 'takeControl' });
    await settle();
    await second.send({ type: 'dashboardHandoff', id: offer!.id, open: false });
    await settle();
    page.load('https://shop.test/next', 'Next');
    expect(await first.closed()).toEqual([{ type: 'dashboardHandoffClosed', id: offer!.id }]);
  });
});
