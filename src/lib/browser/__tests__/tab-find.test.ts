import type { BrowserStreamInput } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import type { ViewerOutput } from '../host-types.js';
import { toFindResult } from '../tab-find.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from './browser-host-fakes.js';

// PAN-6039 (WI-11, D-8): find in page through the overdeck-chrome world.

afterEach(async () => {
  await stopServerBrowser();
});

async function setup(harness: HostHarness) {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/', 'A');
  await settle();
  const cdp = harness.context.cdps.get(page)!;
  const calls: string[] = [];
  let active = 0;
  cdp.reply = (method, params) => {
    const expression = (params as { expression?: string } | undefined)?.expression ?? '';
    if (method !== 'Runtime.evaluate' || !expression.includes('__overdeckFind.')) return undefined;
    const call = expression.slice(expression.lastIndexOf('__overdeckFind.') + '__overdeckFind.'.length);
    calls.push(call);
    if (call.startsWith('search(')) active = 0;
    if (call === 'move(true)') active = (active + 1) % 3;
    return { result: { value: call === 'stop()' ? { activeIndex: -1, total: 0, capped: false } : { activeIndex: active, total: 3, capped: false } } };
  };
  const attach = async () => {
    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: snapshot.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
    await settle();
    await Effect.runPromise(Queue.clear(viewer.output));
    return {
      send: async (message: BrowserStreamInput) => {
        await Effect.runPromise(viewer.input(message));
        await settle();
      },
      results: async () =>
        (await Effect.runPromise(Queue.clear(viewer.output))).filter(
          (output): output is Extract<ViewerOutput, { type: 'findResult' }> => output.type === 'findResult',
        ),
      close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
    };
  };
  return { page, calls, attach };
}

const FIND = (text: string, findNext = false): BrowserStreamInput => ({ type: 'find', text, forward: true, findNext });

describe('find on the host', () => {
  it('searches a new text, moves on findNext with the same text, and answers the controller only', async () => {
    const harness = hostHarness();
    const { calls, attach } = await setup(harness);
    const controller = await attach();
    const watcher = await attach();
    await controller.send(FIND('hello'));
    expect(await controller.results()).toEqual([{ type: 'findResult', text: 'hello', activeIndex: 0, total: 3, capped: false }]);
    await controller.send(FIND('hello', true));
    await controller.send(FIND('hello', true));
    await controller.send(FIND('hello', true));
    expect((await controller.results()).map((result) => result.activeIndex)).toEqual([1, 2, 0]);
    await controller.send(FIND('world', true));
    expect(calls).toEqual(['search("hello")', 'move(true)', 'move(true)', 'move(true)', 'search("world")']);
    expect(await watcher.results()).toEqual([]);
    await watcher.close();
    await controller.close();
  });

  it('clears the highlights on findStop and sends an empty result when the main frame navigates', async () => {
    const harness = hostHarness();
    const { page, calls, attach } = await setup(harness);
    const controller = await attach();
    await controller.send(FIND('hello'));
    await controller.send({ type: 'findStop' });
    expect(calls.at(-1)).toBe('stop()');
    await controller.results();
    await controller.send(FIND('hello'));
    await controller.results();
    page.emit('framenavigated', page.mainFrame());
    await settle();
    expect(await controller.results()).toEqual([{ type: 'findResult', text: '', activeIndex: -1, total: 0, capped: false }]);
    // Without an active search a navigation sends nothing.
    page.emit('framenavigated', page.mainFrame());
    await settle();
    expect(await controller.results()).toEqual([]);
    await controller.close();
  });

  it('reads a malformed script answer as no match', () => {
    expect(toFindResult(null, 'x')).toEqual({ text: 'x', activeIndex: -1, total: 0, capped: false });
    expect(toFindResult({ activeIndex: 4, total: 9, capped: true }, 'x')).toEqual({ text: 'x', activeIndex: 4, total: 9, capped: true });
  });
});
