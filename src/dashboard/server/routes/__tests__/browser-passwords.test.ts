import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createOsSeal } from '../../../../lib/browser/passwords/os-seal.js';
import { createReauth } from '../../../../lib/browser/passwords/reauth.js';
import { BrowserPasswords, make } from '../../../../lib/browser/passwords/service.js';
import { createPasswordVaults } from '../../../../lib/browser/passwords/vaults.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { browserPasswordsRouteLayer } from '../browser-passwords.js';
import {
  DASHBOARD_CSRF_HEADER,
  DASHBOARD_SESSION_COOKIE,
  _resetDashboardSessionTokenForTests,
} from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

// PAN-6046 (PRD WI-12, §5.7, D-8, D-9): the saved-password routes over the real service, a vault in
// a temp directory with an in-memory key, and a re-auth whose verifier is injected (never the real
// unix_chkpwd). Secret-looking values are built at runtime.

const SESSION = ['session', 'fixture'].join('-');
const CSRF = ['csrf', 'fixture'].join('-');
const RIGHT = ['right', 'system', 'pw'].join('-');
const WRONG = ['wrong', 'system', 'pw'].join('-');
const SAVED = ['saved', 'site', 'pw'].join('-');

const ROOT = { cookie: `${DASHBOARD_SESSION_COOKIE}=${SESSION}`, [DASHBOARD_CSRF_HEADER]: CSRF };
const INTERNAL = { [INTERNAL_TOKEN_HEADER]: 'test-token' };

let home: string;
let service: BrowserPasswords['Service'];
const originalHome = process.env.OVERDECK_HOME;

