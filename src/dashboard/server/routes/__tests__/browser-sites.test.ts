import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER } from '../../../../lib/config-yaml/browser.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { createSqliteProfileStore } from '../../../../lib/browser/profile-store.js';
import { BrowserProfiles, make } from '../../../../lib/browser/profiles.js';
import { ServerBrowser } from '../../../../lib/browser/server-browser.js';
import type { BrowserProfileSettings } from '../../../../lib/browser/settings.js';
import { BrowserSettingsValidationError } from '../../../../lib/browser/settings.js';
import { createSqliteSiteStore } from '../../../../lib/browser/site-store.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from '../../../../lib/browser/__tests__/browser-host-fakes.js';
import { PERMISSION_BINDING } from '../../../../lib/browser/permission-shim.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { browserRouteLayer } from '../browser.js';
import { browserSitesRouteLayer } from '../browser-sites.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

// PAN-6044 WI-14: site settings, permission answer and certificate trust/forget routes (§5.13).

const AUTHED = { [INTERNAL_TOKEN_HEADER]: 'test-token' };

let home: string;
const originalHome = process.env.OVERDECK_HOME;
let settings: BrowserProfileSettings;
let harness: HostHarness;
let service: BrowserProfiles['Service'] | null;
let sitesStore: ReturnType<typeof createSqliteSiteStore>;

const profilesService = async () => {
  if (service) return service;
  const host = await harness.host();
  const sites = createSqliteSiteStore();
  sitesStore = sites;
  const profiles = createSqliteProfileStore({ sites });
  const config = () => ({ ...DEFAULT_NORMALIZED_BROWSER, defaultProfile: settings.defaultProfile, profileScope: settings.profileScope, identity: settings.identity });
  let next = 0;
  service = make(host, {
    profiles,
    sites,
    resolution: { profiles, readConfig: config, projectForIssue: async () => null, projectForConversation: async () => null, now: Date.now },
    readConfig: config,
    readSettings: async () => settings,
    saveSettings: async (input) => {
      const body = input as Record<string, unknown>;
      if (body.profileScope !== undefined && !['shared', 'project', 'workspace'].includes(body.profileScope as string)) {
        throw new BrowserSettingsValidationError('profileScope must be one of shared, project, workspace');
      }
      settings = { ...settings, ...(body as Partial<BrowserProfileSettings>) };
      return settings;
    },
    profilesDir: () => '/test/browser/profiles',
    linkedEnvironmentIds: async () => [],
    readdir: async () => [],
    rm: async () => undefined,
    workspaceState: async () => 'present' as const,
    projectState: async () => 'present' as const,
    newProfileId: () => `p-${String(++next).padStart(8, '0')}`,
    now: Date.now,
    warn: () => undefined,
  });
  return service;
};

async function callRoute(method: string, path: string, body?: unknown, headers: Record<string, string> = AUTHED) {
  const init: RequestInit = { method, headers: { 'Content-Type': 'application/json', ...headers } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const host = await harness.host();
  const profiles = await profilesService();
  const layer = path === '/api/browser/tabs' ? browserRouteLayer : browserSitesRouteLayer;
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) =>
        app.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
          Effect.provideService(ServerBrowser, host),
          Effect.provideService(BrowserProfiles, profiles),
        ),
      ),
    ).pipe(Effect.provideService(ServerBrowser, host), Effect.provideService(BrowserProfiles, profiles)),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body && responseBody.body.length > 0 ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6044-site-routes-'));
  process.env.OVERDECK_HOME = home;
  closeOverdeckDatabase();
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  settings = { defaultProfile: 'default', profileScope: 'shared', identity: 'standard' };
  harness = hostHarness({ deps: { profileExists: async (id) => ['default', 'incognito'].includes(id) || id.startsWith('p-') } });
  service = null;
});

