import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BrowserOpenTabs, type BrowserTabOwner } from '@overdeck/contracts';
import { Effect, Schema } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createSqliteClosedTabStore } from '../../../../lib/browser/closed-tab-store.js';
import { createOwnerWork } from '../../../../lib/browser/owner-work.js';
import { ServerBrowser } from '../../../../lib/browser/server-browser.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from '../../../../lib/browser/__tests__/browser-host-fakes.js';
import { setHeldIssueReader, setIssueStatesReader } from '../../../../lib/cloister/issue-state-index.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { archiveConversation, createConversation, getConversationByName, markConversationEnded, unarchiveConversation } from '../../../../lib/overdeck/conversations.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { browserOpenTabsRouteLayer } from '../browser-open-tabs.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

// PAN-7711: GET /api/browser/open-tabs, with the conversations of a real database.

const originalHome = process.env.OVERDECK_HOME;
let home: string;
let takeBack: Array<() => void>;

async function callRoute(harness: HostHarness, method: string, path: string, body?: unknown) {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method,
    headers: { [INTERNAL_TOKEN_HEADER]: 'test-token', 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const service = await harness.host();
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(browserOpenTabsRouteLayer), (app) =>
        app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.provideService(ServerBrowser, service)),
      ),
    ).pipe(Effect.provideService(ServerBrowser, service)),
  );
  const bytes = (response.body as { body?: Uint8Array } | null)?.body;
  return { status: response.status, body: JSON.parse(new TextDecoder().decode(bytes)) as unknown };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7711-open-tabs-'));
  process.env.OVERDECK_HOME = home;
  closeOverdeckDatabase();
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  takeBack = [
    setIssueStatesReader((ids) => new Map(ids.map((id) => [id, id === 'PAN-1' ? 'closed' : 'unknown']))),
    setHeldIssueReader((id) => (id === 'PAN-1' ? { title: 'Closed issue', closedAt: '2026-12-01T00:00:00.000Z' } : null)),
  ];
});

afterEach(async () => {
  await stopServerBrowser();
  for (const back of takeBack) back();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  closeOverdeckDatabase();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

describe('GET /api/browser/open-tabs (PAN-7711)', () => {
  it('needs admin', () => {
    expect(requiredScopeFor('GET', '/api/browser/open-tabs')).toBe('admin');
  });

  it('lists the tabs of all owners with the state of their work, closable tabs first', async () => {
    for (const [name, title] of [['conv-old', 'Archived work'], ['conv-ended', 'Ended work']] as const) {
      createConversation({ name, title, tmuxSession: name, cwd: home });
      markConversationEnded(name);
    }
    archiveConversation('conv-old');
    const harness = hostHarness({ deps: { conversationExists: () => true, ownerWork: createOwnerWork() } });
    const host = await harness.host();
    const owners: BrowserTabOwner[] = [
      { kind: 'conversation', name: 'conv-ended' },
      { kind: 'conversation', name: '@env-1/far' },
      { kind: 'issue', issueId: 'PAN-9' },
      { kind: 'conversation', name: 'conv-old' },
      { kind: 'issue', issueId: 'PAN-1' },
    ];
    for (const owner of owners) await Effect.runPromise(host.openTab({ owner, url: 'https://a.test/' }));
    await settle();

    const { status, body } = await callRoute(harness, 'GET', '/api/browser/open-tabs');
    expect(status).toBe(200);
    const { maxTabs, tabs } = Schema.decodeUnknownSync(BrowserOpenTabs)(body);
    expect(maxTabs).toBe(32);
    expect(tabs.map(({ owner, work, ownerTitle, finishedAt, closable }) => ({ owner, work, ownerTitle, finishedAt, closable }))).toEqual([
      { owner: owners[3], work: 'finished', ownerTitle: 'Archived work', finishedAt: getConversationByName('conv-old')!.archivedAt, closable: true },
      { owner: owners[4], work: 'finished', ownerTitle: 'Closed issue', finishedAt: '2026-12-01T00:00:00.000Z', closable: true },
      { owner: owners[1], work: 'unknown', ownerTitle: null, finishedAt: null, closable: false },
      { owner: owners[2], work: 'unknown', ownerTitle: null, finishedAt: null, closable: false },
      { owner: owners[0], work: 'open', ownerTitle: 'Ended work', finishedAt: null, closable: false },
    ]);
    expect(tabs.every((tab) => !Number.isNaN(Date.parse(tab.openedAt)))).toBe(true);
  });
});

describe('POST /api/browser/open-tabs/close-finished (PAN-7711)', () => {
  const PATH = '/api/browser/open-tabs/close-finished';
  const old: BrowserTabOwner = { kind: 'conversation', name: 'conv-old' };
  /** 18 tabs of an archived conversation and 14 of open work. */
  const full = async () => {
    createConversation({ name: 'conv-old', title: 'Archived work', tmuxSession: 'conv-old', cwd: home });
    archiveConversation('conv-old');
    const harness = hostHarness({ deps: { conversationExists: () => true, ownerWork: createOwnerWork(), closedTabs: createSqliteClosedTabStore() } });
    const host = await harness.host();
    const ids: string[] = [];
    for (let index = 0; index < 32; index++) {
      const owner: BrowserTabOwner = index < 18 ? old : { kind: 'issue', issueId: 'PAN-9' };
      ids.push((await Effect.runPromise(host.openTab({ owner, url: `https://site-${index}.test/` }))).tabId);
    }
    await settle();
    const listed = async () => (await Effect.runPromise(host.listTabs({ includeHidden: true }))).tabs.map((tab) => tab.tabId);
    return { harness, host, ids, listed };
  };

  it('needs admin', () => {
    expect(requiredScopeFor('POST', PATH)).toBe('admin');
  });

  it('closes the 18 tabs of finished work, keeps the other 14, and keeps the 18 addresses', async () => {
    const { harness, ids, listed } = await full();
    expect(await callRoute(harness, 'POST', PATH, { tabIds: ids.slice(0, 18) })).toEqual({ status: 200, body: { closed: ids.slice(0, 18), kept: [] } });
    expect(await listed()).toEqual(ids.slice(18));
    expect((await createSqliteClosedTabStore().list(old)).map((tab) => tab.url).sort()).toEqual(
      Array.from({ length: 18 }, (_, index) => `https://site-${index}.test/`).sort(),
    );
  });

  it('keeps a tab that came into use, and every tab once the conversation is unarchived', async () => {
    const { harness, host, ids, listed } = await full();
    await Effect.runPromise(host.protect(ids[0]!, 'test'));
    expect((await callRoute(harness, 'POST', PATH, { tabIds: ids.slice(0, 2) })).body).toEqual({ closed: [ids[1]], kept: [ids[0]] });
    unarchiveConversation('conv-old');
    expect((await callRoute(harness, 'POST', PATH, { tabIds: ids.slice(2, 18) })).body).toEqual({ closed: [], kept: ids.slice(2, 18) });
    expect(await listed()).toHaveLength(31);
  });

  it.each([
    ['no tabIds', {}],
    ['an empty list', { tabIds: [] }],
    ['65 ids', { tabIds: Array.from({ length: 65 }, (_, index) => `tab-${index}`) }],
    ['an id that is no text', { tabIds: [1] }],
  ])('refuses %s and closes nothing', async (_name, body) => {
    const { harness, listed } = await full();
    expect((await callRoute(harness, 'POST', PATH, body)).status).toBe(400);
    expect(await listed()).toHaveLength(32);
  });
});
