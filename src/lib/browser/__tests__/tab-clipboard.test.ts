import type { BrowserStreamInput } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { CHROME_PROBE_BINDING } from '../chrome-probe-script.js';
import { lastClipboardText } from '../tab-clipboard.js';
import type { ViewerOutput } from '../host-types.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from './browser-host-fakes.js';

// PAN-6039 (WI-18, D-10): copy-out and rich paste on the host.

afterEach(async () => {
  await stopServerBrowser();
});

async function setup(harness: HostHarness, handled: boolean) {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/', 'A');
  await settle();
  const cdp = harness.context.cdps.get(page)!;
  const pastes: string[] = [];
  cdp.reply = (method, params) => {
    const expression = (params as { expression?: string } | undefined)?.expression ?? '';
    if (method === 'Runtime.evaluate' && expression.includes('ClipboardEvent("paste"')) {
      pastes.push(expression);
      return { result: { value: handled } };
    }
    return undefined;
  };
  const scope = await Effect.runPromise(Scope.make());
  const attach = async () => {
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: snapshot.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
    await settle();
    return {
      send: async (message: BrowserStreamInput) => {
        await Effect.runPromise(viewer.input(message));
        await settle();
      },
      clipboard: async () =>
        (await Effect.runPromise(Queue.clear(viewer.output))).filter((output): output is Extract<ViewerOutput, { type: 'clipboard' }> => output.type === 'clipboard'),
    };
  };
  const controller = await attach();
  const watcher = await attach();
  const lastText = () => Effect.runPromise(host.withLiveTab(snapshot.tabId, async (tab) => lastClipboardText(tab)));
  return { cdp, pastes, controller, watcher, lastText, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

describe('clipboard on the host', () => {
  it("sends the page's copied text to the controller only", async () => {
    const { cdp, controller, watcher, close } = await setup(hostHarness(), false);
    cdp.emit('Runtime.bindingCalled', { name: CHROME_PROBE_BINDING, payload: JSON.stringify({ k: 'copy', text: 'Order 1042' }), executionContextId: 3 });
    await settle();
    expect(await controller.clipboard()).toEqual([{ type: 'clipboard', text: 'Order 1042' }]);
    expect(await watcher.clipboard()).toEqual([]);
    await close();
  });

  it("records the page's last copied text for browser_clipboard (PAN-6043 D-11)", async () => {
    const { cdp, lastText, close } = await setup(hostHarness(), false);
    expect(await lastText()).toBeNull();
    cdp.emit('Runtime.bindingCalled', { name: CHROME_PROBE_BINDING, payload: JSON.stringify({ k: 'copy', text: 'y' }), executionContextId: 3 });
    await settle();
    expect(await lastText()).toBe('y');
    await close();
  });

  it('dispatches a rich paste with the HTML and leaves it to a page that handles it', async () => {
    const { cdp, pastes, controller, close } = await setup(hostHarness(), true);
    const from = cdp.sent.length;
    await controller.send({ type: 'paste', text: 'x', html: '<b>x</b>' });
    expect(pastes[0]).toContain('data.setData("text/html", "<b>x</b>")');
    expect(cdp.sent.slice(from).some((entry) => entry.method === 'Input.insertText')).toBe(false);
    await close();
  });

  it('types the text in when the page does not handle the paste', async () => {
    const { cdp, controller, close } = await setup(hostHarness(), false);
    const from = cdp.sent.length;
    await controller.send({ type: 'paste', text: 'abc' });
    expect(cdp.sent.slice(from).find((entry) => entry.method === 'Input.insertText')?.params).toEqual({ text: 'abc' });
    await close();
  });
});
