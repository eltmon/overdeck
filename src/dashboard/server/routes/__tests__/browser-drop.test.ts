/**
 * PAN-6039 (WI-16, D-19): `POST /api/browser/tabs/:tabId/drop/:dropId` against a real Effect server,
 * with tickets from a fake-engine host: 204 drops the files on the page, 404 for an unknown tab,
 * 409 drop_gone for an unknown, used, expired or superseded ticket, 413 over 20 files.
 */
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';

import type { BrowserStreamInput } from '@overdeck/contracts';
import { Context, Effect, Exit, Layer, Queue, Scope } from 'effect';
import { HttpRouter, HttpServer } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../../lib/access-tokens.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from '../../../../lib/browser/__tests__/browser-host-fakes.js';
import type { ViewerOutput } from '../../../../lib/browser/host-types.js';
import { _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { browserDropRouteLayer } from '../browser-drop.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

const originalHome = process.env.OVERDECK_HOME;
let home: string;
let scope: Scope.Closeable;
let port: number;
let token: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-6039-drop-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'drop-internal-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  _resetAccessTokensForTests();
  scope = await Effect.runPromise(Scope.make());
  const serverLayer = (await import('@effect/platform-node/NodeHttpServer')).layer(() => createServer(), { host: '127.0.0.1', port: 0 });
  const app = HttpRouter.serve(browserDropRouteLayer, { disableLogger: true }).pipe(Layer.provideMerge(serverLayer));
  const context = await Effect.runPromise(Layer.build(app).pipe(Effect.provideService(Scope.Scope, scope)));
  const address = Context.get(context, HttpServer.HttpServer).address;
  if (address._tag !== 'TcpAddress') throw new Error('expected a TCP address');
  port = address.port;
  token = (await createAccessToken({ name: 'admin', kind: 'token', scopes: ['admin'] })).token;
});

afterEach(async () => {
  vi.useRealTimers();
  await stopServerBrowser();
  await Effect.runPromise(Scope.close(scope, Exit.void));
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  _resetInternalTokenCacheForTests();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

const post = (tabId: string, dropId: string, files: ReadonlyArray<{ name: string; body: string }>) => {
  const form = new FormData();
  for (const file of files) form.append('file', new Blob([file.body], { type: 'text/plain' }), file.name);
  return fetch(`http://127.0.0.1:${port}/api/browser/tabs/${tabId}/drop/${dropId}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });
};

async function tabWithViewers(harness: HostHarness) {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/', 'A');
  await settle();
  const viewerScope = await Effect.runPromise(Scope.make());
  const attach = async () => {
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: snapshot.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(viewerScope)),
    );
    await settle();
    return {
      send: async (message: BrowserStreamInput) => {
        await Effect.runPromise(viewer.input(message));
        await settle();
      },
      tickets: async () =>
        (await Effect.runPromise(Queue.clear(viewer.output))).filter(
          (output): output is Extract<ViewerOutput, { type: 'dropTicket' }> => output.type === 'dropTicket',
        ),
    };
  };
  const controller = await attach();
  const watcher = await attach();
  const ticket = async () => {
    await controller.send({ type: 'dropStart', x: 40, y: 50, count: 1 });
    return (await controller.tickets()).at(-1)!.id;
  };
  return { tabId: snapshot.tabId, cdp: harness.context.cdps.get(page)!, controller, watcher, ticket, close: () => Effect.runPromise(Scope.close(viewerScope, Exit.void)) };
}

describe('POST /api/browser/tabs/:tabId/drop/:dropId', () => {
  it('drops the files on the page at the ticket point under their own names', async () => {
    const { tabId, cdp, ticket, close } = await tabWithViewers(hostHarness());
    const response = await post(tabId, await ticket(), [{ name: 'notes.txt', body: 'abc' }]);
    expect(response.status).toBe(204);
    const drags = cdp.sent.filter((entry) => entry.method === 'Input.dispatchDragEvent').map((entry) => entry.params as { type: string; x: number; y: number; data: { files: string[] } });
    expect(drags.map((drag) => drag.type)).toEqual(['dragEnter', 'dragOver', 'drop']);
    expect(drags[2]).toMatchObject({ x: 40, y: 50 });
    expect(drags[2]!.data.files.map((path) => basename(path))).toEqual(['notes.txt']);
    expect(drags[2]!.data.files[0]!.startsWith(join(home, 'browser', 'staging'))).toBe(true);
    expect(existsSync(join(home, 'tmp', 'browser-uploads'))).toBe(false);
    await close();
  });

  it('answers 404 for an unknown tab and 409 for an unknown or used ticket', async () => {
    const { tabId, ticket, close } = await tabWithViewers(hostHarness());
    expect((await post('no-such-tab', 'x', [{ name: 'a.txt', body: 'a' }])).status).toBe(404);
    expect((await post(tabId, 'no-such-drop', [{ name: 'a.txt', body: 'a' }])).status).toBe(409);
    const id = await ticket();
    expect((await post(tabId, id, [{ name: 'a.txt', body: 'a' }])).status).toBe(204);
    const again = await post(tabId, id, [{ name: 'a.txt', body: 'a' }]);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: 'drop_gone' });
    await close();
  });

  it('gives a watching viewer no ticket, and refuses a ticket after control moves', async () => {
    const { tabId, watcher, ticket, close } = await tabWithViewers(hostHarness());
    await watcher.send({ type: 'dropStart', x: 1, y: 1, count: 1 });
    expect(await watcher.tickets()).toEqual([]);
    const id = await ticket();
    await watcher.send({ type: 'takeControl' });
    expect((await post(tabId, id, [{ name: 'a.txt', body: 'a' }])).status).toBe(409);
    await close();
  });

  it('refuses a ticket older than 60 s', async () => {
    const { tabId, ticket, close } = await tabWithViewers(hostHarness());
    const id = await ticket();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 60_001);
    expect((await post(tabId, id, [{ name: 'a.txt', body: 'a' }])).status).toBe(409);
    await close();
  });

  it('answers 413 for 21 files', async () => {
    const { tabId, ticket, close } = await tabWithViewers(hostHarness());
    const files = Array.from({ length: 21 }, (_, index) => ({ name: `f-${index}.txt`, body: 'x' }));
    const response = await post(tabId, await ticket(), files);
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: 'drop_too_large', maxFiles: 20 });
    await close();
  });

  it('leaves the staging root empty after a 413', async () => {
    const { tabId, ticket, close } = await tabWithViewers(hostHarness());
    const files = Array.from({ length: 21 }, (_, index) => ({ name: `f-${index}.txt`, body: 'x' }));
    const response = await post(tabId, await ticket(), files);
    expect(response.status).toBe(413);
    expect(await readdir(join(home, 'browser', 'staging'))).toEqual([]);
    await close();
  });
});
