import type { BrowserStreamInput } from '@overdeck/contracts';
import { Effect, Exit, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { CHROME_PROBE_BINDING } from '../chrome-probe-script.js';
import { hostHarness, settle, stopServerBrowser, type FakeCdp, type HostHarness } from './browser-host-fakes.js';

// PAN-6039 (WI-10, D-13): per-tab mute in the overdeck-chrome world, and the audible indicator.

afterEach(async () => {
  await stopServerBrowser();
});

async function openTab(harness: HostHarness) {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/', 'A');
  await settle();
  const cdp = harness.context.cdps.get(page)!;
  let scripts = 0;
  cdp.reply = (method) => (method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: `script-${++scripts}` } : undefined);
  const scope = await Effect.runPromise(Scope.make());
  const viewer = await Effect.runPromise(
    host.attachViewer({ tabId: snapshot.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
  );
  await settle();
  return {
    host,
    snapshot,
    cdp,
    send: async (message: BrowserStreamInput) => {
      await Effect.runPromise(viewer.input(message));
      await settle();
    },
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

const sentAfter = (cdp: FakeCdp, from: number) => cdp.sent.slice(from);

describe('tab mute', () => {
  it('mutes the page in the overdeck-chrome world and every document it loads next, and records it', async () => {
    const harness = hostHarness();
    const { host, snapshot, cdp, send, close } = await openTab(harness);
    const before = cdp.sent.length;
    await send({ type: 'adjust', muted: true });
    const calls = sentAfter(cdp, before);
    expect(calls.find((call) => call.method === 'Page.addScriptToEvaluateOnNewDocument')?.params).toMatchObject({ worldName: 'overdeck-chrome' });
    expect(calls.find((call) => call.method === 'Page.createIsolatedWorld')?.params).toMatchObject({ worldName: 'overdeck-chrome' });
    const evaluated = calls.find((call) => call.method === 'Runtime.evaluate')?.params as { expression: string; contextId: number };
    expect(evaluated.contextId).toBe(7);
    expect(evaluated.expression).toContain('__overdeckMute(true)');
    expect((await Effect.runPromise(host.getTab(snapshot.tabId))).muted).toBe(true);

    const unmuteFrom = cdp.sent.length;
    await send({ type: 'adjust', muted: false });
    const unmute = sentAfter(cdp, unmuteFrom);
    expect(unmute.find((call) => call.method === 'Page.removeScriptToEvaluateOnNewDocument')?.params).toEqual({ identifier: 'script-1' });
    expect((unmute.find((call) => call.method === 'Runtime.evaluate')?.params as { expression: string }).expression).toContain('__overdeckMute(false)');
    expect((await Effect.runPromise(host.getTab(snapshot.tabId))).muted).toBe(false);
    await close();
  });

  it('sets audible from the probe media events', async () => {
    const harness = hostHarness();
    const { host, snapshot, cdp, close } = await openTab(harness);
    cdp.emit('Runtime.bindingCalled', { name: CHROME_PROBE_BINDING, payload: JSON.stringify({ k: 'media', audible: true }), executionContextId: 3 });
    await settle();
    expect((await Effect.runPromise(host.getTab(snapshot.tabId))).audible).toBe(true);
    cdp.emit('Runtime.bindingCalled', { name: CHROME_PROBE_BINDING, payload: JSON.stringify({ k: 'media', audible: false }), executionContextId: 3 });
    await settle();
    expect((await Effect.runPromise(host.getTab(snapshot.tabId))).audible).toBe(false);
    await close();
  });
});
