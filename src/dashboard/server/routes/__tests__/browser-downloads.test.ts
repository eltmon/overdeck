import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Exit, Queue, Scope } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeDownload, hostHarness, settle, stopServerBrowser } from '../../../../lib/browser/__tests__/browser-host-fakes.js';
import type { ViewerOutput } from '../../../../lib/browser/host-types.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { PanOpen } from '../../services/open.js';
import { browserDownloadsRouteLayer } from '../browser-downloads.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

// PAN-6039 (WI-14, D-9): the download routes.

const AUTHED = { [INTERNAL_TOKEN_HEADER]: 'test-token' };
let dir: string;
const openInEditor = vi.fn(() => Effect.void);

async function callRoute(method: string, path: string) {
  const request = HttpServerRequest.fromWeb(
    new Request(`http://localhost${path}`, { method, headers: { 'Content-Type': 'application/json', ...AUTHED }, ...(method === 'POST' ? { body: '{}' } : {}) }),
  );
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(browserDownloadsRouteLayer), (app) =>
        app.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
          Effect.provideService(PanOpen, { openInEditor } as unknown as PanOpen['Service']),
        ),
      ),
    ),
  );
  return { status: response.status, headers: response.headers, text: await bodyText(response) };
}

/** The response body as text (a stream or a JSON body). */
async function bodyText(response: { body: unknown }): Promise<string> {
  const body = response.body as { _tag?: string; body?: Uint8Array; stream?: unknown };
  if (body._tag === 'Stream') {
    const chunks: Uint8Array[] = [];
    const { Stream } = await import('effect');
    await Effect.runPromise(Stream.runForEach(body.stream as never, (chunk: Uint8Array) => Effect.sync(() => void chunks.push(chunk))));
    return Buffer.concat(chunks).toString();
  }
  return body.body ? new TextDecoder().decode(body.body) : '';
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-6039-download-routes-'));
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  openInEditor.mockClear();
});

afterEach(async () => {
  await stopServerBrowser();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  rmSync(dir, { recursive: true, force: true });
});

async function tabWithDownload(hold: boolean) {
  const harness = hostHarness({ config: { downloadsDir: dir } });
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/', 'A');
  await settle();
  const scope = await Effect.runPromise(Scope.make());
  const viewer = await Effect.runPromise(
    host.attachViewer({ tabId: snapshot.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
  );
  page.emit('download', fakeDownload('report.txt', 'hello file', hold));
  const items = async () => {
    const outputs: ViewerOutput[] = await Effect.runPromise(Queue.clear(viewer.output));
    return outputs.filter((output) => output.type === 'downloads').at(-1);
  };
  let latest: Extract<ViewerOutput, { type: 'downloads' }> | undefined;
  await vi.waitFor(async () => {
    latest = (await items()) ?? latest;
    expect(latest?.items[0]?.state).toBe(hold ? 'inProgress' : 'completed');
  });
  return { tabId: snapshot.tabId, id: latest!.items[0]!.id, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

describe('browser download routes (PAN-6039)', () => {
  it('needs admin for every download route', () => {
    for (const [method, path] of [
      ['GET', '/api/browser/tabs/t1/downloads/d1'],
      ['POST', '/api/browser/tabs/t1/downloads/d1/cancel'],
      ['POST', '/api/browser/tabs/t1/downloads/d1/reveal'],
    ] as const) {
      expect(requiredScopeFor(method, path)).toBe('admin');
    }
  });

  it('answers 404 for an unknown tab or download', async () => {
    expect((await callRoute('GET', '/api/browser/tabs/nope/downloads/nope')).status).toBe(404);
    expect((await callRoute('POST', '/api/browser/tabs/nope/downloads/nope/cancel')).status).toBe(404);
  });

  it('refuses the file while in progress, cancels it, and refuses a second cancel', async () => {
    const { tabId, id, close } = await tabWithDownload(true);
    const notReady = await callRoute('GET', `/api/browser/tabs/${tabId}/downloads/${id}`);
    expect(notReady.status).toBe(409);
    expect(JSON.parse(notReady.text)).toMatchObject({ error: 'download_not_ready', state: 'inProgress' });
    expect((await callRoute('POST', `/api/browser/tabs/${tabId}/downloads/${id}/cancel`)).status).toBe(204);
    expect((await callRoute('POST', `/api/browser/tabs/${tabId}/downloads/${id}/cancel`)).status).toBe(409);
    await close();
  });

  it('streams a finished file as an attachment and reveals it in its folder', async () => {
    const { tabId, id, close } = await tabWithDownload(false);
    const file = await callRoute('GET', `/api/browser/tabs/${tabId}/downloads/${id}`);
    expect(file.status).toBe(200);
    expect(file.text).toBe('hello file');
    expect(String(file.headers['content-disposition'])).toContain('attachment; filename="report.txt"');
    expect((await callRoute('POST', `/api/browser/tabs/${tabId}/downloads/${id}/reveal`)).status).toBe(204);
    expect(openInEditor).toHaveBeenCalledWith({ editor: 'file-manager', reveal: true, cwd: join(dir, 'report.txt') });
    await close();
  });
});
