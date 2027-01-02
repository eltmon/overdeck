/**
 * PAN-6051 WI-1 (D-1): a paired phone reaches the browser viewer routes by
 * credential kind and an explicit route list; connectors, machine links and
 * agent tokens that hold `operate` stay refused. Real records, real gates.
 * PAN-8567 WI-1: the same for the model lists and the hand-off.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  _resetAccessTokensForTests,
  _settleAccessTokenWritesForTests,
  createAccessToken,
  MACHINE_TOKEN_SCOPES,
  PHONE_TOKEN_SCOPES,
} from '../../../lib/access-tokens.js';
import { hostHarness, stopServerBrowser } from '../../../lib/browser/__tests__/browser-host-fakes.js';
import { ServerBrowser } from '../../../lib/browser/server-browser.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { invalidateRemoteAccessConfig } from '../../../lib/remote-access/config.js';
import type { ChannelMarker } from '../channel-peer.js';
import { isBrowserViewerCredential, PHONE_MODEL_ROUTES, phoneMayUseBrowserRoute } from '../phone-browser-access.js';
import { remoteGateRejection } from '../remote-request-gate.js';
import { isPhoneBrowserRoute, PHONE_BROWSER_ROUTES, requiredScopeFor } from '../route-scopes.js';
import { browserRouteLayer } from '../routes/browser.js';
import {
  _resetDashboardSessionTokenForTests,
  rejectUnauthorizedDashboardRequest,
  rejectUnsafeDashboardMutationRequest,
} from '../routes/dashboard-auth.js';
import { authorizeBrowserViewerUpgrade } from '../ws-auth.js';

const PHONE_KEY = 'a1'.repeat(32);
const CONNECTOR_KEY = 'b2'.repeat(32);
const MACHINE_KEY = 'c3'.repeat(32);
const CLIENT_ID = '11111111-1111-4111-8111-111111111111';
const link = (key: string): ChannelMarker => ({ mode: 'link', remoteKeyHex: key, pairingId: null });
const originalHome = process.env.OVERDECK_HOME;

/** Every HTTP row of the D-1 table, with concrete paths. */
const PHONE_ROWS: ReadonlyArray<readonly [string, string]> = [
  ['GET', '/api/browser/tabs'],
  ['POST', '/api/browser/tabs'],
  ['GET', '/api/browser/tabs/t1'],
  ['DELETE', '/api/browser/tabs/t1'],
  ['POST', '/api/browser/tabs/t1/permission'],
  ['POST', '/api/browser/tabs/t1/file-chooser/c1'],
  ['GET', '/api/browser/tabs/t1/downloads/d1'],
  ['GET', '/api/browser/profiles'],
  ['GET', '/api/browser/settings'],
  // PAN-7797: Done and Decline on the sign-in screen.
  ['POST', '/api/agent-requests/r1/sign-in'],
  ['POST', '/api/agent-requests/r1/sign-in/open'],
];

/** Admin browser routes outside the list: a phone stays refused there. */
const OUTSIDE_ROWS: ReadonlyArray<readonly [string, string]> = [
  ['GET', '/api/browser/history'],
  ['POST', '/api/browser/tabs/t1/screenshot'],
  ['POST', '/api/browser/tabs/t1/navigate'],
  ['GET', '/api/browser/captures'],
  ['POST', '/api/browser/profiles'],
  ['PUT', '/api/browser/settings'],
  ['GET', '/api/browser/open-tabs'],
  ['POST', '/api/browser/open-tabs/close-finished'],
  ['GET', '/api/browser/closed-tabs'],
  ['DELETE', '/api/browser/closed-tabs/closed-1'],
  ['POST', '/api/agent-requests/r1/secret'],
  ['POST', '/api/agent-requests/r1/decline'],
];

