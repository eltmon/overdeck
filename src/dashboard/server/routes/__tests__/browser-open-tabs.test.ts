import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BrowserOpenTabs, type BrowserTabOwner } from '@overdeck/contracts';
import { Effect, Schema } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createOwnerWork } from '../../../../lib/browser/owner-work.js';
import { ServerBrowser } from '../../../../lib/browser/server-browser.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from '../../../../lib/browser/__tests__/browser-host-fakes.js';
import { setHeldIssueReader, setIssueStatesReader } from '../../../../lib/cloister/issue-state-index.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { archiveConversation, createConversation, getConversationByName, markConversationEnded } from '../../../../lib/overdeck/conversations.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { browserOpenTabsRouteLayer } from '../browser-open-tabs.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

// PAN-7711: GET /api/browser/open-tabs, with the conversations of a real database.

const originalHome = process.env.OVERDECK_HOME;
let home: string;
let takeBack: Array<() => void>;

async function callRoute(harness: HostHarness, method: string, path: string) {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { method, headers: { [INTERNAL_TOKEN_HEADER]: 'test-token' } }));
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
