import type { BrowserStreamInput, BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ViewerOutput } from '../host-types.js';
import { pageOrigin } from '../page-dialogs.js';
import { CONTROL_RESTORE_DELAY_MS } from '../tab-control.js';
import { hostHarness, settle, stopServerBrowser, type FakePage, type HostHarness } from './browser-host-fakes.js';

// PAN-6038 (WI-8): JavaScript dialogs are held for the controller and shown to every viewer.

afterEach(async () => {
  vi.useRealTimers();
  await stopServerBrowser();
});

class FakeDialog {
  readonly answers: Array<{ accept: boolean; text?: string | undefined }> = [];
  constructor(
    private readonly kind: string,
    private readonly text: string,
    private readonly initial = '',
  ) {}
  type() {
    return this.kind;
  }
  message() {
    return this.text;
  }
  defaultValue() {
    return this.initial;
  }
  async accept(text?: string) {
    this.answers.push({ accept: true, text });
  }
  async dismiss() {
    this.answers.push({ accept: false });
  }
}

async function openTab(harness: HostHarness): Promise<{ snapshot: BrowserTabSnapshot; page: FakePage }> {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://shop.test/orders' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://shop.test/orders', 'Orders');
  await settle();
  return { snapshot, page };
}

async function attach(harness: HostHarness, tabId: string) {
  const host = await harness.host();
  const scope = await Effect.runPromise(Scope.make());
  const viewer = await Effect.runPromise(
    host.attachViewer({ tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
  );
  const seen: ViewerOutput[] = [];
  return {
    send: (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message)),
    control: async () => {
      await settle();
      seen.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
      return seen.filter((output): output is Extract<ViewerOutput, { type: 'control' }> => output.type === 'control').at(-1)!;
    },
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

describe('page dialogs', () => {
  it('shows a confirm to every viewer with its message and the page origin', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    const watcher = await attach(harness, snapshot.tabId);
    page.emit('dialog', new FakeDialog('confirm', 'Delete order 1042?'));
    const expected = { type: 'confirm', message: 'Delete order 1042?', defaultValue: '', origin: 'https://shop.test' };
    expect((await controller.control()).dialog).toEqual(expected);
    expect((await watcher.control()).dialog).toEqual(expected);
  });

  it('ignores a watcher answer and applies the controller answer', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    const watcher = await attach(harness, snapshot.tabId);
    const dialog = new FakeDialog('prompt', 'Your name?', 'Ada');
    page.emit('dialog', dialog);
    await watcher.send({ type: 'dialog', accept: true, promptText: 'Mallory' });
    expect(dialog.answers).toEqual([]);
    await controller.send({ type: 'dialog', accept: true, promptText: 'Grace' });
    expect(dialog.answers).toEqual([{ accept: true, text: 'Grace' }]);
    expect((await controller.control()).dialog).toBeNull();
    expect((await watcher.control()).dialog).toBeNull();
  });

  it('dismisses when the controller cancels', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const controller = await attach(harness, snapshot.tabId);
    const dialog = new FakeDialog('alert', 'Saved.');
    page.emit('dialog', dialog);
    await controller.send({ type: 'dialog', accept: false });
    expect(dialog.answers).toEqual([{ accept: false }]);
  });

  it('accepts beforeunload at once while the tab is closing', async () => {
    const harness = hostHarness();
    const { snapshot, page } = await openTab(harness);
    const viewer = await attach(harness, snapshot.tabId);
    const dialog = new FakeDialog('beforeunload', '');
    // The page's unsaved-changes guard fires while the tab closes.
    page.close = async () => {
      page.emit('dialog', dialog);
      page.closed = true;
      page.emit('close');
    };
    await Effect.runPromise((await harness.host()).closeTab(snapshot.tabId));
    await settle();
    expect(dialog.answers).toEqual([{ accept: true, text: undefined }]);
    expect(page.closed).toBe(true);
    await viewer.close();
  });
});

describe('pageOrigin', () => {
  it('is the origin for web pages and empty for pages without one', () => {
    expect(pageOrigin('https://shop.test:8443/a?b')).toBe('https://shop.test:8443');
    expect(pageOrigin('about:blank')).toBe('');
    expect(pageOrigin('data:text/html,hi')).toBe('');
    expect(pageOrigin('not a url')).toBe('');
  });
});

describe('attaching while a dialog holds the page (PAN-6038)', () => {
  it('gives a new viewer control and the pending dialog while the click that opened it is still dispatching', async () => {
    const harness = hostHarness()
    const { snapshot, page } = await openTab(harness)
    const host = await harness.host()
    const scope = await Effect.runPromise(Scope.make())
    const first = await Effect.runPromise(
      host.attachViewer({ tabId: snapshot.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    )
    const cdp = harness.context.viewerCdps.get(page)!.at(-1)!
    // The page's click handler calls confirm(): Chromium answers the release only after the dialog closes.
    const dialog = new FakeDialog('confirm', 'Delete order 1042?')
    cdp.hold = (method, params) => {
      if (method !== 'Input.dispatchMouseEvent' || (params as { type?: string }).type !== 'mouseReleased') return undefined
      page.emit('dialog', dialog)
      return new Promise<void>(() => {})
    }
    void Effect.runPromise(first.input({ type: 'mouse', action: 'down', x: 5, y: 5, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 }))
    void Effect.runPromise(first.input({ type: 'mouse', action: 'up', x: 5, y: 5, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 }))
    await settle()
    // The pane reconnects (a resize grew its frame cap): the old stream closes, a new one attaches.
    void Effect.runPromise(Scope.close(scope, Exit.void))
    await settle()
    const second = await attach(harness, snapshot.tabId)
    const control = await second.control()
    expect(control).toMatchObject({ controller: 'you', dialog: { type: 'confirm', message: 'Delete order 1042?' } })
    await second.send({ type: 'dialog', accept: true })
    expect(dialog.answers).toEqual([{ accept: true, text: undefined }])
  })

  it("lets the restored viewer answer a dialog the disconnected controller's click is blocked on (PAN-6951)", async () => {
    const harness = hostHarness()
    const { snapshot, page } = await openTab(harness)
    const host = await harness.host()
    const scope = await Effect.runPromise(Scope.make())
    const first = await Effect.runPromise(
      host.attachViewer({ tabId: snapshot.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    )
    const cdp = harness.context.viewerCdps.get(page)!.at(-1)!
    // The page's click handler calls confirm(): Chromium answers the release only after the dialog closes.
    const dialog = new FakeDialog('confirm', 'Delete order 1042?')
    cdp.hold = (method, params) => {
      if (method !== 'Input.dispatchMouseEvent' || (params as { type?: string }).type !== 'mouseReleased') return undefined
      page.emit('dialog', dialog)
      return new Promise<void>(() => {})
    }
    void Effect.runPromise(first.input({ type: 'mouse', action: 'down', x: 5, y: 5, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 }))
    void Effect.runPromise(first.input({ type: 'mouse', action: 'up', x: 5, y: 5, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 }))
    await settle()
    // B is already attached and watches while the blocked controller's click holds the dialog.
    const second = await attach(harness, snapshot.tabId)
    await second.control()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    void Effect.runPromise(Scope.close(scope, Exit.void))
    await vi.advanceTimersByTimeAsync(CONTROL_RESTORE_DELAY_MS)
    const control = await second.control()
    expect(control).toMatchObject({ controller: 'you', dialog: { type: 'confirm', message: 'Delete order 1042?' } })
    await second.send({ type: 'dialog', accept: true })
    expect(dialog.answers).toEqual([{ accept: true, text: undefined }])
  })
})