/** PAN-8567 D-1: every row of `PHONE_MODEL_ROUTES`, with concrete paths. */
const MODEL_ROWS: ReadonlyArray<readonly [string, string]> = [
  ['GET', '/api/settings/available-models'],
  ['GET', '/api/settings/harness-policy?models=claude-opus-5-6'],
  ['GET', '/api/settings/model-access'],
  ['GET', '/api/settings/openrouter/models'],
  ['POST', '/api/conversations/c1/summary-fork'],
];

/** Neighbours of the model routes: a phone stays refused there. */
const OUTSIDE_MODEL_ROWS: ReadonlyArray<readonly [string, string]> = [
  ['GET', '/api/settings'],
  ['GET', '/api/settings/handoff-authors'],
  ['POST', '/api/conversations/c1/retitle'],
  ['POST', '/api/conversations/@desk/c1/summary-fork'],
  ['POST', '/api/conversations/%40desk%2Fc1/summary-fork'],
  ['POST', '/api/conversations/@desk/summary-fork'],
];

/** A `ChannelSocket` stand-in: just the symbol `isChannelSocket` checks for, and the marker. */
function channelSocket(marker: ChannelMarker) {
  return { [Symbol.for('overdeck.anywhere.channelSocket')]: true, channel: marker };
}

/** A request on a channel socket, or on a plain socket when `marker` is null. */
function gateRequest(method: string, path: string, headers: Record<string, string>, marker: ChannelMarker | null) {
  return {
    method,
    url: path,
    headers: { 'content-type': 'application/json', ...headers },
    remoteAddress: Option.none(),
    ...(marker === null ? {} : { source: { socket: channelSocket(marker) } }),
  } as unknown as HttpServerRequest.HttpServerRequest;
}

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

let home: string;
let phoneToken: string;
let phoneNoOperateToken: string;
let connectorToken: string;
let machineToken: string;
let agentToken: string;
let plainToken: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-6051-phone-browser-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'phone-browser-internal-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
  invalidateRemoteAccessConfig();
  phoneToken = (await createAccessToken({
    name: 'phone:iris', kind: 'phone', scopes: [...PHONE_TOKEN_SCOPES], phoneKey: PHONE_KEY, clientId: CLIENT_ID,
  })).token;
  connectorToken = (await createAccessToken({
    name: 'bot:desk', kind: 'connector', scopes: ['read:state', 'tell', 'operate', 'approve'], connectorKey: CONNECTOR_KEY, clientId: CLIENT_ID,
  })).token;
  machineToken = (await createAccessToken({
    name: 'machine:peer', kind: 'machine', scopes: MACHINE_TOKEN_SCOPES('operator'), machineKey: MACHINE_KEY, environmentId: 'env-peer', access: 'operator',
  })).token;
  agentToken = (await createAccessToken({
    name: 'agent:work:agent-pan-1', kind: 'token', scopes: ['read:state', 'operate'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'work',
  })).token;
  plainToken = (await createAccessToken({ name: 'script', kind: 'token', scopes: ['read:state', 'operate'] })).token;
});

