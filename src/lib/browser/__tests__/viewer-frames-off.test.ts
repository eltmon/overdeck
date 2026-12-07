import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { hostHarness, settle, stopServerBrowser } from './browser-host-fakes.js';

// PAN-6050 WI-10: `/ws/browser?frames=0` (a native desktop tab's own pane) gets every output but no frame.

afterEach(async () => {
  await stopServerBrowser();
});

describe('outputs-only viewer (frames=0)', () => {
  it('receives tab and control outputs, starts no screencast and gets no frame (ac1)', async () => {
    const h = hostHarness();
    const host = await h.host();
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' } }));
    await settle();
    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70, frames: false }).pipe(Scope.provide(scope)),
    );
    const page = h.context.pagesOpened[0]!;
    page.load('https://a.test/', 'A');
    await settle();
    const outputs = await Effect.runPromise(Queue.clear(viewer.output));
    const types = outputs.map((output) => output.type);
    expect(types).toContain('control');
    expect(types).toContain('tab');
    expect(types).not.toContain('frame');
    const viewerCdp = h.context.viewerCdps.get(page)![0]!;
    expect(viewerCdp.sent.map((sent) => sent.method)).not.toContain('Page.startScreencast');
    expect(viewerCdp.sent.map((sent) => sent.method)).not.toContain('Page.captureScreenshot');
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });

  it('still streams frames for a default viewer', async () => {
    const h = hostHarness();
    const host = await h.host();
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' } }));
    await settle();
    const scope = await Effect.runPromise(Scope.make());
    await Effect.runPromise(
      host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
    await settle();
    const viewerCdp = h.context.viewerCdps.get(h.context.pagesOpened[0]!)![0]!;
    expect(viewerCdp.sent.map((sent) => sent.method)).toContain('Page.startScreencast');
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });
});
