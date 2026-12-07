import * as NodeEvents from 'node:events';

import type { BrowserContext } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import { extensionIdOfWorker, parseExtensionWorkerLine, watchExtensionWorkers, type ExtensionWorkerChange } from '../extension-workers.js';
import { MANAGER_EXTENSION_ID } from '../manager-extension.js';
import { OVERDECK_EXTENSION_EVENT_PREFIX } from '../worker-shim-source.js';

// PAN-6048 WI-10: extension workers of a partition (§5.8, D-8), with fake workers.

const A = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
const line = (event: unknown) => OVERDECK_EXTENSION_EVENT_PREFIX + JSON.stringify(event);

function fakeWorker(extensionId: string, snapshot: () => unknown, toolbar: unknown = null) {
  const events = new NodeEvents.EventEmitter();
  return {
    url: () => `chrome-extension://${extensionId}/sw.js`,
    on: (event: string, listener: (...args: unknown[]) => void) => events.on(event, listener),
    once: (event: string, listener: (...args: unknown[]) => void) => events.once(event, listener),
    off: (event: string, listener: (...args: unknown[]) => void) => events.off(event, listener),
    evaluate: vi.fn(async (_fn: unknown, arg?: unknown) => (arg === undefined ? snapshot() : toolbar)),
    log: (text: string) => events.emit('console', { text: () => text }),
    stop: () => events.emit('close'),
  };
}

function fakeContext(initial: unknown[] = []) {
  const events = new NodeEvents.EventEmitter();
  return {
    context: {
      serviceWorkers: () => initial,
      on: (event: string, listener: (...args: unknown[]) => void) => events.on(event, listener),
      off: (event: string, listener: (...args: unknown[]) => void) => events.off(event, listener),
    } as unknown as BrowserContext,
    start: (worker: unknown) => events.emit('serviceworker', worker),
  };
}

const flush = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

const MENU = { id: 'save', title: 'Save', type: 'normal', checked: false, enabled: true, visible: true, contexts: ['page'], documentUrlPatterns: null, targetUrlPatterns: null, parentId: null };

describe('parseExtensionWorkerLine', () => {
  it('accepts the shim events and drops other lines, unknown types and lines over 64 KiB', () => {
    expect(parseExtensionWorkerLine(line({ type: 'menus' }))).toEqual({ type: 'menus' });
    expect(parseExtensionWorkerLine(line({ type: 'notice', text: 'No identity.' }))).toEqual({ type: 'notice', text: 'No identity.' });
    expect(parseExtensionWorkerLine('hello')).toBeNull();
    expect(parseExtensionWorkerLine(line({ type: 'exfiltrate' }))).toBeNull();
    expect(parseExtensionWorkerLine(line({ type: 'notice', text: 'x'.repeat(65_536) }))).toBeNull();
  });

  it('names the extension of a worker URL and leaves out the manager', () => {
    expect(extensionIdOfWorker(`chrome-extension://${A}/sw.js`)).toBe(A);
    expect(extensionIdOfWorker(`chrome-extension://${MANAGER_EXTENSION_ID}/worker.js`)).toBeNull();
    expect(extensionIdOfWorker('https://x.test/sw.js')).toBeNull();
  });
});

describe('watchExtensionWorkers', () => {
  it('reads menus on a notice and keeps the state when a line is too large or unknown', async () => {
    let menus: unknown[] = [];
    const worker = fakeWorker(A, () => ({ menus, action: { global: {}, tabs: {} } }));
    const { context, start } = fakeContext();
    const watched = watchExtensionWorkers(context, { warn: () => undefined });
    const changes: ExtensionWorkerChange[] = [];
    watched.subscribe((change) => changes.push(change));
    start(worker);
    await flush();
    expect(watched.worker(A)).toBe(worker);

    menus = [MENU];
    worker.log(line({ type: 'menus' }));
    await flush();
    expect(watched.state(A).menus).toEqual([MENU]);
    expect(changes).toContainEqual({ kind: 'menusChanged', extensionId: A });

    menus = [];
    const evaluations = worker.evaluate.mock.calls.length;
    worker.log(line({ type: 'notice', text: 'x'.repeat(70_000) }));
    worker.log(line({ type: 'unknown' }));
    await flush();
    expect(worker.evaluate.mock.calls.length).toBe(evaluations);
    expect(watched.state(A)).toMatchObject({ menus: [MENU], notice: null });
  });

  it('records notices, passes notifications and permission requests on, and forgets a stopped worker', async () => {
    const worker = fakeWorker(A, () => ({ menus: [], action: { global: {}, tabs: {} } }));
    const { context } = fakeContext([worker]);
    const watched = watchExtensionWorkers(context, { warn: () => undefined });
    const changes: ExtensionWorkerChange[] = [];
    watched.subscribe((change) => changes.push(change));
    worker.log(line({ type: 'notice', text: 'No identity.' }));
    worker.log(line({ type: 'notification', notificationId: 'n1', title: 'Hi', message: 'There' }));
    worker.log(line({ type: 'permissionRequest', requestId: 'r1', permissions: [], origins: ['https://x.test/*'] }));
    expect(watched.state(A).notice).toBe('No identity.');
    expect(changes.filter((change) => change.kind === 'event').map((change) => (change.kind === 'event' ? change.event.type : null))).toEqual([
      'notice',
      'notification',
      'permissionRequest',
    ]);
    worker.stop();
    expect(watched.worker(A)).toBeNull();
    expect(changes).toContainEqual({ kind: 'workerStopped', extensionId: A });
  });

  it('reads toolbar values for one extension tab id', async () => {
    const worker = fakeWorker(A, () => null, {
      badgeText: '3',
      badgeColor: [255, 0, 0, 255],
      title: 'Probe',
      popup: 'chrome-extension://x/popup.html',
      enabled: true,
      commands: [{ name: '_execute_action', shortcut: 'Ctrl+Shift+Y', description: '' }, { name: 'toggle', shortcut: '', description: 'Toggle' }],
    });
    const watched = watchExtensionWorkers(fakeContext([worker]).context, { warn: () => undefined });
    expect(await watched.readToolbar(A, 7)).toEqual({
      badgeText: '3',
      badgeColor: 'rgba(255, 0, 0, 1)',
      title: 'Probe',
      popup: 'chrome-extension://x/popup.html',
      enabled: true,
      commands: [
        { name: '_execute_action', shortcut: 'Ctrl+Shift+Y', description: '' },
        { name: 'toggle', shortcut: null, description: 'Toggle' },
      ],
    });
    expect(worker.evaluate).toHaveBeenLastCalledWith(expect.any(Function), 7);
    expect(await watched.readToolbar('b'.repeat(32), 7)).toBeNull();
  });
});
