import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserCookieImportRunStatus } from '@overdeck/contracts';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { BrowserCookieImport, BrowserCookieImportError } from '../../../../lib/browser/cookie-import/service.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { browserCookieImportRouteLayer } from '../browser-cookie-import.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

// PAN-6045 WI-16: the cookie-import routes over a fake service (§5.12).

const AUTHED = { [INTERNAL_TOKEN_HEADER]: 'test-token' };
let home: string;
const originalHome = process.env.OVERDECK_HOME;

const running: BrowserCookieImportRunStatus = {
  checkId: 'c-1',
  state: 'running',
  total: 2,
  written: 0,
  currentDomain: null,
  result: null,
  failure: null,
};

const fail = (reason: string, detail: string) => Effect.fail(new BrowserCookieImportError({ reason, title: null, detail }));

const fakeService = (overrides: Partial<BrowserCookieImport['Service']> = {}) =>
  BrowserCookieImport.of({
    listSources: Effect.succeed({
      machine: 'testhost',
      platform: 'linux',
      sources: [],
      policy: { allowed: true, message: null, organization: null, supportUrl: null },
      lastImport: null,
      importedProfileIds: [],
    }),
    check: () =>
      Effect.succeed({
        checkId: 'c-1',
        sourceLabel: 'Chrome · Default',
        sourceName: 'Chrome',
        total: 2,
        importable: 2,
        skippedGoogle: 0,
        skippedInvalid: 0,
        domains: ['example.com'],
        moreDomains: 0,
      }),
    run: () => Effect.succeed(running),
    status: (checkId) =>
      checkId === 'c-1' ? Effect.succeed(running) : fail('checkExpired', 'This import was prepared more than 10 minutes ago. Start it again.'),
    openFullDiskAccessSettings: Effect.void,
    ...overrides,
  });

async function callRoute(service: BrowserCookieImport['Service'], method: string, path: string, body?: unknown) {
  const init: RequestInit = { method, headers: { 'Content-Type': 'application/json', ...AUTHED } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(browserCookieImportRouteLayer), (app) =>
        app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.provideService(BrowserCookieImport, service)),
      ),
    ).pipe(Effect.provideService(BrowserCookieImport, service)),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body && responseBody.body.length > 0 ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6045-cookie-routes-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
});

afterEach(() => {
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

describe('cookie-import routes (PAN-6045)', () => {
  it('lists sources', async () => {
    expect(await callRoute(fakeService(), 'GET', '/api/browser/cookie-import/sources')).toMatchObject({
      status: 200,
      body: { machine: 'testhost', sources: [] },
    });
  });

  it('answers a failed check with 409 and the approved copy', async () => {
    const service = fakeService({
      check: () =>
        Effect.fail(
          new BrowserCookieImportError({
            reason: 'browserRunning',
            title: 'Close Chrome to import its cookies',
            detail: 'Chrome locks its cookie file while it runs. Quit Chrome, then check again; you can reopen it when the import is done.',
          }),
        ),
    });
    expect(await callRoute(service, 'POST', '/api/browser/cookie-import/check', { kind: 'browser', sourceId: 'chrome', profileDirectory: 'Default' })).toEqual({
      status: 409,
      body: {
        error: 'cookie_import_failed',
        reason: 'browserRunning',
        title: 'Close Chrome to import its cookies',
        message: 'Chrome locks its cookie file while it runs. Quit Chrome, then check again; you can reopen it when the import is done.',
      },
    });
  });

  it('refuses a body that is not a check input', async () => {
    expect(await callRoute(fakeService(), 'POST', '/api/browser/cookie-import/check', { kind: 'url' })).toMatchObject({
      status: 400,
      body: { error: 'bad_request' },
    });
  });

  it('answers 403 cookie_import_disabled when the policy refuses', async () => {
    const service = fakeService({ check: () => fail('policyDenied', 'Acme IT turned off cookie import on this machine.') });
    expect(await callRoute(service, 'POST', '/api/browser/cookie-import/check', { kind: 'file', fileName: 'c.json', text: '[]' })).toEqual({
      status: 403,
      body: { error: 'cookie_import_disabled', reason: 'policyDenied', message: 'Acme IT turned off cookie import on this machine.' },
    });
  });

  it('starts a run with 202 and answers 404 check_not_found for an unknown status', async () => {
    expect(
      await callRoute(fakeService(), 'POST', '/api/browser/cookie-import/c-1/run', { target: { kind: 'existing', profileId: 'default' } }),
    ).toEqual({ status: 202, body: running });
    expect(await callRoute(fakeService(), 'POST', '/api/browser/cookie-import/c-1/run', { target: { kind: 'other' } })).toMatchObject({ status: 400 });
    expect(await callRoute(fakeService(), 'GET', '/api/browser/cookie-import/nope')).toMatchObject({
      status: 404,
      body: { error: 'check_not_found', reason: 'checkExpired' },
    });
    expect(await callRoute(fakeService(), 'GET', '/api/browser/cookie-import/c-1')).toEqual({ status: 200, body: running });
  });

  it('answers 204 when it opens the Full Disk Access settings', async () => {
    expect(await callRoute(fakeService(), 'POST', '/api/browser/cookie-import/open-full-disk-access')).toEqual({ status: 204, body: {} });
  });

  it('requires the admin scope for every cookie-import route', () => {
    for (const [method, path] of [
      ['GET', '/api/browser/cookie-import/sources'],
      ['POST', '/api/browser/cookie-import/check'],
      ['POST', '/api/browser/cookie-import/open-full-disk-access'],
      ['POST', '/api/browser/cookie-import/c-1/run'],
      ['GET', '/api/browser/cookie-import/c-1'],
    ] as const) {
      expect(requiredScopeFor(method, path), `${method} ${path}`).toBe('admin');
    }
  });
});
