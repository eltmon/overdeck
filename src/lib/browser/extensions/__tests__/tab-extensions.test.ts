import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserStreamInput } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import type { BrowserContext } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CHROME_PROBE_BINDING } from '../../chrome-probe-script.js';
import type { ViewerOutput } from '../../host-types.js';
import { closeOverdeckDatabase } from '../../../overdeck/infra.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from '../../__tests__/browser-host-fakes.js';
import type { RecordedMenuItem } from '../extension-workers.js';
import { matchingMenuItems } from '../context-menu-items.js';
import { ineligiblePartitionRuntime, type PartitionExtensionRuntime } from '../partition-runtime.js';
import { registerExtensionRuntime } from '../runtime-registry.js';
import { EXTENSION_MENU_MESSAGES, toolbarFor } from '../tab-extensions.js';

// PAN-6048 WI-14: the extensions chrome feature (§5.12, D-17, D-22, D-23).

const A = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
const LINK_ITEM: RecordedMenuItem = {
  id: 'save',
  title: 'Save link',
  type: 'normal',
  checked: false,
  enabled: true,
  visible: true,
  contexts: ['link'],
  documentUrlPatterns: null,
  targetUrlPatterns: null,
  parentId: null,
};
const MENU = { k: 'contextmenu', x: 10, y: 20, linkUrl: 'https://a.test/next', imageUrl: null, selectionText: '', editable: false };

const originalHome = process.env.OVERDECK_HOME;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6048-tab-extensions-'));
  process.env.OVERDECK_HOME = home;
  closeOverdeckDatabase();
});

