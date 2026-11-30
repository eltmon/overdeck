/**
 * PAN-5717: the destructive dashboard routes check the caller themselves, behind
 * the remote request gate. Each needs a credential and `Content-Type:
 * application/json`; a browser session also needs a trusted Origin and the CSRF
 * token. The work each route does is stubbed, so nothing is destroyed.
 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer, Stream } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stubs = vi.hoisted(() => ({
  deepWipeIssue: vi.fn(),
  cleanupWorkspaceForIssue: vi.fn(),
  abortIssueTransition: vi.fn(),
  resetIssueTransition: vi.fn(),
  install: vi.fn(),
}));

vi.mock('../../../../lib/overdeck/workspace-hygiene.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/workspace-hygiene.js')>()),
  deepWipeIssue: stubs.deepWipeIssue,
  cleanupWorkspaceForIssue: stubs.cleanupWorkspaceForIssue,
}));
vi.mock('../../../../lib/overdeck/issue-transitions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/issue-transitions.js')>()),
  abortIssueTransition: stubs.abortIssueTransition,
  resetIssueTransition: stubs.resetIssueTransition,
}));
vi.mock('../../../../lib/update-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/update-manager.js')>();
  class UpdateManager {
    install() { return stubs.install(); }
    getSnapshot() { return {}; }
  }
  return { ...actual, UpdateManager };
});

import { issuesRouteLayer } from '../issues.js';
import { mergeOpsRouteLayer } from '../workspaces/merge-ops.js';
import { updatesRouteLayer } from '../misc/updates.js';
import { jsonResponse } from '../../http-helpers.js';
import { EventStoreService } from '../../services/domain-services.js';
import { IssueLifecycle } from '../../services/issue-lifecycle.js';
import { LinearClient } from '../../services/linear-client.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { _resetDashboardSessionTokenForTests, dashboardCsrfToken } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';
import { getOverdeckHome } from '../../../../lib/paths.js';

const INTERNAL = 'destructive-guard-internal-token';
const SESSION = 'destructive-guard-session-token';
const ORIGIN = 'http://localhost:3011';

const servicesLayer = Layer.mergeAll(
  Layer.succeed(EventStoreService, {
    append: () => Effect.succeed(1),
    appendAsync: () => Effect.succeed(1),
    readFrom: () => Effect.succeed([]),
    queryByType: () => Effect.succeed([]),
    getLatestSequence: Effect.succeed(0),
    streamEvents: Stream.empty,
  }),
  Layer.succeed(IssueLifecycle, { transitionTo: vi.fn(), addLabel: vi.fn(), removeLabel: vi.fn(), close: vi.fn() }),
  Layer.succeed(LinearClient, {
    getIssue: vi.fn(), getTeamStates: vi.fn(), updateState: vi.fn(), addComment: vi.fn(),
    findOrCreateLabel: vi.fn(), addLabel: vi.fn(), removeLabel: vi.fn(),
  }),
);
const routes = Layer.mergeAll(issuesRouteLayer, mergeOpsRouteLayer, updatesRouteLayer);

async function post(path: string, headers: Record<string, string>, body = '{"deleteWorkspace":true}') {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost:3011${path}`, { method: 'POST', headers, body }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(routes), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))
      .pipe(Effect.provide(servicesLayer)),
  ) as Effect.Effect<{ status: number; body: unknown }, never, never>);
  const raw = (response.body as { body?: Uint8Array } | null)?.body;
  const text = raw ? new TextDecoder().decode(raw) : '';
  return { status: response.status, json: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
}

const browser = (extra: Record<string, string> = {}) => ({
  'content-type': 'application/json',
  cookie: `overdeck_session=${SESSION}`,
  origin: ORIGIN,
  'x-overdeck-csrf-token': dashboardCsrfToken(),
  ...extra,
});

/** Each destructive route, and the stub its handler would reach. */
const ROUTES = [
  { path: '/api/issues/PAN-5717/deep-wipe', reached: () => stubs.deepWipeIssue },
  { path: '/api/issues/PAN-5717/cleanup-workspace', reached: () => stubs.cleanupWorkspaceForIssue },
  { path: '/api/issues/PAN-5717/reset', reached: () => stubs.resetIssueTransition },
  { path: '/api/issues/PAN-5717/abort', reached: () => stubs.abortIssueTransition },
  { path: '/api/update/install', reached: () => stubs.install },
];

