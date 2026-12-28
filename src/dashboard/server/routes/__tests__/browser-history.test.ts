import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserTabOwner, BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createSqliteClosedTabStore } from '../../../../lib/browser/closed-tab-store.js';
import { createSqliteFaviconStore } from '../../../../lib/browser/favicon-store.js';
import { createSqliteHistoryStore } from '../../../../lib/browser/history-store.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { browserHistoryRouteLayer } from '../browser-history.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

// PAN-6039 (WI-12, D-7): the browser history routes.

const AUTHED = { [INTERNAL_TOKEN_HEADER]: 'test-token' };
const originalHome = process.env.OVERDECK_HOME;
let home: string;

async function callRoute(method: string, path: string, body?: unknown) {
  const init: RequestInit = { method, headers: { 'Content-Type': 'application/json', ...AUTHED } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(browserHistoryRouteLayer), (app) =>
        app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request)),
      ),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body && responseBody.body.length > 0 ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6039-history-routes-'));
  process.env.OVERDECK_HOME = home;
  closeOverdeckDatabase();
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
});

afterEach(() => {
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  closeOverdeckDatabase();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

const store = () => createSqliteHistoryStore();
const urls = (body: Record<string, unknown>) => (body.entries as Array<{ url: string }>).map((entry) => entry.url);

describe('browser history routes (PAN-6039)', () => {
  it('needs admin for every history route', () => {
    for (const [method, path] of [
      ['GET', '/api/browser/history'],
      ['POST', '/api/browser/history'],
      ['DELETE', '/api/browser/history'],
      ['DELETE', '/api/browser/history/entry-1'],
      ['GET', '/api/browser/closed-tabs'],
      ['DELETE', '/api/browser/closed-tabs/closed-1'],
    ] as const) {
      expect(requiredScopeFor(method, path)).toBe('admin');
    }
  });

  it('lists one entry with two visits for a URL visited twice in a project', async () => {
    await store().record({ projectKey: 'overdeck', profileId: 'default', url: 'https://a.test/', title: 'A' });
    await store().record({ projectKey: 'overdeck', profileId: 'default', url: 'https://a.test/', title: 'A' });
    await store().record({ projectKey: 'other', profileId: 'default', url: 'https://b.test/', title: 'B' });
    const listed = await callRoute('GET', '/api/browser/history?project=overdeck');
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual({ entries: [expect.objectContaining({ url: 'https://a.test/', visitCount: 2 })], nextCursor: null });
  });

  it('filters by q, orders by visits for order=frequent, and refuses a bad order or limit', async () => {
    for (const [url, title, times] of [
      ['https://shop.test/', '', 1],
      ['https://b.test/', 'Shop list', 3],
      ['https://c.test/', 'Other', 5],
    ] as const) {
      for (let i = 0; i < times; i++) await store().record({ projectKey: 'p', profileId: 'default', url, title });
    }
    expect(urls((await callRoute('GET', '/api/browser/history?order=frequent&q=shop')).body)).toEqual(['https://b.test/', 'https://shop.test/']);
    expect((await callRoute('GET', '/api/browser/history?order=oldest')).status).toBe(400);
    expect((await callRoute('GET', '/api/browser/history?limit=0')).status).toBe(400);
  });

  it('deletes an entry, puts it back with POST, and clears a project', async () => {
    await store().record({ projectKey: 'overdeck', profileId: 'default', url: 'https://a.test/', title: 'A' });
    await store().record({ projectKey: 'other', profileId: 'default', url: 'https://b.test/', title: 'B' });
    const [entry] = (await callRoute('GET', '/api/browser/history?project=overdeck')).body.entries as Array<{ entryId: string }>;
    const removed = await callRoute('DELETE', `/api/browser/history/${entry!.entryId}`);
    expect(removed).toEqual({ status: 200, body: { entry } });
    expect((await callRoute('DELETE', `/api/browser/history/${entry!.entryId}`)).body.error).toBe('history_entry_not_found');
    expect(urls((await callRoute('GET', '/api/browser/history?project=overdeck')).body)).toEqual([]);
    expect(await callRoute('POST', '/api/browser/history', removed.body.entry)).toEqual({ status: 201, body: { entry } });
    expect(urls((await callRoute('GET', '/api/browser/history?project=overdeck')).body)).toEqual(['https://a.test/']);
    expect((await callRoute('POST', '/api/browser/history', { url: 'https://x.test/' })).status).toBe(400);
    expect((await callRoute('DELETE', '/api/browser/history?project=other')).body).toEqual({ removed: 1 });
    expect((await callRoute('DELETE', '/api/browser/history')).body).toEqual({ removed: 1 });
  });

  it("carries each entry's stored origin favicon (FR-13)", async () => {
    await store().record({ projectKey: 'p', profileId: 'default', url: 'https://a.test/page', title: 'A' });
    await store().record({ projectKey: 'p', profileId: 'default', url: 'https://b.test/', title: 'B' });
    await createSqliteFaviconStore().set('https://a.test', 'data:image/png;base64,AAAA');
    const entries = (await callRoute('GET', '/api/browser/history')).body.entries as Array<{ url: string; favicon: string | null }>;
    expect(Object.fromEntries(entries.map((entry) => [entry.url, entry.favicon]))).toEqual({
      'https://a.test/page': 'data:image/png;base64,AAAA',
      'https://b.test/': null,
    });
  });

  describe('the tabs that Overdeck closed (PAN-7711)', () => {
    const closed = (project: string | null = 'overdeck') => createSqliteClosedTabStore({ projectForOwner: async () => project });
    const snapshotOf = (owner: BrowserTabOwner, url: string): BrowserTabSnapshot => ({
      tabId: 'tab-1', owner, profileId: 'default', executionHost: { kind: 'local' }, navStatus: { _tag: 'Success', url, title: 'T' },
      lifecycle: { _tag: 'Unloaded', reason: 'restored' }, canGoBack: false, canGoForward: false, viewport: { width: 1280, height: 800 },
      hidden: false, agent: null, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    });

    it('lists them for one owner, removes one, and refuses a call without one owner', async () => {
      const id = await closed().record(snapshotOf({ kind: 'issue', issueId: 'PAN-1' }, 'https://a.test/'));
      await closed().record(snapshotOf({ kind: 'conversation', name: 'conv a' }, 'https://b.test/'));
      const listed = await callRoute('GET', '/api/browser/closed-tabs?issue=pan-1');
      expect(listed).toEqual({ status: 200, body: { tabs: [expect.objectContaining({ closedTabId: id, url: 'https://a.test/', executionHost: { kind: 'local' } })] } });
      expect((await callRoute('GET', '/api/browser/closed-tabs?conversation=conv%20a')).body.tabs).toHaveLength(1);
      expect((await callRoute('GET', '/api/browser/closed-tabs')).status).toBe(400);
      expect((await callRoute('GET', '/api/browser/closed-tabs?issue=PAN-1&conversation=x')).status).toBe(400);
      expect(await callRoute('DELETE', `/api/browser/closed-tabs/${id}`)).toEqual({ status: 200, body: { removed: true } });
      expect(await callRoute('DELETE', `/api/browser/closed-tabs/${id}`)).toEqual({ status: 200, body: { removed: false } });
    });

    it('clears them with the history of their project, and all of them with all history', async () => {
      const owner = { kind: 'issue', issueId: 'PAN-1' } as const;
      await closed('overdeck').record(snapshotOf(owner, 'https://a.test/'));
      await closed('other').record(snapshotOf(owner, 'https://b.test/'));
      await callRoute('DELETE', '/api/browser/history?project=overdeck');
      expect((await closed().list(owner)).map((tab) => tab.url)).toEqual(['https://b.test/']);
      await callRoute('DELETE', '/api/browser/history');
      expect(await closed().list(owner)).toEqual([]);
    });
  });
});