afterEach(async () => {
  await stopServerBrowser();
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('the phone browser route list (D-1)', () => {
  it('lists the nine HTTP rows of the D-1 table and the two of the sign-in screen (PAN-7797), and keeps each at admin in the scope table', () => {
    expect(PHONE_BROWSER_ROUTES).toHaveLength(11);
    for (const [method, path] of PHONE_ROWS) {
      expect(isPhoneBrowserRoute(method, path), `${method} ${path}`).toBe(true);
      expect(requiredScopeFor(method, path), `${method} ${path}`).toBe('admin');
    }
    for (const [method, path] of OUTSIDE_ROWS) expect(isPhoneBrowserRoute(method, path), `${method} ${path}`).toBe(false);
  });

  it('admits only a phone with operate', () => {
    const phone = { kind: 'phone', scopes: [...PHONE_TOKEN_SCOPES] };
    expect(phoneMayUseBrowserRoute(phone, 'GET', '/api/browser/tabs')).toBe(true);
    expect(phoneMayUseBrowserRoute({ kind: 'phone', scopes: ['read:state', 'tell'] }, 'GET', '/api/browser/tabs')).toBe(false);
    expect(phoneMayUseBrowserRoute({ kind: 'connector', scopes: ['operate'] }, 'GET', '/api/browser/tabs')).toBe(false);
    expect(isBrowserViewerCredential(phone)).toBe(true);
    expect(isBrowserViewerCredential({ kind: 'root-session' })).toBe(true);
    expect(isBrowserViewerCredential({ kind: 'device', scopes: ['admin'] })).toBe(true);
    expect(isBrowserViewerCredential({ kind: 'machine', scopes: MACHINE_TOKEN_SCOPES('operator') })).toBe(false);
  });
});

describe('a phone credential at both gates (ac1, ac3)', () => {
  it('ac1: passes the remote request gate and the dashboard gate on every D-1 HTTP row', () => {
    for (const [method, path] of PHONE_ROWS) {
      const request = gateRequest(method, path, bearer(phoneToken), link(PHONE_KEY));
      expect(remoteGateRejection(request, link(PHONE_KEY)), `${method} ${path}`).toBeNull();
      expect(rejectUnauthorizedDashboardRequest(request, link(PHONE_KEY)), `${method} ${path}`).toBeNull();
      if (method !== 'GET') expect(rejectUnsafeDashboardMutationRequest(request), `${method} ${path}`).toBeNull();
    }
  });

  it('ac3: gets 403 on admin browser routes outside the list', () => {
    for (const [method, path] of OUTSIDE_ROWS) {
      const request = gateRequest(method, path, bearer(phoneToken), link(PHONE_KEY));
      expect(remoteGateRejection(request, link(PHONE_KEY)), `${method} ${path}`).toEqual({ status: 403, missingScope: 'admin' });
      expect(rejectUnauthorizedDashboardRequest(request, link(PHONE_KEY))?.status, `${method} ${path}`).toBe(403);
    }
  });

  it('opens the /ws/browser upgrade', () => {
    expect(authorizeBrowserViewerUpgrade(bearer(phoneToken), 'GET', link(PHONE_KEY))).toMatchObject({ ok: true, credential: { kind: 'phone' } });
  });

  it('refuses a phone record without operate on every row and the upgrade', async () => {
    phoneNoOperateToken = (await createAccessToken({
      name: 'phone:old', kind: 'phone', scopes: ['read:state', 'tell'], phoneKey: PHONE_KEY, clientId: CLIENT_ID,
    })).token;
    for (const [method, path] of PHONE_ROWS) {
      const request = gateRequest(method, path, bearer(phoneNoOperateToken), link(PHONE_KEY));
      expect(remoteGateRejection(request, link(PHONE_KEY))?.status, `${method} ${path}`).toBe(403);
      expect(rejectUnauthorizedDashboardRequest(request, link(PHONE_KEY))?.status, `${method} ${path}`).toBe(403);
    }
    expect(authorizeBrowserViewerUpgrade(bearer(phoneNoOperateToken), 'GET', link(PHONE_KEY))).toMatchObject({ ok: false, status: 403 });
  });
});

describe('other credentials holding operate stay refused (ac2)', () => {
  const others = (): Array<{ name: string; headers: Record<string, string>; marker: ChannelMarker | null }> => [
    { name: 'connector', headers: bearer(connectorToken), marker: link(CONNECTOR_KEY) },
    { name: 'machine (operator access)', headers: { ...bearer(machineToken), 'x-overdeck-link-actor': 'operator' }, marker: link(MACHINE_KEY) },
    { name: 'agent token', headers: bearer(agentToken), marker: null },
    { name: 'plain token', headers: bearer(plainToken), marker: null },
  ];

  it('ac2: answers 403 on every D-1 row at both gates', () => {
    for (const other of others()) {
      for (const [method, path] of PHONE_ROWS) {
        const request = gateRequest(method, path, other.headers, other.marker);
        const label = `${other.name}: ${method} ${path}`;
        expect(remoteGateRejection(request, other.marker)?.status, label).toBe(403);
        expect(rejectUnauthorizedDashboardRequest(request, other.marker)?.status, label).toBe(403);
      }
    }
  });

  it('ac2: answers 403 on the /ws/browser upgrade though each holds operate', () => {
    for (const other of others()) {
      expect(authorizeBrowserViewerUpgrade(other.headers, 'GET', other.marker), other.name).toEqual({
        ok: false, status: 403, message: 'Forbidden: missing scope admin',
      });
    }
  });
});

describe('the model lists and the hand-off (PAN-8567 D-1)', () => {
  const gates = (method: string, path: string, headers: Record<string, string>, marker: ChannelMarker | null) => {
    const request = gateRequest(method, path, headers, marker);
    return [remoteGateRejection(request, marker)?.status ?? null, rejectUnauthorizedDashboardRequest(request, marker)?.status ?? null];
  };

  it('keeps the four rows at admin in the scope table', () => {
    expect(PHONE_MODEL_ROUTES).toHaveLength(MODEL_ROWS.length);
    for (const [method, path] of MODEL_ROWS) expect(requiredScopeFor(method, path.split('?')[0]!), `${method} ${path}`).toBe('admin');
  });

  it('opens the five rows to a phone with operate, and none of their neighbours', () => {
    for (const [method, path] of MODEL_ROWS) expect(gates(method, path, bearer(phoneToken), link(PHONE_KEY)), `${method} ${path}`).toEqual([null, null]);
    for (const [method, path] of OUTSIDE_MODEL_ROWS) expect(gates(method, path, bearer(phoneToken), link(PHONE_KEY)), `${method} ${path}`).toEqual([403, 403]);
  });

  it('refuses a phone without operate and every other credential that holds operate', async () => {
    phoneNoOperateToken = (await createAccessToken({
      name: 'phone:old', kind: 'phone', scopes: ['read:state', 'tell'], phoneKey: PHONE_KEY, clientId: CLIENT_ID,
    })).token;
    const refused: ReadonlyArray<readonly [string, Record<string, string>, ChannelMarker | null]> = [
      ['phone without operate', bearer(phoneNoOperateToken), link(PHONE_KEY)],
      ['connector', bearer(connectorToken), link(CONNECTOR_KEY)],
      ['machine', { ...bearer(machineToken), 'x-overdeck-link-actor': 'operator' }, link(MACHINE_KEY)],
      ['agent token', bearer(agentToken), null],
      ['plain token', bearer(plainToken), null],
    ];
    for (const [name, headers, marker] of refused) {
      for (const [method, path] of MODEL_ROWS) expect(gates(method, path, headers, marker), `${name}: ${method} ${path}`).toEqual([403, 403]);
    }
  });
});

describe('a phone choosing a tab execution host (ac4)', () => {
  it('ac4: refuses POST /api/browser/tabs with an executionHost from a phone with 403 phone_execution_host', async () => {
    const harness = hostHarness();
    const marker = link(PHONE_KEY);
    const web = HttpServerRequest.fromWeb(new Request('http://localhost/api/browser/tabs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(phoneToken) },
      body: JSON.stringify({ owner: { kind: 'floating' }, executionHost: { kind: 'local' } }),
    }));
    // The route reads the channel from the request's socket.
    const request = new Proxy(web, {
      get: (target, property) => (property === 'source' ? { socket: channelSocket(marker) } : Reflect.get(target, property, target)),
    });
    const service = await harness.host();
    const response = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(HttpRouter.toHttpEffect(browserRouteLayer), (app) =>
          app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.provideService(ServerBrowser, service)),
        ),
      ).pipe(Effect.provideService(ServerBrowser, service)),
    );
    const body = response.body as { body?: Uint8Array } | null;
    expect(response.status).toBe(403);
    expect(JSON.parse(new TextDecoder().decode(body?.body))).toEqual({
      error: 'phone_execution_host', message: 'Choose the machine a tab browses through from the desktop.',
    });
    expect(harness.createContexts).not.toHaveBeenCalled();
  });
});
