import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { hostHarness, settle, stopServerBrowser } from '../../__tests__/browser-host-fakes.js';
import { desktopPages, fakeDesktop } from './desktop-fakes.js';

// PAN-6050 WI-13 (D-11): a native guest's new tabs and its desktop-saved downloads.

afterEach(async () => {
  await stopServerBrowser();
});

async function nativeTab() {
  const desktop = fakeDesktop();
  const pages = desktopPages();
  const h = hostHarness({ deps: { desktopChannel: desktop.channel, connectDesktopPage: pages.connect as never } });
  const host = await h.host();
  const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'conversation', name: 'conv-a' }, profileId: 'work' }));
  await settle();
  return { desktop, host, tab };
}

describe('native new tabs and downloads (D-11)', () => {
  it('opens a host tab with the opener\'s owner and profile for a guest\'s target=_blank (ac2)', async () => {
    const { desktop, host, tab } = await nativeTab();
    desktop.emit({ type: 'openTab', openerTabId: tab.tabId, url: 'https://example.com/next', background: false });
    await settle();
    const listed = (await Effect.runPromise(host.listTabs({ includeHidden: true }))).tabs;
    const opened = listed.find((candidate) => candidate.tabId !== tab.tabId);
    expect(opened).toMatchObject({ owner: { kind: 'conversation', name: 'conv-a' }, profileId: 'work', render: 'desktop' });
    expect(desktop.commands.filter((command) => command.type === 'createTab')).toHaveLength(2);
  });

  it('puts a desktop-saved download on the tab\'s shelf (ac4)', async () => {
    const { desktop, host, tab } = await nativeTab();
    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70, frames: false }).pipe(Scope.provide(scope)),
    );
    const download = { type: 'download', tabId: tab.tabId, id: 'd-1', receivedBytes: 10, totalBytes: 10, path: '/home/a/Downloads/report (1).csv' } as const;
    desktop.emit({ ...download, state: 'progressing' });
    desktop.emit({ ...download, state: 'completed' });
    await settle();
    const outputs = await Effect.runPromise(Queue.clear(viewer.output));
    const shelf = outputs.filter((output) => output.type === 'downloads').at(-1) as { items: Array<Record<string, unknown>> } | undefined;
    expect(shelf?.items).toEqual([expect.objectContaining({ fileName: 'report (1).csv', state: 'completed', sizeBytes: 10 })]);
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });
});
