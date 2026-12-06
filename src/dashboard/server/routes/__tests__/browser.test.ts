import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ServerBrowser } from '../../../../lib/browser/server-browser.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { getOverdeckHome } from '../../../../lib/paths.js';
import { hostHarness, stopServerBrowser, type HostHarness } from '../../../../lib/browser/__tests__/browser-host-fakes.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { browserRouteLayer } from '../browser.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

const AUTHED = { [INTERNAL_TOKEN_HEADER]: 'test-token' };

async function callRoute(
  harness: HostHarness,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = AUTHED,
) {
  const init: RequestInit = { method, headers: { 'Content-Type': 'application/json', ...headers } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const service = await harness.host();
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(browserRouteLayer), (app) =>
        app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.provideService(ServerBrowser, service)),
      ),
    ).pipe(Effect.provideService(ServerBrowser, service)),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body && responseBody.body.length > 0 ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

beforeEach(() => {
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
});

afterEach(async () => {
  await stopServerBrowser();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
});

describe('browser route scopes (PAN-6037, D-8)', () => {
  it('needs read:state for status and admin for every other browser route', () => {
    expect(requiredScopeFor('GET', '/api/browser/status')).toBe('read:state');
    for (const [method, path] of [
      ['GET', '/api/browser/tabs'],
      ['POST', '/api/browser/tabs'],
      ['GET', '/api/browser/tabs/t1'],
      ['DELETE', '/api/browser/tabs/t1'],
      ['POST', '/api/browser/tabs/t1/navigate'],
      ['POST', '/api/browser/tabs/t1/reload'],
      ['POST', '/api/browser/tabs/t1/history'],
      ['POST', '/api/browser/tabs/t1/load'],
    ] as const) {
      expect(requiredScopeFor(method, path)).toBe('admin');
    }
  });
});

describe('browser routes (PAN-6037)', () => {
  it('reports an engine that is not installed in status', async () => {
    const harness = hostHarness({
      engine: {
        access: async () => {
          throw new Error('ENOENT');
        },
      },
    });
    const res = await callRoute(harness, 'GET', '/api/browser/status');
    expect(res.status).toBe(200);
    expect(res.body.engine).toMatchObject({ ok: false, reason: 'engine_not_installed', fixCommand: 'pan browser setup' });
  });

  it('answers 503 browser_unavailable when a tab needs an engine that cannot start', async () => {
    const harness = hostHarness({
      engine: {
        access: async () => {
          throw new Error('ENOENT');
        },
      },
    });
    const res = await callRoute(harness, 'POST', '/api/browser/tabs', { owner: { kind: 'floating' } });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: 'browser_unavailable', reason: 'engine_not_installed', fixCommand: 'pan browser setup' });
  });

  it('refuses an unknown conversation owner with 404, and an unauthenticated mutation with the guard', async () => {
    const harness = hostHarness();
    const missing = await callRoute(harness, 'POST', '/api/browser/tabs', { owner: { kind: 'conversation', name: 'nobody' } });
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe('owner_not_found');
    const unauthenticated = await callRoute(harness, 'POST', '/api/browser/tabs', { owner: { kind: 'floating' } }, {});
    expect(unauthenticated.status).toBe(401);
    expect(harness.createContexts).not.toHaveBeenCalled();
  });

  it('opens, lists, reads, navigates and closes a tab', async () => {
    const harness = hostHarness();
    const opened = await callRoute(harness, 'POST', '/api/browser/tabs', {
      owner: { kind: 'issue', issueId: 'pan-9' },
      url: 'https://a.test',
    });
    expect(opened.status).toBe(201);
    const tabId = opened.body.tabId as string;
    expect(opened.body.owner).toEqual({ kind: 'issue', issueId: 'PAN-9' });

    const listed = await callRoute(harness, 'GET', '/api/browser/tabs?issue=pan-9');
    expect((listed.body.tabs as Array<{ tabId: string }>).map((tab) => tab.tabId)).toEqual([tabId]);
    expect(typeof listed.body.serverEpoch).toBe('string');
    expect((await callRoute(harness, 'GET', '/api/browser/tabs?floating=1')).body.tabs).toEqual([]);

    expect((await callRoute(harness, 'GET', `/api/browser/tabs/${tabId}`)).status).toBe(200);
    const navigated = await callRoute(harness, 'POST', `/api/browser/tabs/${tabId}/navigate`, { url: 'localhost:3000' });
    expect(navigated.status).toBe(200);
    expect(harness.context.pagesOpened[0]!.gotos).toContain('http://localhost:3000/');

    expect((await callRoute(harness, 'DELETE', `/api/browser/tabs/${tabId}`)).status).toBe(204);
    expect((await callRoute(harness, 'GET', `/api/browser/tabs/${tabId}`)).body.error).toBe('tab_not_found');
  });

  it('lists one floating group with ?floatingGroup= and every floating tab with ?floating=1 (PAN-6039 D-18)', async () => {
    const harness = hostHarness();
    const open = async (owner: unknown) => (await callRoute(harness, 'POST', '/api/browser/tabs', { owner })).body.tabId as string;
    const g1 = await open({ kind: 'floating', group: 'g1' });
    const g2 = await open({ kind: 'floating', group: 'g2' });
    const plain = await open({ kind: 'floating' });
    const ids = async (path: string) => ((await callRoute(harness, 'GET', path)).body.tabs as Array<{ tabId: string }>).map((tab) => tab.tabId)
    expect(await ids('/api/browser/tabs?floatingGroup=g1')).toEqual([g1]);
    expect(await ids('/api/browser/tabs?floatingGroup=g2')).toEqual([g2]);
    expect((await ids('/api/browser/tabs?floating=1')).sort()).toEqual([g1, g2, plain].sort());
    expect((await callRoute(harness, 'GET', '/api/browser/tabs?floatingGroup=g1&issue=PAN-1')).status).toBe(400);
    expect((await callRoute(harness, 'GET', '/api/browser/tabs?floatingGroup=g1&floating=1')).status).toBe(400);
    expect((await callRoute(harness, 'POST', '/api/browser/tabs', { owner: { kind: 'floating', group: '' } })).status).toBe(400);
  });

  it('maps bad input and host refusals to 400, 409 and 404', async () => {
    const harness = hostHarness({ config: { maxTabs: 1 } });
    expect((await callRoute(harness, 'POST', '/api/browser/tabs', { owner: { kind: 'nobody' } })).status).toBe(400);
    expect((await callRoute(harness, 'GET', '/api/browser/tabs?issue=PAN-1&floating=1')).status).toBe(400);
    const opened = await callRoute(harness, 'POST', '/api/browser/tabs', { owner: { kind: 'floating' } });
    const tabId = opened.body.tabId as string;
    const limit = await callRoute(harness, 'POST', '/api/browser/tabs', { owner: { kind: 'floating' } });
    expect(limit).toMatchObject({ status: 409, body: { error: 'tab_limit_reached', maxTabs: 1 } });
    const invalid = await callRoute(harness, 'POST', `/api/browser/tabs/${tabId}/navigate`, { url: 'javascript:alert(1)' });
    expect(invalid).toMatchObject({ status: 400, body: { error: 'invalid_url' } });
    expect((await callRoute(harness, 'POST', `/api/browser/tabs/${tabId}/history`, { delta: 2 })).status).toBe(400);
    expect((await callRoute(harness, 'POST', `/api/browser/tabs/${tabId}/history`, { delta: -1 })).body.error).toBe('no_history');
    expect((await callRoute(harness, 'POST', '/api/browser/tabs/missing/load', {})).status).toBe(404);
  });
});
