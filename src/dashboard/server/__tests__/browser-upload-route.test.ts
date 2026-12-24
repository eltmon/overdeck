/**
 * PAN-6038 (WI-10): `POST /api/browser/tabs/:tabId/file-chooser/:chooserId` against a real Effect
 * server with the browser host faked: 204 for the current chooser, 409 for a stale one, 413 over
 * 20 files. Parts stream into memory and never touch disk (PAN-6257): neither the old
 * `~/.overdeck/tmp/browser-uploads` nor the staging root `~/.overdeck/browser/staging` exists.
 */
import { createServer } from 'node:http';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Context, Effect, Exit, Layer, Scope } from 'effect';
import { HttpRouter, HttpServer } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../lib/access-tokens.js';
import type { BrowserUploadFile } from '../../../lib/browser/file-chooser.js';
import { BrowserTabNotFoundError, ServerBrowser } from '../../../lib/browser/server-browser.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { browserStreamRouteLayer, browserUploadLimits } from '../routes/browser-stream.js';
import { _resetDashboardSessionTokenForTests } from '../routes/dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../routes/origin-validation.js';

const CURRENT = 'chooser-current';
let received: Array<{ tabId: string; chooserId: string; files: ReadonlyArray<BrowserUploadFile>; onDiskDuringCall: boolean }>;

const pathExists = (path: string) => access(path).then(() => true, () => false);

/** Whether either the old tmp uploads dir or the new staging root exists. */
const onDisk = async () => (await pathExists(join(home, 'tmp', 'browser-uploads'))) || (await pathExists(join(home, 'browser', 'staging')));

const fakeBrowser = {
  answerFileChooser: (tabId: string, chooserId: string, files: ReadonlyArray<BrowserUploadFile>) =>
    Effect.gen(function* () {
      if (tabId === 'missing') return yield* Effect.fail(new BrowserTabNotFoundError({ tabId }));
      const onDiskDuringCall = yield* Effect.promise(() => onDisk());
      received.push({ tabId, chooserId, files, onDiskDuringCall });
      return chooserId === CURRENT;
    }),
} as unknown as ServerBrowser['Service'];

const originalHome = process.env.OVERDECK_HOME;
let home: string;
let scope: Scope.Closeable;
let port: number;
let token: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-6038-upload-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'upload-internal-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  _resetAccessTokensForTests();
  received = [];
  scope = await Effect.runPromise(Scope.make());
  const serverLayer = (await import('@effect/platform-node/NodeHttpServer')).layer(() => createServer(), { host: '127.0.0.1', port: 0 });
  const app = HttpRouter.serve(browserStreamRouteLayer, { disableLogger: true }).pipe(
    Layer.provide(Layer.succeed(ServerBrowser, fakeBrowser)),
    Layer.provideMerge(serverLayer),
  );
  const context = await Effect.runPromise(Layer.build(app).pipe(Effect.provideService(Scope.Scope, scope)));
  const address = Context.get(context, HttpServer.HttpServer).address;
  if (address._tag !== 'TcpAddress') throw new Error('expected a TCP address');
  port = address.port;
  token = (await createAccessToken({ name: 'admin', kind: 'token', scopes: ['admin'] })).token;
});

afterEach(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void));
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

const upload = (tabId: string, chooserId: string, files: ReadonlyArray<{ name: string; type: string; body: string }>) => {
  const form = new FormData();
  for (const file of files) form.append('file', new Blob([file.body], { type: file.type }), file.name);
  return fetch(`http://127.0.0.1:${port}/api/browser/tabs/${tabId}/file-chooser/${chooserId}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });
};

describe('POST /api/browser/tabs/:tabId/file-chooser/:chooserId', () => {
  it('answers the current chooser with the uploaded files, never touching disk', async () => {
    const response = await upload('tab-1', CURRENT, [
      { name: 'report.pdf', type: 'application/pdf', body: 'pdf bytes' },
      { name: 'photo.png', type: 'image/png', body: 'png bytes' },
    ]);
    expect(response.status).toBe(204);
    expect(received).toHaveLength(1);
    const call = received[0]!;
    expect(call.tabId).toBe('tab-1');
    expect(call.files.map((file) => ({ name: file.name, mimeType: file.mimeType, text: file.buffer.toString() }))).toEqual([
      { name: 'report.pdf', mimeType: 'application/pdf', text: 'pdf bytes' },
      { name: 'photo.png', mimeType: 'image/png', text: 'png bytes' },
    ]);
    expect(call.onDiskDuringCall).toBe(false);
    expect(await onDisk()).toBe(false);
  });

  it('cancels with an empty form', async () => {
    const response = await upload('tab-1', CURRENT, []);
    expect(response.status).toBe(204);
    expect(received[0]!.files).toEqual([]);
  });

  it('answers 409 chooser_gone for a stale chooser id', async () => {
    const response = await upload('tab-1', 'chooser-stale', [{ name: 'a.txt', type: 'text/plain', body: 'a' }]);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'chooser_gone' });
    expect(await onDisk()).toBe(false);
  });

  it('answers 404 for an unknown tab', async () => {
    const response = await upload('missing', CURRENT, [{ name: 'a.txt', type: 'text/plain', body: 'a' }]);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: 'tab_not_found' });
  });

  it('answers 413 for 21 files and keeps nothing', async () => {
    const files = Array.from({ length: 21 }, (_, index) => ({ name: `f${index}.txt`, type: 'text/plain', body: String(index) }));
    const response = await upload('tab-1', CURRENT, files);
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: 'upload_too_large', maxFiles: 20 });
    expect(received).toEqual([]);
    expect(await onDisk()).toBe(false);
  });

  it('answers 413 for a file over the per-file limit and for a body over the total limit', async () => {
    const saved = { ...browserUploadLimits };
    try {
      browserUploadLimits.maxFileBytes = 8;
      browserUploadLimits.maxTotalBytes = 12;
      const big = await upload('tab-1', CURRENT, [{ name: 'big.txt', type: 'text/plain', body: 'x'.repeat(9) }])
      expect(big.status).toBe(413)
      const total = await upload('tab-1', CURRENT, [
        { name: 'a.txt', type: 'text/plain', body: 'x'.repeat(7) },
        { name: 'b.txt', type: 'text/plain', body: 'y'.repeat(7) },
      ])
      expect(total.status).toBe(413)
      const fits = await upload('tab-1', CURRENT, [{ name: 'ok.txt', type: 'text/plain', body: 'x'.repeat(8) }])
      expect(fits.status).toBe(204)
      expect(received).toHaveLength(1)
      expect(await onDisk()).toBe(false)
    } finally {
      Object.assign(browserUploadLimits, saved)
    }
  });

  it('delivers a 2 MiB file byte-for-byte', async () => {
    const original = Buffer.alloc(2 * 1024 * 1024);
    for (let index = 0; index < original.length; index++) original[index] = index % 256;
    const form = new FormData();
    form.append('file', new Blob([original], { type: 'application/octet-stream' }), 'big.bin');
    const response = await fetch(`http://127.0.0.1:${port}/api/browser/tabs/tab-1/file-chooser/${CURRENT}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    expect(response.status).toBe(204);
    const [file] = received[0]!.files;
    expect(file!.buffer.length).toBe(original.length);
    expect(Buffer.from(file!.buffer).equals(original)).toBe(true);
  });

  it('rejects a request without a credential', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/browser/tabs/tab-1/file-chooser/${CURRENT}`, {
      method: 'POST',
      body: new FormData(),
    });
    expect(response.status).toBe(401);
  });
});