beforeEach(() => {
  vi.clearAllMocks();
  process.env.OVERDECK_INTERNAL_TOKEN = INTERNAL;
  process.env.OVERDECK_DASHBOARD_SESSION_TOKEN = SESSION;
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  // The token file wins over env (PAN-4628); remove one a sibling test left.
  rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  const ok = jsonResponse({ ok: true });
  stubs.deepWipeIssue.mockResolvedValue(ok);
  stubs.cleanupWorkspaceForIssue.mockResolvedValue(ok);
  stubs.abortIssueTransition.mockReturnValue(Effect.succeed(ok));
  stubs.resetIssueTransition.mockReturnValue(Effect.succeed(ok));
  stubs.install.mockReturnValue({ phase: 'downloading' });
});

afterEach(() => {
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  delete process.env.OVERDECK_DASHBOARD_SESSION_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
});

describe('destructive routes check the caller (PAN-5717)', () => {
  describe.each(ROUTES)('POST $path', ({ path, reached }) => {
    it('answers 401 to a request with no credential', async () => {
      const res = await post(path, { 'content-type': 'application/json', origin: ORIGIN });
      expect(res.status).toBe(401);
      expect(reached()).not.toHaveBeenCalled();
    });

    it('answers 403 to a browser session without the CSRF token', async () => {
      const { 'x-overdeck-csrf-token': _csrf, ...headers } = browser();
      const res = await post(path, headers);
      expect(res.status).toBe(403);
      expect(res.json).toEqual({ error: 'Invalid CSRF token' });
      expect(reached()).not.toHaveBeenCalled();
    });

    it('answers 403 to a browser session from an untrusted Origin', async () => {
      const res = await post(path, browser({ origin: 'https://attacker.example' }));
      expect(res.status).toBe(403);
      expect(reached()).not.toHaveBeenCalled();
    });

    it('answers 400 to a text/plain body, which a cross-site form can send', async () => {
      const res = await post(path, browser({ 'content-type': 'text/plain' }));
      expect(res.status).toBe(400);
      expect(reached()).not.toHaveBeenCalled();
    });

    it('reaches the handler for a browser session with the CSRF token', async () => {
      const res = await post(path, browser());
      expect(res.status).toBeLessThan(300);
      expect(reached()).toHaveBeenCalledTimes(1);
    });

    it('reaches the handler for the internal token', async () => {
      const res = await post(path, { 'content-type': 'application/json', [INTERNAL_TOKEN_HEADER]: INTERNAL });
      expect(res.status).toBeLessThan(300);
      expect(reached()).toHaveBeenCalledTimes(1);
    });
  });

  // The merge and approve work runs in their own module, so these cases stop at
  // the guard, or pass it and stop at the issue-id check (400) before any merge.
  describe.each(['/api/issues/PAN-5717/merge', '/api/issues/PAN-5717/approve'])('POST %s', (path) => {
    const passGuard = path.replace('PAN-5717', 'not-an-issue');

    it('answers 401 to a request with no credential', async () => {
      expect((await post(path, { 'content-type': 'application/json', origin: ORIGIN })).status).toBe(401);
    });

    it('answers 403 to a browser session without the CSRF token', async () => {
      const { 'x-overdeck-csrf-token': _csrf, ...headers } = browser();
      expect((await post(path, headers)).status).toBe(403);
    });

    it('passes a browser session with the CSRF token through to the issue-id check', async () => {
      const res = await post(passGuard, browser());
      expect(res.status).toBe(400);
      expect(res.json.error).toBe('Invalid issue ID');
    });
  });
});