afterEach(async () => {
  await stopServerBrowser();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  closeOverdeckDatabase();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

describe('browser site route scopes (PAN-6044)', () => {
  it('needs admin for every site route', () => {
    for (const [method, path] of [
      ['GET', '/api/browser/sites'],
      ['PUT', '/api/browser/sites/permissions'],
      ['PUT', '/api/browser/sites/display'],
      ['DELETE', '/api/browser/sites/certificates/c-1'],
      ['POST', '/api/browser/tabs/t1/permission'],
      ['POST', '/api/browser/tabs/t1/certificate/trust'],
    ] as const) {
      expect(requiredScopeFor(method, path)).toBe('admin');
    }
  });
});

describe('browser site routes (PAN-6044, §5.13)', () => {
  it('writes and deletes a permission decision; ask deletes the row', async () => {
    const allowed = await callRoute('PUT', '/api/browser/sites/permissions', {
      profileId: 'default', origin: 'https://meet.test/room', permission: 'camera', decision: 'allow',
    });
    expect(allowed.status).toBe(200);
    expect(allowed.body.permissions).toEqual([expect.objectContaining({ origin: 'https://meet.test', permission: 'camera', decision: 'allow' })]);

    const asked = await callRoute('PUT', '/api/browser/sites/permissions', {
      profileId: 'default', origin: 'https://meet.test', permission: 'camera', decision: 'ask',
    });
    expect(asked).toMatchObject({ status: 200, body: { permissions: [] } });

    expect(await callRoute('PUT', '/api/browser/sites/permissions', {
      profileId: 'default', origin: 'file:///x', permission: 'camera', decision: 'allow',
    })).toMatchObject({ status: 400, body: { error: 'invalid_site' } });
    expect(await callRoute('PUT', '/api/browser/sites/permissions', {
      profileId: 'default', origin: 'https://a.test', permission: 'midi', decision: 'allow',
    })).toMatchObject({ status: 400 });
    expect(await callRoute('PUT', '/api/browser/sites/permissions', {
      profileId: 'p-gone', origin: 'https://a.test', permission: 'camera', decision: 'allow',
    })).toMatchObject({ status: 404, body: { error: 'profile_not_found' } });
  });

  it('stores display with zoom snapped to a preset and deletes it when both values are null', async () => {
    const stored = await callRoute('PUT', '/api/browser/sites/display', { profileId: 'default', site: 'localhost:6006', zoomPercent: 105 });
    expect(stored.body.display).toEqual([expect.objectContaining({ site: 'localhost:6006', zoomPercent: 110, appearance: null })]);
    const dark = await callRoute('PUT', '/api/browser/sites/display', { profileId: 'default', site: 'localhost:6006', appearance: 'dark' });
    expect(dark.body.display).toEqual([expect.objectContaining({ zoomPercent: 110, appearance: 'dark' })]);
    const reset = await callRoute('PUT', '/api/browser/sites/display', { profileId: 'default', site: 'localhost:6006', zoomPercent: null, appearance: null });
    expect(reset).toMatchObject({ status: 200, body: { display: [] } });
    expect(await callRoute('PUT', '/api/browser/sites/display', { profileId: 'default', site: 'not a site/' })).toMatchObject({ status: 400 });
    expect(await callRoute('PUT', '/api/browser/sites/display', { profileId: 'default', site: 'a.test', appearance: 'blue' })).toMatchObject({ status: 400 });
  });

  it('reads site settings for a profile, default when none is named', async () => {
    await callRoute('PUT', '/api/browser/sites/display', { profileId: 'default', site: 'a.test', appearance: 'light' });
    const read = await callRoute('GET', '/api/browser/sites');
    expect(read).toMatchObject({ status: 200, body: { profileId: 'default', permissions: [], certificates: [] } });
    expect(await callRoute('GET', '/api/browser/sites?profile=p-gone')).toMatchObject({ status: 404 });
  });

  it('forgets a certificate with the number of tabs the partition restart unloaded', async () => {
    await profilesService();
    await callRoute('POST', '/api/browser/tabs', { owner: { kind: 'floating' } });
    await callRoute('POST', '/api/browser/tabs', { owner: { kind: 'floating' } });
    const record = await sitesStore.insertTrust({
      profileId: 'default', origin: 'https://localhost:8443', error: 'ERR_CERT_AUTHORITY_INVALID',
      fingerprint256: 'ab'.repeat(32), spki256: 'A'.repeat(43) + '=', issuer: 'CA', subject: 'localhost', validTo: null,
    });
    expect(await callRoute('DELETE', `/api/browser/sites/certificates/${record.id}`)).toEqual({ status: 200, body: { reloadedTabs: 2 } });
    expect(await callRoute('DELETE', `/api/browser/sites/certificates/${record.id}`)).toMatchObject({ status: 404, body: { error: 'certificate_not_found' } });
  });

  it('answers 409 for an unknown permission request and an untrustable certificate failure', async () => {
    const opened = await callRoute('POST', '/api/browser/tabs', { owner: { kind: 'floating' } });
    const tabId = opened.body.tabId as string;
    expect(await callRoute('POST', `/api/browser/tabs/${tabId}/permission`, { requestId: 'nope', decision: 'allow', remember: true })).toMatchObject({
      status: 409,
      body: { error: 'request_not_pending' },
    });
    const seen = { origin: 'https://localhost:8443', fingerprint256: 'ab'.repeat(32) };
    expect(await callRoute('POST', `/api/browser/tabs/${tabId}/certificate/trust`, seen)).toMatchObject({
      status: 409,
      body: { error: 'certificate_not_trustable' },
    });
    // The request must name the certificate the operator saw.
    expect(await callRoute('POST', `/api/browser/tabs/${tabId}/certificate/trust`, {})).toMatchObject({ status: 400 });
    expect(await callRoute('POST', `/api/browser/tabs/${tabId}/certificate/trust`, { origin: seen.origin, fingerprint256: 'xyz' })).toMatchObject({
      status: 400,
    });
    expect(await callRoute('POST', `/api/browser/tabs/${tabId}/permission`, { requestId: 'x', decision: 'maybe' })).toMatchObject({ status: 400 });
    expect((await callRoute('POST', `/api/browser/tabs/${tabId}/certificate/trust`, undefined, {})).status).toBe(401);
  });

  it('answers a pending permission request', async () => {
    const opened = await callRoute('POST', '/api/browser/tabs', { owner: { kind: 'floating' } });
    const tabId = opened.body.tabId as string;
    const page = harness.context.pagesOpened[0]!;
    page.load('https://meet.test/');
    await settle();
    harness.context.cdps.get(page)!.emit('Runtime.bindingCalled', {
      name: PERMISSION_BINDING,
      payload: JSON.stringify({ id: 'w', permission: 'geolocation' }),
      executionContextId: 3,
    });
    await settle();
    const host = await harness.host();
    const pending = (await Effect.runPromise(host.getTab(tabId))).permissionRequest!;
    const answered = await callRoute('POST', `/api/browser/tabs/${tabId}/permission`, { requestId: pending.requestId, decision: 'block', remember: false });
    expect(answered.status).toBe(200);
    expect(answered.body).not.toHaveProperty('permissionRequest');
  });
});
