import type { BrowserStreamInput } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { answerProbe, EDITABLE_AT_POINT_SCRIPT } from '../editable-probe.js';
import type { ViewerOutput } from '../host-types.js';
import type { BrowserViewer } from '../viewer.js';
import { hostHarness, settle, stopServerBrowser, type FakeCdp, type FakePage, type HostHarness } from './browser-host-fakes.js';

// PAN-6051 WI-3 (D-6): the editable probe script and its dispatch, answered to the asking viewer only.

afterEach(async () => {
  await stopServerBrowser();
});

/** A stand-in element: the fields the script reads, nothing else. */
interface FixtureElement {
  readonly tagName: string;
  readonly type?: string;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly isContentEditable?: boolean;
  readonly role?: string;
  readonly parent?: FixtureElement;
  shadowRoot?: { elementFromPoint: (x: number, y: number) => FixtureElement | null } | null;
  control?: FixtureElement;
  closest?: (selector: string) => FixtureElement | null;
}

/** `closest('[role="textbox"]')` over the stand-in's parent chain. */
function element(fields: Omit<FixtureElement, 'closest'>): FixtureElement {
  const self: FixtureElement = {
    ...fields,
    closest: (selector) => {
      expect(selector).toBe('[role="textbox"]');
      for (let node: FixtureElement | undefined = self; node; node = node.parent) if (node.role === 'textbox') return node;
      return null;
    },
  };
  return self;
}

/** Runs the script with `document.elementFromPoint` answering `target`. */
function editableAt(target: FixtureElement | null): boolean {
  const run = new Function('document', `return (${EDITABLE_AT_POINT_SCRIPT})(10, 20);`) as (document: unknown) => boolean;
  return run({ elementFromPoint: (x: number, y: number) => (x === 10 && y === 20 ? target : null) });
}

describe('EDITABLE_AT_POINT_SCRIPT', () => {
  it('is true at a text input, a textarea, a contenteditable element, a role=textbox element and an input inside an open shadow root', () => {
    expect(editableAt(element({ tagName: 'INPUT', type: 'text' }))).toBe(true);
    expect(editableAt(element({ tagName: 'INPUT', type: 'search' }))).toBe(true);
    expect(editableAt(element({ tagName: 'TEXTAREA' }))).toBe(true);
    expect(editableAt(element({ tagName: 'DIV', isContentEditable: true }))).toBe(true);
    expect(editableAt(element({ tagName: 'DIV', role: 'textbox' }))).toBe(true);
    expect(editableAt(element({ tagName: 'SPAN', parent: element({ tagName: 'DIV', role: 'textbox' }) }))).toBe(true);
    const inner = element({ tagName: 'INPUT', type: 'email' });
    const host = element({ tagName: 'MY-FIELD' });
    host.shadowRoot = { elementFromPoint: () => inner };
    expect(editableAt(host)).toBe(true);
  });

  it('is false at a checkbox input, a plain div, a disabled or read-only field and empty space', () => {
    expect(editableAt(element({ tagName: 'INPUT', type: 'checkbox' }))).toBe(false);
    expect(editableAt(element({ tagName: 'DIV' }))).toBe(false);
    expect(editableAt(element({ tagName: 'INPUT', type: 'text', disabled: true }))).toBe(false);
    expect(editableAt(element({ tagName: 'TEXTAREA', readOnly: true }))).toBe(false);
    expect(editableAt(null)).toBe(false);
  });

  it('follows a label to its control', () => {
    expect(editableAt({ ...element({ tagName: 'LABEL' }), control: element({ tagName: 'INPUT', type: 'text' }) })).toBe(true);
  });
});

describe('answerProbe', () => {
  it('answers editable false when the evaluation throws', async () => {
    const pushed: ViewerOutput[] = [];
    const session = { send: async () => Promise.reject(new Error('Target closed')) };
    await answerProbe({ session: session as never, push: (output) => void pushed.push(output) }, { type: 'probe', x: 3, y: 4 });
    expect(pushed).toEqual([{ type: 'probe', x: 3, y: 4, editable: false }]);
  });
});

async function openTab(harness: HostHarness): Promise<{ tabId: string; page: FakePage }> {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/', 'A');
  await settle();
  return { tabId: snapshot.tabId, page };
}

async function attach(harness: HostHarness, tabId: string, page: FakePage) {
  const host = await harness.host();
  const scope = await Effect.runPromise(Scope.make());
  const viewer: BrowserViewer = await Effect.runPromise(
    host.attachViewer({ tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
  );
  const cdp: FakeCdp = harness.context.viewerCdps.get(page)!.at(-1)!;
  return {
    cdp,
    send: (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message)),
    probes: async () => {
      await settle();
      return (await Effect.runPromise(Queue.clear(viewer.output))).filter((output) => output.type === 'probe');
    },
    evaluations: () => cdp.sent.filter((entry) => entry.method === 'Runtime.evaluate' && String((entry.params as { expression?: string }).expression).includes('elementFromPoint')),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

describe('probe dispatch (viewer-input.ts)', () => {
  it('answers the controlling viewer only, with the evaluated value', async () => {
    const harness = hostHarness();
    const { tabId, page } = await openTab(harness);
    const controller = await attach(harness, tabId, page);
    const watcher = await attach(harness, tabId, page);
    controller.cdp.reply = (method, params) =>
      method === 'Runtime.evaluate' && String((params as { expression?: string }).expression).includes('elementFromPoint')
        ? { result: { value: true } }
        : undefined;
    await watcher.probes();
    await controller.probes();
    await controller.send({ type: 'probe', x: 12, y: 34 });
    expect(controller.evaluations()).toEqual([
      { method: 'Runtime.evaluate', params: { expression: `(${EDITABLE_AT_POINT_SCRIPT})(12, 34)`, returnByValue: true } },
    ]);
    expect(await controller.probes()).toEqual([{ type: 'probe', x: 12, y: 34, editable: true }]);
    expect(await watcher.probes()).toEqual([]);
  });

  it('runs nothing and answers nothing for a watching viewer', async () => {
    const harness = hostHarness();
    const { tabId, page } = await openTab(harness);
    await attach(harness, tabId, page);
    const watcher = await attach(harness, tabId, page);
    await watcher.probes();
    await watcher.send({ type: 'probe', x: 1, y: 2 });
    expect(watcher.evaluations()).toEqual([]);
    expect(await watcher.probes()).toEqual([]);
  });

  it('answers editable false when the CDP evaluation throws', async () => {
    const harness = hostHarness();
    const { tabId, page } = await openTab(harness);
    const controller = await attach(harness, tabId, page);
    controller.cdp.reply = (method, params) => {
      if (method === 'Runtime.evaluate' && String((params as { expression?: string }).expression).includes('elementFromPoint')) {
        throw new Error('Execution context was destroyed');
      }
      return undefined;
    };
    await controller.probes();
    await controller.send({ type: 'probe', x: 5, y: 6 });
    expect(await controller.probes()).toEqual([{ type: 'probe', x: 5, y: 6, editable: false }]);
  });
});
