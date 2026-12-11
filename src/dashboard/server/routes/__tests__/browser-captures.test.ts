import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BROWSER_NATIVE_UNSUPPORTED_COPY, type BrowserCapture } from '@overdeck/contracts';
import { Effect, Stream } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BrowserAgentError } from '../../../../lib/browser/agent-refs.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from '../../../../lib/browser/__tests__/browser-host-fakes.js';
import { BrowserCaptureError, captureName, writeCapture } from '../../../../lib/browser/captures/capture-store.js';
import { ServerBrowser } from '../../../../lib/browser/server-browser.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { PanOpen } from '../../services/open.js';
import { captureErrorResponse, makeBrowserCapturesRouteLayer, type CaptureRouteDeps } from '../browser-captures.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

// PAN-6052 (P16) WI-A7: the capture routes. The tab operations are injected; the captures folder is a temp home.

const AUTHED = { [INTERNAL_TOKEN_HEADER]: 'test-token' };
const NOW = Date.parse('2026-12-06T10:15:00Z');
const openInEditor = vi.fn(() => Effect.void);

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6052-capture-routes-'));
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
  rmSync(home, { recursive: true, force: true });
});

const fakeCapture = (name: string): BrowserCapture => ({
  name,
  kind: 'screenshot',
  path: join(home, name),
  mimeType: 'image/png',
  sizeBytes: 3,
  createdAt: new Date(NOW).toISOString(),
  pageUrl: 'https://a.test/',
});

function routeDeps(overrides: Partial<CaptureRouteDeps> = {}): CaptureRouteDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    home: () => home,
    now: () => NOW,
    settings: () => ({ retentionDays: 30, frameRate: 30, showInput: true }),
    warn: () => undefined,
    screenshot: async (tab) => {
      calls.push(`screenshot ${tab.tabId}`);
      return fakeCapture('browser-screenshot-a-test-20261206T101500Z-0a1b2c3d.png');
    },
    startRecording: async (tab, keyStyle) => {
      calls.push(`start ${tab.tabId} ${keyStyle}`);
      return { startedAt: 'x', endsAt: 'y', frameRate: 30, showInput: true };
    },
    stopRecording: async (tab) => {
      calls.push(`stop ${tab.tabId}`);
      return { capture: fakeCapture('browser-recording-a-test-20261206T101500Z-0a1b2c3d.webm'), truncated: false };
    },
    ...overrides,
    calls,
  };
}

