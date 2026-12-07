import vm from 'node:vm';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PAGE_SHIM_PERMISSION_TIMEOUT_MS, PAGE_SHIM_SOURCE } from '../page-shim-source.js';
import { OVERDECK_EXTENSION_EVENT_PREFIX, OVERDECK_IDENTITY_UNSUPPORTED_MESSAGE, WORKER_SHIM_SOURCE } from '../worker-shim-source.js';

// PAN-6048 WI-7: the worker and page shims, run in node:vm with a fake chrome, IndexedDB and
// BroadcastChannel. Objects from the vm realm fail `instanceof`, so assertions read messages and JSON.

type Listener = (...args: unknown[]) => unknown;

/** A Chromium event: methods live on the prototype, as in Chromium, so the shim can override them per instance. */
function fakeEvent(): { event: object; listeners: Listener[] } {
  const listeners: Listener[] = [];
  const proto = {
    addListener(listener: Listener) {
      listeners.push(listener);
    },
    removeListener(listener: Listener) {
      listeners.splice(listeners.indexOf(listener), 1);
    },
    hasListener(listener: Listener) {
      return listeners.includes(listener);
    },
  };
  return { event: Object.create(proto) as object, listeners };
}

/** The subset of IndexedDB the worker shim uses, over a Map. */
function fakeIndexedDB(data: Map<string, unknown>) {
  return {
    open() {
      const request: Record<string, unknown> & { onupgradeneeded?: () => void; onsuccess?: () => void } = {};
      queueMicrotask(() => {
        request.result = {
          createObjectStore() {},
          transaction() {
            const transaction: { oncomplete?: () => void; objectStore?: () => unknown } = {};
            transaction.objectStore = () => ({
              get(key: string) {
                const read: { result?: unknown; onsuccess?: () => void } = {};
                queueMicrotask(() => {
                  read.result = data.get(key);
                  read.onsuccess?.();
                });
                return read;
              },
              put(value: unknown, key: string) {
                data.set(key, value);
                queueMicrotask(() => transaction.oncomplete?.());
              },
            });
            return transaction;
          },
        };
        request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  };
}

/** BroadcastChannels of every context share one bus, as same-origin contexts do. */
function fakeBroadcastChannelClass(bus: Set<{ name: string; onmessage: ((event: { data: unknown }) => void) | null }>) {
  return class FakeBroadcastChannel {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor(readonly name: string) {
      bus.add(this);
    }
    postMessage(data: unknown) {
      for (const other of bus) {
        if (other !== this && other.name === this.name) queueMicrotask(() => other.onmessage?.({ data: JSON.parse(JSON.stringify(data)) }));
      }
    }
  };
}

function fakeChrome(version = '1.0') {
  const installed = fakeEvent();
  const startup = fakeEvent();
  const menuClicked = fakeEvent();
  const command = fakeEvent();
  const notificationClicked = fakeEvent();
  const menuCalls: unknown[][] = [];
  const chrome = {
    runtime: { getManifest: () => ({ version }), onInstalled: installed.event, onStartup: startup.event, lastError: undefined },
    contextMenus: {
      create: (properties: { id?: string }, callback?: () => void) => {
        menuCalls.push(['create', properties]);
        callback?.();
        return properties.id ?? 7;
      },
      update: (id: string, properties: unknown) => void menuCalls.push(['update', id, properties]),
      remove: (id: string) => void menuCalls.push(['remove', id]),
      removeAll: () => void menuCalls.push(['removeAll']),
      onClicked: menuClicked.event,
    },
    tabs: { get: async (tabId: number) => ({ id: tabId, url: 'https://x.test/' }) },
    identity: { getAuthToken: async () => 'token' },
    notifications: { create: async (id: string) => id, onClicked: notificationClicked.event },
    commands: { onCommand: command.event },
    action: { setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined },
    permissions: { contains: async () => false, request: async () => true },
  };
  return { chrome, installed, startup, menuClicked, command, notificationClicked, menuCalls };
}

const flush = async () => {
  for (let index = 0; index < 20; index += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

function runWorker(options: { stored?: Map<string, unknown>; strict?: boolean; bus?: Set<never>; version?: string } = {}) {
  const fake = fakeChrome(options.version);
  const lines: string[] = [];
  const data = options.stored ?? new Map<string, unknown>();
  const context = vm.createContext({
    chrome: fake.chrome,
    indexedDB: fakeIndexedDB(data),
    BroadcastChannel: fakeBroadcastChannelClass(options.bus ?? new Set()),
    console: { debug: (line: string) => lines.push(line), error: () => undefined },
    setTimeout,
    clearTimeout,
    queueMicrotask,
  }) as Record<string, unknown>;
  context.self = context;
  vm.runInContext((options.strict ? '"use strict";\n' : '') + WORKER_SHIM_SOURCE, context);
  const events = () =>
    lines.filter((line) => line.startsWith(OVERDECK_EXTENSION_EVENT_PREFIX)).map((line) => JSON.parse(line.slice(OVERDECK_EXTENSION_EVENT_PREFIX.length)) as Record<string, unknown>);
  const run = (source: string) => vm.runInContext(source, context) as unknown;
  return { ...fake, context, data, events, run };
}

describe.each([false, true])('worker shim (strict prefix: %s)', (strict) => {
  it('delivers a relaunch with an equal stored version as startup', async () => {
    const worker = runWorker({ strict, stored: new Map([['loadedVersion', '1.0']]) });
    worker.run('self.calls = []; chrome.runtime.onInstalled.addListener(function (d) { self.calls.push(["installed", d]); }); chrome.runtime.onStartup.addListener(function () { self.calls.push(["startup"]); });');
    expect(worker.installed.listeners).toHaveLength(1);
    await worker.installed.listeners[0]?.({ reason: 'install' });
    await flush();
    expect(JSON.parse(JSON.stringify(worker.context.calls))).toEqual([['startup']]);
  });

  it('delivers a changed stored version as update with previousVersion, and no stored version as install', async () => {
    const updated = runWorker({ strict, stored: new Map([['loadedVersion', '0.9']]) });
    updated.run('self.calls = []; chrome.runtime.onInstalled.addListener(function (d) { self.calls.push(d); }); chrome.runtime.onStartup.addListener(function () { self.calls.push("startup"); });');
    await updated.installed.listeners[0]?.({ reason: 'install' });
    await flush();
    expect(JSON.parse(JSON.stringify(updated.context.calls))).toEqual([{ reason: 'update', previousVersion: '0.9' }]);
    expect(updated.data.get('loadedVersion')).toBe('1.0');

    const fresh = runWorker({ strict });
    fresh.run('self.calls = []; chrome.runtime.onInstalled.addListener(function (d) { self.calls.push(d); });');
    await fresh.installed.listeners[0]?.({ reason: 'install' });
    await flush();
    expect(JSON.parse(JSON.stringify(fresh.context.calls))).toEqual([{ reason: 'install' }]);
    expect(fresh.data.get('loadedVersion')).toBe('1.0');
  });

  it('rejects chrome.identity at once and reports a notice', async () => {
    const worker = runWorker({ strict });
    const error = await (worker.run('chrome.identity.getAuthToken({ interactive: true })') as Promise<unknown>).catch((caught: unknown) => caught);
    expect((error as Error).message).toBe(OVERDECK_IDENTITY_UNSUPPORTED_MESSAGE);
    expect(OVERDECK_IDENTITY_UNSUPPORTED_MESSAGE).toBe("Overdeck's browser does not support chrome.identity (Google sign-in).");
    expect(worker.events()).toContainEqual({ type: 'notice', text: OVERDECK_IDENTITY_UNSUPPORTED_MESSAGE });
  });

  it('records context menus, reports them and dispatches clicks with the tab', async () => {
    const worker = runWorker({ strict });
    worker.run(
      'self.clicks = []; chrome.contextMenus.onClicked.addListener(function (info, tab) { self.clicks.push([info.menuItemId, tab.id]); });' +
        'chrome.contextMenus.create({ id: "save", title: "Save", contexts: ["page", "link"], onclick: function () { self.clicks.push(["onclick"]); } });' +
        'chrome.contextMenus.create({ id: "child", parentId: "save", title: "Child" });',
    );
    expect(worker.events()).toContainEqual({ type: 'menus' });
    expect(worker.menuCalls[0]).toEqual(['create', { id: 'save', title: 'Save', contexts: ['page', 'link'] }]);
    const snapshot = JSON.parse(JSON.stringify(worker.run('self.__overdeckExtension.snapshot()'))) as { menus: Array<Record<string, unknown>> };
    expect(snapshot.menus.map((item) => [item.id, item.parentId, item.contexts])).toEqual([
      ['save', null, ['page', 'link']],
      ['child', 'save', ['page']],
    ]);
    await (worker.run('self.__overdeckExtension.dispatchMenu({ menuItemId: "save", pageUrl: "https://x.test/" }, 5)') as Promise<void>);
    expect(JSON.parse(JSON.stringify(worker.context.clicks))).toEqual([['onclick'], ['save', 5]]);
    worker.run('chrome.contextMenus.remove("save")');
    expect(JSON.parse(JSON.stringify(worker.run('self.__overdeckExtension.snapshot()'))).menus).toEqual([]);
  });

  it('restores recorded menus on the next start and replays them to Chromium', async () => {
    const first = runWorker({ strict });
    first.run('chrome.contextMenus.create({ id: "save", title: "Save" });');
    await flush();
    const stored = first.data;

    const relaunched = runWorker({ strict, stored });
    await flush();
    const menus = (JSON.parse(JSON.stringify(relaunched.run('self.__overdeckExtension.snapshot()'))) as { menus: Array<{ id: string }> }).menus;
    expect(menus.map((item) => item.id)).toEqual(['save']);
    expect(relaunched.menuCalls[0]?.[0]).toBe('create');
    expect((relaunched.menuCalls[0]?.[1] as { id: string }).id).toBe('save');
  });

  it('reports notifications and actions, and dispatches commands and notification clicks', async () => {
    const worker = runWorker({ strict });
    worker.run(
      'self.seen = []; chrome.commands.onCommand.addListener(function (name, tab) { self.seen.push([name, tab.id]); });' +
        'chrome.notifications.onClicked.addListener(function (id) { self.seen.push(["clicked", id]); });',
    );
    await (worker.run('chrome.notifications.create("n1", { title: "Hi", message: "There" })') as Promise<unknown>);
    worker.run('chrome.action.setBadgeText({ text: "3", tabId: 9 }); chrome.action.setBadgeBackgroundColor({ color: [255, 0, 0, 255] });');
    await (worker.run('self.__overdeckExtension.dispatchCommand("toggle", 9)') as Promise<void>);
    worker.run('self.__overdeckExtension.dispatchNotificationClick("n1")');
    expect(worker.events()).toContainEqual({ type: 'notification', notificationId: 'n1', title: 'Hi', message: 'There' });
    expect(worker.events()).toContainEqual({ type: 'action' });
    expect(JSON.parse(JSON.stringify(worker.run('self.__overdeckExtension.snapshot()'))).action).toEqual({
      global: { badgeColor: 'rgba(255, 0, 0, 1)' },
      tabs: { '9': { badgeText: '3' } },
    });
    expect(JSON.parse(JSON.stringify(worker.context.seen))).toEqual([
      ['toggle', 9],
      ['clicked', 'n1'],
    ]);
  });

  it('survives a worker with no optional namespaces', () => {
    const context = vm.createContext({ chrome: { runtime: { getManifest: () => ({ version: '1' }) } }, console: { debug() {}, error() {} } }) as Record<string, unknown>;
    context.self = context;
    expect(() => vm.runInContext((strict ? '"use strict";\n' : '') + WORKER_SHIM_SOURCE, context)).not.toThrow();
    expect(typeof (context.__overdeckExtension as { snapshot: unknown }).snapshot).toBe('function');
  });
});

describe('page shim permission relay', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function runPage(bus: Set<never>, strict = false) {
    const fake = fakeChrome();
    const context = vm.createContext({
      chrome: fake.chrome,
      BroadcastChannel: fakeBroadcastChannelClass(bus),
      setTimeout,
      clearTimeout,
      crypto: { randomUUID: () => 'req-1' },
    }) as Record<string, unknown>;
    context.self = context;
    vm.runInContext((strict ? '"use strict";\n' : '') + PAGE_SHIM_SOURCE, context);
    return { context, run: (source: string) => vm.runInContext(source, context) as unknown };
  }

  it('relays a request to the worker and resolves with its answer', async () => {
    const bus = new Set<never>();
    const worker = runWorker({ bus });
    const page = runPage(bus, true);
    const answer = page.run('chrome.permissions.request({ origins: ["https://example.com/*"] })') as Promise<boolean>;
    await flush();
    expect(worker.events()).toContainEqual({ type: 'permissionRequest', requestId: 'req-1', permissions: [], origins: ['https://example.com/*'] });
    worker.run('self.__overdeckExtension.answerPermission("req-1", true)');
    expect(await answer).toBe(true);
  });

  it('resolves false when nobody answers within 120 s', async () => {
    vi.useFakeTimers();
    const page = runPage(new Set<never>());
    const answer = page.run('chrome.permissions.request({ permissions: ["bookmarks"] })') as Promise<boolean>;
    await vi.advanceTimersByTimeAsync(PAGE_SHIM_PERMISSION_TIMEOUT_MS);
    expect(await answer).toBe(false);
  });

  it('rejects chrome.identity with the D-21 text and forwards a notice to the worker', async () => {
    const bus = new Set<never>();
    const worker = runWorker({ bus });
    const page = runPage(bus);
    const error = await (page.run('chrome.identity.getAuthToken()') as Promise<unknown>).catch((caught: unknown) => caught);
    expect((error as Error).message).toBe(OVERDECK_IDENTITY_UNSUPPORTED_MESSAGE);
    await flush();
    expect(worker.events()).toContainEqual({ type: 'notice', text: OVERDECK_IDENTITY_UNSUPPORTED_MESSAGE });
  });
});
