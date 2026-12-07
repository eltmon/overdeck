import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { SharedConversationRow } from '@overdeck/contracts';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { browserRouteLayer } from '../../../dashboard/server/routes/browser.js';
import { _resetDashboardSessionTokenForTests } from '../../../dashboard/server/routes/dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../../../dashboard/server/routes/origin-validation.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../internal-token.js';
import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { replaceLinkedConversations } from '../../overdeck/linked-conversations.js';
import { createOwnerProject } from '../owner-project.js';
import { ServerBrowser } from '../server-browser.js';
import { defaultConversationExists } from '../server-browser-deps.js';
import { hostHarness, stopServerBrowser } from './browser-host-fakes.js';

// PAN-6047 WI-13 (D-11): linked conversations as browser tab owners.

const row = (name: string, releasedTo: string | null, projectKey: string | null = null): SharedConversationRow => ({
  name,
  title: name,
  nativeSessionId: null,
  harness: 'claude-code',
  model: null,
  status: 'active',
  sessionAlive: true,
  isWorking: false,
  lastActivityAt: null,
  projectKey,
  gitOrigin: null,
  cwd: '/remote/app',
  issueId: null,
  tmuxSession: `conv-${name}`,
  releasedTo,
  createdAt: '2026-12-06T00:00:00.000Z',
  pullable: true,
  vaultId: null,
});

describe('linked conversation owners (PAN-6047 D-11)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6047-linked-owners-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
    replaceLinkedConversations('env-1', [row('abc', null, 'acme'), row('def', 'env-2')], 'hash-1');
  });

  afterEach(async () => {
    await stopServerBrowser();
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('accepts a cached unreleased linked conversation and refuses a released or unknown one', async () => {
    expect(await defaultConversationExists('@env-1/abc')).toBe(true);
    expect(await defaultConversationExists('@env-1/def')).toBe(false);
    expect(await defaultConversationExists('@env-1/zzz')).toBe(false);
    expect(await defaultConversationExists('@env-9/abc')).toBe(false);
  });

  it("reads a linked conversation's project from its cached row", async () => {
    const projectFor = createOwnerProject();
    expect(await projectFor({ kind: 'conversation', name: '@env-1/abc' })).toBe('acme');
    expect(await projectFor({ kind: 'conversation', name: '@env-1/def' })).toBeNull();
  });

  it('opens a tab for a linked conversation owner through POST /api/browser/tabs', async () => {
    process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
    delete process.env.OVERDECK_TRUSTED_ORIGINS;
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetTrustedOriginsForTests();
    const harness = hostHarness({ deps: { conversationExists: defaultConversationExists } });
    const service = await harness.host();
    const request = HttpServerRequest.fromWeb(
      new Request('http://localhost/api/browser/tabs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [INTERNAL_TOKEN_HEADER]: 'test-token' },
        body: JSON.stringify({ owner: { kind: 'conversation', name: '@env-1/abc' } }),
      }),
    );
    const response = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(HttpRouter.toHttpEffect(browserRouteLayer), (app) =>
          app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.provideService(ServerBrowser, service)),
        ),
      ).pipe(Effect.provideService(ServerBrowser, service)),
    );
    expect(response.status).toBe(201);
    const body = JSON.parse(new TextDecoder().decode((response.body as { body: Uint8Array }).body)) as Record<string, unknown>;
    expect(body.owner).toEqual({ kind: 'conversation', name: '@env-1/abc' });
  });
});