async function callRoute(
  harness: HostHarness | null,
  deps: CaptureRouteDeps,
  method: string,
  path: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
) {
  const request = HttpServerRequest.fromWeb(
    new Request(`http://localhost${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(options.headers ?? AUTHED) },
      ...(method === 'POST' || method === 'DELETE' ? { body: JSON.stringify(options.body ?? {}) } : {}),
    }),
  );
  const host = harness ? await harness.host() : ({} as never);
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(makeBrowserCapturesRouteLayer(deps)), (app) =>
        app.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
          Effect.provideService(ServerBrowser, host),
          Effect.provideService(PanOpen, { openInEditor } as unknown as PanOpen['Service']),
        ),
      ),
    ),
  );
  const body = response.body as { _tag?: string; body?: Uint8Array; stream?: unknown };
  let bytes = Buffer.alloc(0);
  if (body._tag === 'Stream') {
    const chunks: Uint8Array[] = [];
    await Effect.runPromise(Stream.runForEach(body.stream as never, (chunk: Uint8Array) => Effect.sync(() => void chunks.push(chunk))));
    bytes = Buffer.concat(chunks);
  } else if (body.body) bytes = Buffer.from(body.body);
  const text = bytes.toString();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers as Record<string, string>, bytes, json };
}

async function openTab(harness: HostHarness): Promise<string> {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  harness.context.pagesOpened.at(-1)!.load('https://a.test/', 'A');
  await settle();
  return snapshot.tabId;
}

describe('tab capture routes', () => {
  it('takes a screenshot and starts and stops a recording on the live tab', async () => {
    const harness = hostHarness();
    const tabId = await openTab(harness);
    const deps = routeDeps();
    const shot = await callRoute(harness, deps, 'POST', `/api/browser/tabs/${tabId}/screenshot`);
    expect(shot).toMatchObject({ status: 201, json: { kind: 'screenshot' } });
    expect((await callRoute(harness, deps, 'POST', `/api/browser/tabs/${tabId}/recording`, { body: { action: 'start', keyStyle: 'mac' } })).status).toBe(201);
    expect(await callRoute(harness, deps, 'POST', `/api/browser/tabs/${tabId}/recording`, { body: { action: 'stop' } })).toMatchObject({
      status: 200,
      json: { truncated: false, capture: { kind: 'screenshot' } },
    });
    expect(deps.calls).toEqual([`screenshot ${tabId}`, `start ${tabId} mac`, `stop ${tabId}`]);
  });

  it('answers 400 for a bad recording body, 404 for an unknown tab and the copy of a capture error', async () => {
    const harness = hostHarness();
    const tabId = await openTab(harness);
    const deps = routeDeps({
      startRecording: async () => Promise.reject(BrowserCaptureError.of('recording_busy', { title: 'Docs' })),
      screenshot: async () => Promise.reject(BrowserCaptureError.of('capture_timeout')),
    });
    expect((await callRoute(harness, deps, 'POST', `/api/browser/tabs/${tabId}/recording`, { body: { action: 'start' } })).status).toBe(400);
    expect(await callRoute(harness, deps, 'POST', `/api/browser/tabs/${tabId}/recording`, { body: { action: 'start', keyStyle: 'pc' } })).toMatchObject({
      status: 409,
      json: { error: 'recording_busy', message: 'Another tab is being recorded: Docs. Stop that recording first.' },
    });
    expect(await callRoute(harness, deps, 'POST', `/api/browser/tabs/${tabId}/screenshot`)).toMatchObject({
      status: 503,
      json: { error: 'capture_timeout', message: 'The page did not produce a frame within 5 s. Try again.' },
    });
    expect(await callRoute(harness, deps, 'POST', '/api/browser/tabs/tab-missing/screenshot')).toMatchObject({ status: 404, json: { error: 'tab_not_found' } });
  });
});

describe('captures folder routes', () => {
  it('lists, serves (with a range), reveals, deletes and prunes captures', async () => {
    const deps = routeDeps();
    const capture = await writeCapture(home, captureName('screenshot', 'a.test', NOW, 'png'), Buffer.from('0123456789abcdef'));
    const list = await callRoute(null, deps, 'GET', '/api/browser/captures');
    expect(list).toMatchObject({ status: 200, json: { count: 1, totalBytes: 16, captures: [{ name: capture.name }] } });

    const file = await callRoute(null, deps, 'GET', `/api/browser/captures/${capture.name}`);
    expect(file.status).toBe(200);
    expect(file.bytes.toString()).toBe('0123456789abcdef');
    expect(file.headers['x-content-type-options']).toBe('nosniff');
    expect(file.headers['content-security-policy']).toBe("default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'");
    expect(file.headers['content-type']).toBe('image/png');

    const ranged = await callRoute(null, deps, 'GET', `/api/browser/captures/${capture.name}`, { headers: { ...AUTHED, Range: 'bytes=0-9' } });
    expect(ranged.status).toBe(206);
    expect(ranged.bytes.toString()).toBe('0123456789');
    expect(ranged.headers['content-range']).toBe('bytes 0-9/16');

    expect((await callRoute(null, deps, 'POST', `/api/browser/captures/${capture.name}/reveal`)).status).toBe(204);
    expect(openInEditor).toHaveBeenCalledWith({ editor: 'file-manager', reveal: true, cwd: capture.path });
    expect((await callRoute(null, deps, 'DELETE', `/api/browser/captures/${capture.name}`)).status).toBe(204);
    expect(await callRoute(null, deps, 'POST', '/api/browser/captures/prune')).toMatchObject({ status: 200, json: { removed: 0 } });
  });

  it('answers 404 capture_not_found for a name outside the pattern', async () => {
    const deps = routeDeps();
    for (const [method, path] of [
      ['GET', '/api/browser/captures/..%2F..%2Fetc%2Fpasswd'],
      ['GET', '/api/browser/captures/notes.txt'],
      ['DELETE', '/api/browser/captures/notes.txt'],
      ['POST', '/api/browser/captures/notes.txt/reveal'],
    ] as const) {
      expect(await callRoute(null, deps, method, path), `${method} ${path}`).toMatchObject({ status: 404, json: { error: 'capture_not_found' } });
    }
    expect(openInEditor).not.toHaveBeenCalled();
  });

  it('refuses a request without a dashboard credential', async () => {
    const deps = routeDeps();
    expect((await callRoute(null, deps, 'GET', '/api/browser/captures', { headers: {} })).status).toBeGreaterThanOrEqual(401);
    expect((await callRoute(null, deps, 'POST', '/api/browser/captures/prune', { headers: {} })).status).toBeGreaterThanOrEqual(401);
  });

  it('needs the admin scope for every capture route', () => {
    for (const [method, path] of [
      ['POST', '/api/browser/tabs/tab-1/screenshot'],
      ['POST', '/api/browser/tabs/tab-1/recording'],
      ['GET', '/api/browser/captures'],
      ['GET', '/api/browser/captures/browser-screenshot-a-20261206T101500Z-0a1b2c3d.png'],
      ['DELETE', '/api/browser/captures/browser-screenshot-a-20261206T101500Z-0a1b2c3d.png'],
      ['POST', '/api/browser/captures/browser-screenshot-a-20261206T101500Z-0a1b2c3d.png/reveal'],
      ['POST', '/api/browser/captures/prune'],
    ] as const) {
      expect(requiredScopeFor(method, path), `${method} ${path}`).toBe('admin');
    }
  });
});

describe('a native tab that cannot record (PAN-6050 WI-24 ac2)', () => {
  it('answers 409 browser_native_unsupported with the exact D-8 sentence the pane matches', async () => {
    const response = captureErrorResponse(new BrowserAgentError('browser_native_unsupported', BROWSER_NATIVE_UNSUPPORTED_COPY.recordingNeedsEngine));
    expect(response.status).toBe(409);
    const body = JSON.parse(new TextDecoder().decode((response.body as { body: Uint8Array }).body)) as { error: string; message: string };
    expect(body).toEqual({ error: 'browser_native_unsupported', message: BROWSER_NATIVE_UNSUPPORTED_COPY.recordingNeedsEngine });
  });
});
