import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ChromiumPasswordImportError } from '../../../../lib/browser/passwords/chromium-import.js';
import { createOsSeal } from '../../../../lib/browser/passwords/os-seal.js';
import { createReauth } from '../../../../lib/browser/passwords/reauth.js';
import {
  BrowserPasswords,
  make,
  type BrowserPasswordImportReaders,
} from '../../../../lib/browser/passwords/service.js';
import { createPasswordVaults } from '../../../../lib/browser/passwords/vaults.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { browserPasswordImportRouteLayer } from '../browser-password-import.js';
import {
  DASHBOARD_CSRF_HEADER,
  DASHBOARD_SESSION_COOKIE,
  _resetDashboardSessionTokenForTests,
} from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

// PAN-6046 (PRD WI-15): the import routes over the real service with injected browser readers.

const SESSION = ['session', 'fixture'].join('-');
const CSRF = ['csrf', 'fixture'].join('-');
const ROOT = { cookie: `${DASHBOARD_SESSION_COOKIE}=${SESSION}`, [DASHBOARD_CSRF_HEADER]: CSRF };
const INTERNAL = { [INTERNAL_TOKEN_HEADER]: 'test-token' };
const pw = (n: number) => ['csv', 'pw', String(n)].join('-');

let home: string;
let service: BrowserPasswords['Service'];
let readers: BrowserPasswordImportReaders;
const originalHome = process.env.OVERDECK_HOME;

async function callRoute(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const init: RequestInit = { method, headers: { 'Content-Type': 'application/json', ...headers } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(browserPasswordImportRouteLayer), (app) =>
        app.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
          Effect.provideService(BrowserPasswords, service),
        ),
      ),
    ).pipe(Effect.provideService(BrowserPasswords, service)),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body && responseBody.body.length > 0 ? new TextDecoder().decode(responseBody.body) : '';
  return { status: response.status, text, body: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6046-import-routes-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  process.env.OVERDECK_DASHBOARD_SESSION_TOKEN = SESSION;
  process.env.OVERDECK_DASHBOARD_CSRF_TOKEN = CSRF;
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  readers = {
    listSources: async () => [
      { sourceId: 'chrome', name: 'Google Chrome', profiles: [{ directory: 'Default', name: 'Person 1' }] },
    ],
    readBrowser: async () => ({
      rows: [{ origin: 'https://a.test/login', username: 'ada', password: pw(1) }],
      undecryptable: 2,
    }),
  };
  const seal = createOsSeal({
    platform: 'linux',
    passwordsDir: home,
    homeTag: 't',
    machine: 'box-7',
    keyProvider: () => Buffer.alloc(32, 4),
  });
  service = make({
    vaults: createPasswordVaults({ passwordsDir: join(home, 'passwords'), seal, machine: 'box-7' }),
    reauth: createReauth({
      platform: 'linux',
      username: () => 'ada',
      exists: async () => false,
      run: async () => ({ code: 7, stdout: '' }),
      now: Date.now,
    }),
    platform: 'linux',
    machine: 'box-7',
    profileExists: async () => true,
    importReaders: { listSources: () => readers.listSources(), readBrowser: (input) => readers.readBrowser(input) },
  });
});

afterEach(() => {
  for (const key of ['OVERDECK_INTERNAL_TOKEN', 'OVERDECK_DASHBOARD_SESSION_TOKEN', 'OVERDECK_DASHBOARD_CSRF_TOKEN'])
    delete process.env[key];
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

describe('saved-password import routes (PAN-6046)', () => {
  it('answers 403 person_only to the internal token on all three routes', async () => {
    expect(await callRoute('GET', '/api/browser/passwords/import/sources', INTERNAL)).toMatchObject({
      status: 403,
      body: { error: 'person_only' },
    });
    expect(
      await callRoute('POST', '/api/browser/passwords/default/import/browser', INTERNAL, {
        sourceId: 'chrome',
        profileDirectory: 'Default',
      }),
    ).toMatchObject({ status: 403, body: { error: 'person_only' } });
    expect(
      await callRoute('POST', '/api/browser/passwords/default/import/csv', INTERNAL, {
        fileName: 'a.csv',
        text: 'url',
      }),
    ).toMatchObject({
      status: 403,
      body: { error: 'person_only' },
    });
  });

  it('lists sources with the machine name', async () => {
    expect(await callRoute('GET', '/api/browser/passwords/import/sources', ROOT)).toMatchObject({
      status: 200,
      body: { machine: 'box-7', sources: [{ sourceId: 'chrome', name: 'Google Chrome' }] },
    });
  });

  it('imports a two-row Chrome CSV', async () => {
    const text = `name,url,username,password,note\nA,https://a.test/,ada,${pw(1)},\nB,https://b.test/,bob,${pw(2)},\n`;
    const result = await callRoute('POST', '/api/browser/passwords/default/import/csv', ROOT, {
      fileName: 'chrome.csv',
      text,
    });
    expect(result).toMatchObject({
      status: 200,
      body: { ok: true, summary: { imported: 2, duplicates: 0, conflicts: 0, invalid: 0, undecryptable: 0 } },
    });
    expect(result.text).not.toContain(pw(1));
  });

  it('answers the CSV error codes', async () => {
    expect(
      await callRoute('POST', '/api/browser/passwords/default/import/csv', ROOT, {
        fileName: 'a.csv',
        text: 'title,notes\nA,B\n',
      }),
    ).toMatchObject({
      status: 400,
      body: { error: 'missing_columns' },
    });
    expect(
      await callRoute('POST', '/api/browser/passwords/default/import/csv', ROOT, {
        fileName: 'a.csv',
        text: 'x'.repeat(1024 * 1024 + 1),
      }),
    ).toMatchObject({ status: 400, body: { error: 'too_large' } });
  });

  it('imports from a browser and adds the undecryptable count', async () => {
    expect(
      await callRoute('POST', '/api/browser/passwords/default/import/browser', ROOT, {
        sourceId: 'chrome',
        profileDirectory: 'Default',
      }),
    ).toMatchObject({ status: 200, body: { ok: true, summary: { imported: 1, undecryptable: 2 } } });
  });

  it('answers 409 import_failed with browserRunning and its copy when the copy is busy', async () => {
    readers = {
      ...readers,
      readBrowser: () => Promise.reject(new ChromiumPasswordImportError({ reason: 'browserRunning' })),
    };
    expect(
      await callRoute('POST', '/api/browser/passwords/default/import/browser', ROOT, {
        sourceId: 'chrome',
        profileDirectory: 'Default',
      }),
    ).toEqual(
      expect.objectContaining({
        status: 409,
        body: { error: 'import_failed', reason: 'browserRunning', message: 'Close Google Chrome and try again.' },
      }),
    );
  });

  it('has admin route-scope rows', () => {
    expect(requiredScopeFor('GET', '/api/browser/passwords/import/sources')).toBe('admin');
    expect(requiredScopeFor('POST', '/api/browser/passwords/default/import/browser')).toBe('admin');
    expect(requiredScopeFor('POST', '/api/browser/passwords/default/import/csv')).toBe('admin');
  });
});
