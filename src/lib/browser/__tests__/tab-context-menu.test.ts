import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserStreamInput } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CHROME_PROBE_BINDING } from '../chrome-probe-script.js';
import type { ViewerOutput } from '../host-types.js';
import { setDevToolsInspectSink } from '../devtools-tabs.js';
import { editCommandKey } from '../tab-context-menu.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from './browser-host-fakes.js';

// PAN-6039 (WI-17, FR-9): the page context menu on the host.

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-6039-menu-'));
});

afterEach(async () => {
  await stopServerBrowser();
  rmSync(dir, { recursive: true, force: true });
});

const MENU = { k: 'contextmenu', x: 10, y: 20, linkUrl: 'https://a.test/next', imageUrl: 'https://a.test/cat.png', selectionText: '', editable: false };

async function setup(harness: HostHarness) {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/', 'A');
  await settle();
  const cdp = harness.context.cdps.get(page)!;
  const get = vi.fn(async () => ({ ok: () => true, status: () => 200, headers: () => ({ 'content-type': 'image/png' }), body: async () => Buffer.from('png-bytes') }));
  (harness.context as unknown as { request: unknown }).request = { get };
  const scope = await Effect.runPromise(Scope.make());
  const attach = async () => {
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: snapshot.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
    await settle();
    const seen: ViewerOutput[] = [];
    return {
      send: async (message: BrowserStreamInput) => {
        await Effect.runPromise(viewer.input(message));
        await settle();
      },
      outputs: async () => {
        seen.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
        return seen;
      },
    };
  };
  const controller = await attach();
  const watcher = await attach();
  const probe = (payload: unknown) =>
    cdp.emit('Runtime.bindingCalled', { name: CHROME_PROBE_BINDING, payload: JSON.stringify(payload), executionContextId: 3 });
  return { cdp, get, controller, watcher, probe, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

const menusIn = (outputs: ViewerOutput[]) => outputs.filter((output): output is Extract<ViewerOutput, { type: 'contextMenu' }> => output.type === 'contextMenu');

describe('context menu on the host', () => {
  it("offers the controller a menu for the page's right-click, with a fresh id each time", async () => {
    const { controller, watcher, probe, close } = await setup(hostHarness());
    probe(MENU);
    probe(MENU);
    await settle();
    const menus = menusIn(await controller.outputs());
    expect(menus).toHaveLength(2);
    expect(menus[0]).toMatchObject({ x: 10, y: 20, linkUrl: 'https://a.test/next', imageUrl: 'https://a.test/cat.png' });
    expect(menus[0]!.id).not.toBe(menus[1]!.id);
    expect(menusIn(await watcher.outputs())).toEqual([]);
    await close();
  });

  it('presses the command key with the command attached', async () => {
    const { cdp, controller, close } = await setup(hostHarness());
    const from = cdp.sent.length;
    await controller.send({ type: 'editCommand', command: 'copy' });
    const keys = cdp.sent.slice(from).filter((entry) => entry.method === 'Input.dispatchKeyEvent').map((entry) => entry.params);
    expect(keys[0]).toMatchObject({ type: 'rawKeyDown', key: 'c', code: 'KeyC', modifiers: 2, commands: ['copy'] });
    expect(keys[1]).toMatchObject({ type: 'keyUp', key: 'c' });
    expect(editCommandKey('copy', 'darwin').modifiers).toBe(4);
    expect(editCommandKey('redo', 'darwin')).toMatchObject({ key: 'z', modifiers: 4 | 8 });
    expect(editCommandKey('redo', 'linux')).toMatchObject({ key: 'y', modifiers: 2 });
    await close();
  });

  it('saves the image as a download and copies it for the controller; an older menu is ignored', async () => {
    const { get, controller, probe, close } = await setup(hostHarness({ config: { downloadsDir: dir } }));
    probe(MENU);
    await settle();
    const [menu] = menusIn(await controller.outputs());
    await controller.send({ type: 'contextAction', menuId: menu!.id, action: 'saveImage' });
    await vi.waitFor(async () => {
      const downloads = (await controller.outputs()).filter((output) => output.type === 'downloads').at(-1);
      expect(downloads?.items).toEqual([expect.objectContaining({ url: 'https://a.test/cat.png', fileName: 'cat.png', state: 'completed', sizeBytes: 9 })]);
    });
    await controller.send({ type: 'contextAction', menuId: menu!.id, action: 'copyImage' });
    expect((await controller.outputs()).filter((output) => output.type === 'clipboard')).toEqual([
      { type: 'clipboard', image: { mime: 'image/png', base64: Buffer.from('png-bytes').toString('base64') } },
    ]);
    probe(MENU);
    await settle();
    const calls = get.mock.calls.length;
    await controller.send({ type: 'contextAction', menuId: menu!.id, action: 'copyImage' });
    expect(get.mock.calls.length).toBe(calls);
    await close();
  });

  describe('inspect (PAN-6049)', () => {
    const inspected: Array<{ tabId: string; backendNodeId: number }> = [];
    beforeEach(() => {
      inspected.length = 0;
      setDevToolsInspectSink((tabId, backendNodeId) => inspected.push({ tabId, backendNodeId }));
    });

    const nodeAt = (cdp: { reply: ((method: string, params?: unknown) => unknown) | null }) => {
      cdp.reply = (method) => (method === 'DOM.getNodeForLocation' ? { backendNodeId: 42 } : undefined);
    };
    const lookups = (cdp: { sent: Array<{ method: string; params?: unknown }> }) =>
      cdp.sent.filter((entry) => entry.method === 'DOM.getNodeForLocation').map((entry) => entry.params);

    it("resolves the node at the controller's right-button press and passes it to the sink", async () => {
      const { cdp, controller, probe, close } = await setup(hostHarness());
      nodeAt(cdp);
      await controller.send({ type: 'mouse', action: 'down', x: 10, y: 20, button: 'right', buttons: 2, clickCount: 1, modifiers: 0 });
      probe({ ...MENU, x: 1, y: 2 });
      await settle();
      const [menu] = menusIn(await controller.outputs());
      await controller.send({ type: 'contextAction', menuId: menu!.id, action: 'inspect' });
      expect(lookups(cdp)).toEqual([{ x: 10, y: 20, includeUserAgentShadowDOM: false, ignorePointerEventsNone: true }]);
      expect(inspected).toEqual([{ tabId: expect.any(String) as unknown as string, backendNodeId: 42 }]);
      await close();
    });

    it("uses the menu's probe point when the viewer has no right-button press", async () => {
      const { cdp, controller, probe, close } = await setup(hostHarness());
      nodeAt(cdp);
      probe({ ...MENU, x: 10.4, y: 19.6 });
      await settle();
      const [menu] = menusIn(await controller.outputs());
      await controller.send({ type: 'contextAction', menuId: menu!.id, action: 'inspect' });
      expect(lookups(cdp)).toEqual([{ x: 10, y: 20, includeUserAgentShadowDOM: false, ignorePointerEventsNone: true }]);
      expect(inspected.map((entry) => entry.backendNodeId)).toEqual([42]);
      await close();
    });

    it('sends nothing for an older menu id', async () => {
      const { cdp, controller, probe, close } = await setup(hostHarness());
      nodeAt(cdp);
      probe(MENU);
      await settle();
      const [old] = menusIn(await controller.outputs());
      probe(MENU);
      await settle();
      await controller.send({ type: 'contextAction', menuId: old!.id, action: 'inspect' });
      expect(lookups(cdp)).toEqual([]);
      expect(inspected).toEqual([]);
      await close();
    });

    it('still sends nothing for copyImage on a menu without an image', async () => {
      const { get, controller, probe, close } = await setup(hostHarness());
      probe({ ...MENU, imageUrl: null });
      await settle();
      const [menu] = menusIn(await controller.outputs());
      await controller.send({ type: 'contextAction', menuId: menu!.id, action: 'copyImage' });
      expect(get).not.toHaveBeenCalled();
      await close();
    });
  });
});
