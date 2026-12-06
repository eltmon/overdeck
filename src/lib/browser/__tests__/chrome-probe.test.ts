import { describe, expect, it } from 'vitest';

import { feature, onProbeEvent, parseProbePayload } from '../chrome-probe.js';
import { CHROME_PROBE_BINDING, CHROME_PROBE_WORLD } from '../chrome-probe-script.js';
import type { BrowserHostInternals, ServerTab, ViewerHandle, ViewerOutput } from '../host-types.js';
import { FakeCdp } from './browser-host-fakes.js';

// PAN-6039 (WI-4, D-4): the chrome probe's host side against a fake CDP session.

interface FakeViewer extends ViewerHandle {
  readonly outputs: ViewerOutput[];
}

const fakeViewer = (id: string): FakeViewer => {
  const outputs: ViewerOutput[] = [];
  return { id, canOperate: true, selectMenu: null, outputs, push: (output) => void outputs.push(output) };
};

async function probedTab() {
  const cdp = new FakeCdp();
  const controller = fakeViewer('controller');
  const watcher = fakeViewer('watcher');
  const tab = {
    tabId: 'tab-1',
    cdp,
    closing: false,
    viewerSet: new Set<ViewerHandle>([controller, watcher]),
    control: { controller: 'controller' },
  } as unknown as ServerTab;
  await feature.install!(tab, { warn: () => undefined } as unknown as BrowserHostInternals);
  const call = (payload: unknown, name = CHROME_PROBE_BINDING) =>
    cdp.emit('Runtime.bindingCalled', { name, payload: typeof payload === 'string' ? payload : JSON.stringify(payload), executionContextId: 3 });
  return { tab, cdp, controller, watcher, call };
}

describe('chrome probe', () => {
  it('adds the binding to the overdeck-chrome world and injects the script there', async () => {
    const { cdp } = await probedTab();
    expect(cdp.sent.find((entry) => entry.method === 'Runtime.addBinding')?.params).toEqual({
      name: CHROME_PROBE_BINDING,
      executionContextName: CHROME_PROBE_WORLD,
    });
    expect(cdp.sent.find((entry) => entry.method === 'Page.addScriptToEvaluateOnNewDocument')?.params).toMatchObject({
      worldName: CHROME_PROBE_WORLD,
      runImmediately: true,
    });
  });

  it('drops malformed payloads without calling listeners', async () => {
    const { tab, call } = await probedTab();
    const seen: unknown[] = [];
    for (const kind of ['hover', 'contextmenu', 'shortcut', 'copy', 'media'] as const) {
      onProbeEvent(tab, kind, (event) => void seen.push(event));
    }
    call('{not json');
    call({ k: 'hover', url: 'javascript:alert(1)' });
    call({ k: 'hover', url: `https://a.test/${'x'.repeat(2100)}` });
    call({ k: 'contextmenu', x: 'a', y: 1, linkUrl: null, imageUrl: null, selectionText: '', editable: false });
    call({ k: 'contextmenu', x: 1, y: 1, linkUrl: null, imageUrl: null, selectionText: 'x'.repeat(2001), editable: false });
    call({ k: 'shortcut', action: 'print' });
    call({ k: 'copy', text: '' });
    call({ k: 'media', audible: 'yes' });
    call({ k: 'unknown' });
    call({ k: 'media', audible: true }, 'someOtherBinding');
    expect(seen).toEqual([]);
  });

  it('fans an event out to every listener of its kind until unsubscribed', async () => {
    const { tab, call } = await probedTab();
    const first: unknown[] = [];
    const second: unknown[] = [];
    const stopFirst = onProbeEvent(tab, 'media', (event) => void first.push(event));
    onProbeEvent(tab, 'media', (event) => void second.push(event));
    onProbeEvent(tab, 'copy', () => {
      throw new Error('a broken listener');
    });
    call({ k: 'media', audible: true });
    stopFirst();
    call({ k: 'media', audible: false });
    call({ k: 'copy', text: 'copied' });
    expect(first).toEqual([{ audible: true }]);
    expect(second).toEqual([{ audible: true }, { audible: false }]);
  });

  it('sends linkHover to every viewer once per change', async () => {
    const { call, controller, watcher } = await probedTab();
    call({ k: 'hover', url: 'https://a.test/next' });
    call({ k: 'hover', url: 'https://a.test/next' });
    call({ k: 'hover', url: null });
    const expected = [
      { type: 'linkHover', url: 'https://a.test/next' },
      { type: 'linkHover', url: null },
    ];
    expect(controller.outputs).toEqual(expected);
    expect(watcher.outputs).toEqual(expected);
  });

  it('sends shortcut to the controller only', async () => {
    const { call, controller, watcher } = await probedTab();
    call({ k: 'shortcut', action: 'find' });
    expect(controller.outputs).toEqual([{ type: 'shortcut', action: 'find' }]);
    expect(watcher.outputs).toEqual([]);
  });

  it('stops listening when the page goes', async () => {
    const { tab, call, controller } = await probedTab();
    const seen: unknown[] = [];
    onProbeEvent(tab, 'media', (event) => void seen.push(event));
    feature.dispose!(tab);
    call({ k: 'media', audible: true });
    call({ k: 'shortcut', action: 'find' });
    expect(seen).toEqual([]);
    expect(controller.outputs).toEqual([]);
  });

  it('parses each valid kind', () => {
    expect(parseProbePayload(JSON.stringify({ k: 'hover', url: 'mailto:a@b.c' }))).toEqual({ kind: 'hover', event: { url: 'mailto:a@b.c' } });
    expect(
      parseProbePayload(
        JSON.stringify({ k: 'contextmenu', x: 1.5, y: 2, linkUrl: 'https://a.test/', imageUrl: null, selectionText: 'hi', editable: true }),
      ),
    ).toEqual({
      kind: 'contextmenu',
      event: { x: 1.5, y: 2, linkUrl: 'https://a.test/', imageUrl: null, selectionText: 'hi', editable: true },
    });
  });
});