afterEach(async () => {
  await stopServerBrowser();
  closeOverdeckDatabase();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

/** A loaded partition with extension A running, one recorded link item and a fake worker. */
function fakeRuntime() {
  const evaluate = vi.fn(async (_fn: unknown, _arg?: unknown) => undefined);
  const send = vi.fn(async () => ({}));
  const runtime = {
    profileId: 'default',
    status: () => ({ profileId: 'default', state: 'loaded' as const, message: null }),
    extensions: () => [{ extensionId: A, directory: '/prep', running: true, failure: null }],
    session: () => ({ send, detach: async () => undefined }),
    withLock: <T>(work: () => Promise<T>) => work(),
    tabIdentity: { resolve: vi.fn(async () => ({ tabTargetId: 'tab-target-1', extensionTabId: 7 })), lastActivatedTabId: () => null, forget: () => undefined },
    workers: () => ({
      worker: () => ({ evaluate }),
      state: () => ({ menus: [LINK_ITEM], action: { global: {}, tabs: {} }, notice: null }),
      readToolbar: async () => null,
      refresh: async () => ({ menus: [], action: { global: {}, tabs: {} }, notice: null }),
      subscribe: () => () => undefined,
      close: () => undefined,
    }),
  } as unknown as PartitionExtensionRuntime;
  return { runtime, evaluate, send };
}

async function setup(harness: HostHarness, runtime: PartitionExtensionRuntime) {
  registerExtensionRuntime(harness.context as unknown as BrowserContext, Promise.resolve(runtime));
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/', 'A');
  await settle();
  const cdp = harness.context.cdps.get(page)!;
  const scope = await Effect.runPromise(Scope.make());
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
    probe: async (payload: unknown) => {
      cdp.emit('Runtime.bindingCalled', { name: CHROME_PROBE_BINDING, payload: JSON.stringify(payload), executionContextId: 3 });
      await settle();
    },
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

const menusIn = (outputs: ViewerOutput[]) => outputs.filter((output): output is Extract<ViewerOutput, { type: 'contextMenu' }> => output.type === 'contextMenu');

describe('toolbarFor', () => {
  it('says extensions do not run in the Incognito and Agents profiles', async () => {
    const tab = { profileId: 'incognito', tabId: 't1', pageGeneration: 1, cdp: { send: async () => undefined } } as never;
    expect(await toolbarFor(tab, ineligiblePartitionRuntime({} as BrowserContext, 'incognito'))).toEqual({
      type: 'extensionToolbar',
      items: [],
      state: 'ineligible',
      message: "Extensions don't run in the Incognito profile.",
    });
    const agents = { profileId: 'agents', tabId: 't2', pageGeneration: 1, cdp: { send: async () => undefined } } as never;
    expect((await toolbarFor(agents, ineligiblePartitionRuntime({} as BrowserContext, 'agents'))).message).toBe(EXTENSION_MENU_MESSAGES.agents);
  });
});

describe('extension items in the context menu', () => {
  it('shows a link item only when the click has a link', () => {
    const click = { pageUrl: 'https://a.test/', imageUrl: null, selectionText: '', editable: false };
    expect(matchingMenuItems(A, [LINK_ITEM], { ...click, linkUrl: 'https://a.test/next' }).map((item) => item.itemId)).toEqual(['save']);
    expect(matchingMenuItems(A, [LINK_ITEM], { ...click, linkUrl: null })).toEqual([]);
  });

  it('adds the item to the contextMenu output for a right-click on a link', async () => {
    const { runtime } = fakeRuntime();
    const view = await setup(hostHarness(), runtime);
    await view.probe(MENU);
    await view.probe({ ...MENU, linkUrl: null });
    const [onLink, onPage] = menusIn(await view.outputs());
    expect(onLink?.extensionItems).toEqual([{ extensionId: A, itemId: 'save', title: 'Save link', type: 'normal', checked: false, enabled: true, parentId: null }]);
    expect(onPage?.extensionItems).toBeUndefined();
    await view.close();
  });

  it('dispatches the open menu item with the tab id and drops an older menu id', async () => {
    const { runtime, evaluate } = fakeRuntime();
    const view = await setup(hostHarness(), runtime);
    await view.probe(MENU);
    await view.probe(MENU);
    const [older, latest] = menusIn(await view.outputs());
    await view.send({ type: 'extensionMenuAction', menuId: older!.id, extensionId: A, itemId: 'save' });
    expect(evaluate).not.toHaveBeenCalled();
    await view.send({ type: 'extensionMenuAction', menuId: latest!.id, extensionId: A, itemId: 'save' });
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(evaluate.mock.calls[0]?.[1]).toEqual({
      name: 'dispatchMenu',
      args: [{ menuItemId: 'save', pageUrl: 'https://a.test/', linkUrl: 'https://a.test/next', editable: false }, 7],
    });
    await view.close();
  });
});

describe('extension commands', () => {
  it('runs _execute_action as a toolbar click and sends named commands to the worker', async () => {
    const { runtime, evaluate, send } = fakeRuntime();
    const view = await setup(hostHarness(), runtime);
    await view.send({ type: 'extensionCommand', extensionId: A, command: '_execute_action' });
    expect(send).toHaveBeenCalledWith('Extensions.triggerAction', { id: A, targetId: 'tab-target-1' });
    await view.send({ type: 'extensionCommand', extensionId: A, command: 'toggle-feature' });
    expect(evaluate.mock.calls.at(-1)?.[1]).toEqual({ name: 'dispatchCommand', args: ['toggle-feature', 7] });
    await view.send({ type: 'extensionNotificationClick', extensionId: A, notificationId: 'n1' });
    expect(evaluate.mock.calls.at(-1)?.[1]).toEqual({ name: 'dispatchNotificationClick', args: ['n1'] });
    await view.close();
  });

  it('pushes the toolbar to a viewer on attach', async () => {
    const { runtime } = fakeRuntime();
    const view = await setup(hostHarness(), runtime);
    const toolbars = (await view.outputs()).filter((output) => output.type === 'extensionToolbar');
    expect(toolbars.at(-1)).toMatchObject({ type: 'extensionToolbar', state: 'loaded', message: null });
    await view.close();
  });
});
