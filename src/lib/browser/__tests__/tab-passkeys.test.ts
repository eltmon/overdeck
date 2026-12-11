import type { BrowserStreamInput } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ServerTab, ViewerOutput } from '../host-types.js';
import { PASSKEY_BINDING, PASSKEY_CANCEL, PASSKEY_POLICY } from '../passkey-watch-script.js';
import { claimForAgent } from '../tab-control.js';
import { passkeyRequestOf } from '../tab-passkeys.js';
import { FakeCdp, hostHarness, settle, stopServerBrowser } from './browser-host-fakes.js';

// PAN-6046 (PRD WI-22, D-13, D-15): the passkey watch on a fake host and CDP session.

// Chromium answers every added script with an identifier; the shared fake answers {}.
const originalSend = FakeCdp.prototype.send;
let scripts = 0;

beforeEach(() => {
  scripts = 0;
  FakeCdp.prototype.send = async function (this: FakeCdp, method: string, params?: unknown) {
    const answer = await originalSend.call(this, method, params);
    if (
      method === 'Page.addScriptToEvaluateOnNewDocument' &&
      String((params as { source?: string }).source).includes(PASSKEY_BINDING)
    ) {
      scripts += 1;
      return { identifier: `passkey-script-${scripts}` };
    }
    return answer;
  };
});

afterEach(async () => {
  FakeCdp.prototype.send = originalSend;
  await stopServerBrowser();
});

async function setup() {
  const harness = hostHarness();
  const host = await harness.host();
  const snapshot = await Effect.runPromise(
    host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }),
  );
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/', 'A');
  await settle();
  const cdp: FakeCdp = harness.context.cdps.get(page)!;
  const scope = await Effect.runPromise(Scope.make());
  const attach = async () => {
    const viewer = await Effect.runPromise(
      host
        .attachViewer({
          tabId: snapshot.tabId,
          canOperate: true,
          maxWidth: 1280,
          maxHeight: 800,
          quality: 70,
          person: true,
        })
        .pipe(Scope.provide(scope)),
    );
    await settle();
    return {
      send: async (message: BrowserStreamInput) => {
        await Effect.runPromise(viewer.input(message));
        await settle();
      },
      passkey: async () =>
        (await Effect.runPromise(Queue.clear(viewer.output))).filter(
          (output): output is Extract<ViewerOutput, { type: 'passkeyRequest' }> => output.type === 'passkeyRequest',
        ),
    };
  };
  const tab = await Effect.runPromise(host.withLiveTab(snapshot.tabId, async (live: ServerTab) => live));
  const context = (id: number, origin: string) =>
    cdp.emit('Runtime.executionContextCreated', {
      context: { id, origin, auxData: { isDefault: true, frameId: 'main-frame' } },
    });
  const report = (contextId: number, pending: boolean, held = false) =>
    cdp.emit('Runtime.bindingCalled', {
      name: PASSKEY_BINDING,
      payload: JSON.stringify({ pending, held }),
      executionContextId: contextId,
    });
  const evaluated = () =>
    cdp.sent
      .filter((entry) => entry.method === 'Runtime.evaluate')
      .map((entry) => entry.params as { expression: string; contextId: number });
  return {
    cdp,
    tab,
    attach,
    context,
    report,
    evaluated,
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

describe('passkey watch', () => {
  it('installs the page-world binding and the watch script', async () => {
    const { cdp, close } = await setup();
    expect(cdp.sent).toContainEqual({ method: 'Runtime.addBinding', params: { name: PASSKEY_BINDING } });
    const script = cdp.sent.find(
      (entry) =>
        entry.method === 'Page.addScriptToEvaluateOnNewDocument' &&
        String((entry.params as { source: string }).source).includes(PASSKEY_CANCEL),
    );
    expect((script?.params as { runImmediately?: boolean }).runImmediately).toBe(true);
    await close();
  });

  it('publishes a pending request with its context origin to every viewer', async () => {
    const { attach, context, report, tab, close } = await setup();
    const controller = await attach();
    const watcher = await attach();
    await controller.passkey();
    await watcher.passkey();
    context(5, 'https://id.a.test');
    report(5, true);
    await settle();
    for (const viewer of [controller, watcher]) {
      expect(await viewer.passkey()).toEqual([
        {
          type: 'passkeyRequest',
          request: {
            requestId: '5:1',
            origin: 'https://id.a.test',
            requestedAt: expect.any(String),
            platform: 'linux',
            held: false,
          },
        },
      ]);
    }
    expect(passkeyRequestOf(tab)?.origin).toBe('https://id.a.test');
    // A viewer that attaches later is told at once.
    const late = await attach();
    expect((await late.passkey())[0]?.request?.requestId).toBe('5:1');
    await close();
  });

  it('cancels through the canceller for the controller, and clears once the page stops waiting', async () => {
    const { attach, context, report, evaluated, close } = await setup();
    const controller = await attach();
    context(5, 'https://a.test');
    report(5, true);
    await settle();
    await controller.passkey();
    await controller.send({ type: 'passkeyCancel', requestId: '5:1' });
    expect(evaluated()).toContainEqual({
      expression: expect.stringContaining(`${PASSKEY_CANCEL}"](false)`),
      contextId: 5,
    });
    report(5, false);
    await settle();
    expect(await controller.passkey()).toEqual([{ type: 'passkeyRequest', request: null }]);
    await close();
  });

  it('re-registers the script with the hold and sets the policy while an agent leads, and cancels held requests when the lead ends', async () => {
    const { cdp, attach, context, report, evaluated, tab, close } = await setup();
    const viewer = await attach();
    await viewer.send({ type: 'releaseControl' });
    context(5, 'https://a.test');
    const release = claimForAgent(tab, { agentId: 'agent-1', label: 'Agent' });
    await settle();
    await settle();
    expect(cdp.sent).toContainEqual({
      method: 'Page.removeScriptToEvaluateOnNewDocument',
      params: { identifier: 'passkey-script-1' },
    });
    const rebaked = cdp.sent.filter(
      (entry) =>
        entry.method === 'Page.addScriptToEvaluateOnNewDocument' &&
        String((entry.params as { source: string }).source).includes(PASSKEY_POLICY),
    );
    expect(String((rebaked.at(-1)?.params as { source: string }).source)).toContain('value: true');
    expect(evaluated()).toContainEqual({
      expression: `globalThis[${JSON.stringify(PASSKEY_POLICY)}] = true`,
      contextId: 5,
    });

    report(5, true, true);
    await settle();
    expect(passkeyRequestOf(tab)?.held).toBe(true);
    release();
    await settle();
    await settle();
    expect(evaluated()).toContainEqual({
      expression: expect.stringContaining(`${PASSKEY_CANCEL}"](true)`),
      contextId: 5,
    });
    expect(evaluated()).toContainEqual({
      expression: `globalThis[${JSON.stringify(PASSKEY_POLICY)}] = false`,
      contextId: 5,
    });
    await close();
  });

  it('clears the request on a main-frame cross-document navigation, not on a subframe one', async () => {
    const { cdp, attach, context, report, close } = await setup();
    const viewer = await attach();
    context(5, 'https://a.test');
    report(5, true);
    await settle();
    await viewer.passkey();
    cdp.emit('Page.frameNavigated', { frame: { id: 'child', parentId: 'main-frame' } });
    await settle();
    expect(await viewer.passkey()).toEqual([]);
    cdp.emit('Page.frameNavigated', { frame: { id: 'main-frame' } });
    await settle();
    expect(await viewer.passkey()).toEqual([{ type: 'passkeyRequest', request: null }]);
    await close();
  });
});