async function callRoute(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const init: RequestInit = { method, headers: { 'Content-Type': 'application/json', ...headers } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(browserPasswordsRouteLayer), (app) =>
        app.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
          Effect.provideService(BrowserPasswords, service),
        ),
      ),
    ).pipe(Effect.provideService(BrowserPasswords, service)),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body && responseBody.body.length > 0 ? new TextDecoder().decode(responseBody.body) : '';
  return {
    status: response.status,
    text,
    body: (text ? JSON.parse(text) : {}) as Record<string, unknown>,
    headers: response.headers,
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6046-password-routes-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  process.env.OVERDECK_DASHBOARD_SESSION_TOKEN = SESSION;
  process.env.OVERDECK_DASHBOARD_CSRF_TOKEN = CSRF;
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  const seal = createOsSeal({
    platform: 'linux',
    passwordsDir: home,
    homeTag: 't',
    machine: 'box-7',
    keyProvider: () => Buffer.alloc(32, 9),
  });
  service = make({
    vaults: createPasswordVaults({ passwordsDir: join(home, 'passwords'), seal, machine: 'box-7' }),
    reauth: createReauth({
      platform: 'linux',
      username: () => 'ada',
      exists: async (path) => path === '/usr/sbin/unix_chkpwd',
      readProcStatus: async () => 'NoNewPrivs:\t0\n',
      run: async (_command, _args, stdin) => ({ code: stdin.toString('utf8') === `${RIGHT}\0` ? 0 : 7, stdout: '' }),
      now: () => Date.now(),
    }),
    platform: 'linux',
    machine: 'box-7',
    profileExists: async (profileId) => profileId === 'default' || profileId === 'work',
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

async function addEntry() {
  const added = await callRoute('POST', '/api/browser/passwords/default/entries', ROOT, {
    site: 'example.com',
    username: 'ada',
    password: SAVED,
    note: 'n',
  });
  expect(added.status).toBe(201);
  return added.body as { id: string };
}

describe('saved-password routes (PAN-6046)', () => {
  it('answers 403 person_only to the internal token and agent credentials', async () => {
    expect(await callRoute('GET', '/api/browser/passwords/status', INTERNAL)).toMatchObject({
      status: 403,
      body: { error: 'person_only' },
    });
    expect(
      await callRoute('POST', '/api/browser/passwords/reauth', INTERNAL, { password: RIGHT, purpose: 'reveal' }),
    ).toMatchObject({
      status: 403,
      body: { error: 'person_only' },
    });
  });

  it('answers the status to a root session', async () => {
    expect(await callRoute('GET', '/api/browser/passwords/status', ROOT)).toEqual(
      expect.objectContaining({
        status: 200,
        body: {
          availability: { available: true },
          reauthMethod: 'system-password',
          platform: 'linux',
          machine: 'box-7',
        },
      }),
    );
  });

  it('adds and lists entries without any password in the list answer', async () => {
    const entry = await addEntry();
    expect(entry).toMatchObject({ origin: 'https://example.com', username: 'ada' });
    const listed = await callRoute('GET', '/api/browser/passwords/default/entries', ROOT);
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({ entries: [{ id: entry.id, origin: 'https://example.com' }], neverOrigins: [] });
    expect(listed.text).not.toContain('"password"');
    expect(listed.text).not.toContain(SAVED);
  });

  it('refuses a duplicate add, an Incognito profile and an unknown entry', async () => {
    await addEntry();
    expect(
      await callRoute('POST', '/api/browser/passwords/default/entries', ROOT, {
        site: 'https://example.com/x',
        username: 'ada',
        password: SAVED,
        note: '',
      }),
    ).toMatchObject({ status: 409, body: { error: 'duplicate' } });
    expect(await callRoute('GET', '/api/browser/passwords/incognito/entries', ROOT)).toMatchObject({
      status: 400,
      body: { error: 'invalid_profile' },
    });
    expect(
      await callRoute('PUT', '/api/browser/passwords/default/entries/missing', ROOT, { username: 'x' }),
    ).toMatchObject({
      status: 404,
      body: { error: 'not_found' },
    });
  });

  it('reveals only within the grace of a successful re-auth, with Cache-Control: no-store', async () => {
    const entry = await addEntry();
    const path = `/api/browser/passwords/default/entries/${entry.id}/reveal`;
    expect(await callRoute('POST', path, ROOT, {})).toMatchObject({
      status: 403,
      body: { error: 'reauth_required', method: 'system-password' },
    });

    expect(
      await callRoute('POST', '/api/browser/passwords/reauth', ROOT, { password: RIGHT, purpose: 'reveal' }),
    ).toMatchObject({
      status: 200,
      body: { ok: true },
    });
    const revealed = await callRoute('POST', path, ROOT, {});
    expect(revealed).toMatchObject({ status: 200, body: { password: SAVED, note: 'n' } });
    expect(revealed.headers['cache-control']).toBe('no-store');
  });

  it('answers a wrong system password with 401 reauth_wrong and never echoes it', async () => {
    const wrong = await callRoute('POST', '/api/browser/passwords/reauth', ROOT, {
      password: WRONG,
      purpose: 'reveal',
    });
    expect(wrong).toMatchObject({ status: 401, body: { error: 'reauth_wrong' } });
    expect(wrong.text).not.toContain(WRONG);
  });

  it('returns a fill ticket for a fill re-auth', async () => {
    const result = await callRoute('POST', '/api/browser/passwords/reauth', ROOT, {
      password: RIGHT,
      purpose: 'fill',
      tabId: 't1',
    });
    expect(result).toMatchObject({ status: 200, body: { ok: true, fillTicket: expect.any(String) } });
  });

  it('edits, deletes one, removes a never-save origin and deletes all', async () => {
    const entry = await addEntry();
    expect(
      await callRoute('PUT', `/api/browser/passwords/default/entries/${entry.id}`, ROOT, { username: 'ada.l' }),
    ).toMatchObject({
      status: 200,
      body: { username: 'ada.l' },
    });
    expect((await callRoute('DELETE', `/api/browser/passwords/default/entries/${entry.id}`, ROOT)).status).toBe(204);
    await addEntry();
    expect(
      (await callRoute('DELETE', '/api/browser/passwords/default/never?origin=https%3A%2F%2Fa.test', ROOT)).status,
    ).toBe(204);
    expect(await callRoute('DELETE', '/api/browser/passwords/default/entries', ROOT)).toMatchObject({
      status: 200,
      body: { deleted: 1 },
    });
  });

  it('has an admin route-scope row for every route', () => {
    for (const [method, path] of [
      ['GET', '/api/browser/passwords/status'],
      ['GET', '/api/browser/passwords/default/entries'],
      ['POST', '/api/browser/passwords/default/entries'],
      ['PUT', '/api/browser/passwords/default/entries/e1'],
      ['DELETE', '/api/browser/passwords/default/entries/e1'],
      ['DELETE', '/api/browser/passwords/default/entries'],
      ['DELETE', '/api/browser/passwords/default/never'],
      ['POST', '/api/browser/passwords/reauth'],
      ['POST', '/api/browser/passwords/default/entries/e1/reveal'],
    ] as const) {
      expect(requiredScopeFor(method, path), `${method} ${path}`).toBe('admin');
    }
  });
});
