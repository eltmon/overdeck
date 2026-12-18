import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockVerifyAccessToken } = vi.hoisted(() => ({ mockVerifyAccessToken: vi.fn() }));
vi.mock('../../../../lib/access-tokens.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../../lib/access-tokens.js')>();
  mockVerifyAccessToken.mockImplementation(original.verifyAccessToken);
  return { ...original, verifyAccessToken: mockVerifyAccessToken };
});

import { DEFAULT_NORMALIZED_BROWSER } from '../../../../lib/config-yaml/browser.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { createSqliteProfileStore } from '../../../../lib/browser/profile-store.js';
import { BrowserProfiles, make } from '../../../../lib/browser/profiles.js';
import { ServerBrowser } from '../../../../lib/browser/server-browser.js';
import {
  readBrowserProfileSettings,
  saveBrowserProfileSettings,
  type BrowserProfileSettings,
} from '../../../../lib/browser/settings.js';
import { DEFAULT_BROWSER_NETWORK } from '../../../../lib/config-yaml/browser-network.js';
import { validateExecutionHost } from '../../../../lib/browser/execution-host.js';
import { AGENT_TOKEN_SCOPES } from '../../../../lib/mcp/agent-token.js';
import { createSqliteSiteStore } from '../../../../lib/browser/site-store.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { hostHarness, stopServerBrowser, type HostHarness } from '../../../../lib/browser/__tests__/browser-host-fakes.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { browserRouteLayer } from '../browser.js';
import { browserProfilesRouteLayer } from '../browser-profiles.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

// PAN-6044 WI-13: profile, binding, settings, clear-cookies and reopen routes (§5.13).

const AUTHED = { [INTERNAL_TOKEN_HEADER]: 'test-token' };

let home: string;
const originalHome = process.env.OVERDECK_HOME;
let settings: BrowserProfileSettings;
let tunnelDecision: { allowed: boolean; locked: boolean; reason: string | null } = { allowed: true, locked: false, reason: null };
let harness: HostHarness;
let service: BrowserProfiles['Service'] | null;

const profilesService = async () => {
  if (service) return service;
  const host = await harness.host();
  const sites = createSqliteSiteStore();
  const profiles = createSqliteProfileStore({ sites });
  const config = () => ({ ...DEFAULT_NORMALIZED_BROWSER, defaultProfile: settings.defaultProfile, profileScope: settings.profileScope, identity: settings.identity });
  let next = 0;
  service = make(host, {
    profiles,
    sites,
    resolution: { profiles, readConfig: config, projectForIssue: async () => null, projectForConversation: async () => null, now: Date.now },
    readConfig: config,
    // PAN-6039: the real settings door on a temp config.yaml, so its validation answers the route.
    readSettings: () => readBrowserProfileSettings({ configPath: join(home, 'config.yaml') }),
    saveSettings: async (input) => {
      settings = await saveBrowserProfileSettings(input, { configPath: join(home, 'config.yaml') });
      return settings;
    },
    profilesDir: () => '/test/browser/profiles',
    extensions: { deleteProfileRows: async () => undefined },
    extensionsDir: () => '/test/browser/extensions',
    // PAN-6050: a fixed tunnel decision keeps the machine's managed policy out of the test.
    previewTunnel: async () => tunnelDecision,
    linkedEnvironmentIds: async () => [],
    readdir: async () => [],
    rm: async () => undefined,
    workspaceState: async () => 'present' as const,
    projectState: async () => 'present' as const,
    newProfileId: () => `p-${String(++next).padStart(8, '0')}`,
    now: Date.now,
    warn: () => undefined,
    forgetPasswordVault: async () => true,
  });
  return service;
};

async function callRoute(method: string, path: string, body?: unknown, headers: Record<string, string> = AUTHED) {
  const init: RequestInit = { method, headers: { 'Content-Type': 'application/json', ...headers } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const host = await harness.host();
  const profiles = await profilesService();
  const layer = path.startsWith('/api/browser/tabs') && !path.endsWith('/reopen') ? browserRouteLayer : browserProfilesRouteLayer;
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
  tunnelDecision = { allowed: true, locked: false, reason: null };
  home = mkdtempSync(join(tmpdir(), 'pan-6044-profile-routes-'));
  process.env.OVERDECK_HOME = home;
  closeOverdeckDatabase();
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  settings = {
    defaultProfile: 'default',
    profileScope: 'shared',
    identity: 'standard',
    searchEngine: 'duckduckgo',
    customSearchUrl: '',
    openLinksIn: 'overdeck',
    homePage: null,
    defaultZoom: 100,
    defaultAppearance: 'system',
    defaultViewport: { _tag: 'Fill' },
    downloadsDir: DEFAULT_NORMALIZED_BROWSER.downloadsDir,
    executable: null,
    keepSessionCookies: true,
    offerToSavePasswords: true,
    passwordFillReauth: false,
    captureRetentionDays: 30,
    recordingFrameRate: 30,
    recordingShowInput: true,
    extensions: true,
    network: DEFAULT_BROWSER_NETWORK,
  };
  harness = hostHarness({
    deps: {
      profileExists: async (id) => ['default', 'incognito'].includes(id) || id.startsWith('p-'),
      // PAN-6047: one operator-access link.
      validateExecutionHost: (host, profileId) =>
        validateExecutionHost(host, profileId, { links: () => [{ environmentId: 'env-fly', label: 'fly-box', access: 'operator', revokedAt: null }] }),
    },
  });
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

describe('browser profile route scopes (PAN-6044)', () => {
  it('needs admin for every profile route', () => {
    for (const [method, path] of [
      ['GET', '/api/browser/profiles'],
      ['POST', '/api/browser/profiles'],
      ['PATCH', '/api/browser/profiles/p-1'],
      ['DELETE', '/api/browser/profiles/p-1'],
      ['POST', '/api/browser/profiles/p-1/clear-cookies'],
      ['PUT', '/api/browser/profile-bindings'],
      ['GET', '/api/browser/settings'],
      ['PUT', '/api/browser/settings'],
      ['POST', '/api/browser/tabs/t1/reopen'],
    ] as const) {
      expect(requiredScopeFor(method, path)).toBe('admin');
    }
  });
});

describe('browser profile routes (PAN-6044, §5.13)', () => {
  beforeEach(() => {
    // Migrate each temporary home before a timed route can write to it.
    getOverdeckDatabase();
  }, 20_000);

  it('lists, creates, renames and deletes profiles', async () => {
    const created = await callRoute('POST', '/api/browser/profiles', { name: 'Work', bindTo: { kind: 'issue', issueId: 'pan-1' } });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ id: 'p-00000001', name: 'Work', kind: 'persistent', bindings: [{ kind: 'issue', issueId: 'PAN-1' }] });

    const listed = await callRoute('GET', '/api/browser/profiles');
    expect(listed.status).toBe(200);
    expect((listed.body.profiles as Array<{ id: string }>).map((profile) => profile.id)).toEqual(['default', 'incognito', 'agents', 'p-00000001']);

    const renamed = await callRoute('PATCH', '/api/browser/profiles/p-00000001', { name: 'Personal' });
    expect(renamed).toMatchObject({ status: 200, body: { name: 'Personal' } });

    const deleted = await callRoute('DELETE', '/api/browser/profiles/p-00000001');
    expect(deleted).toEqual({ status: 200, body: { closedTabs: 0 } });
  });

  it('answers invalid_name, profile_read_only, profile_not_found and the mutation guard', async () => {
    await callRoute('POST', '/api/browser/profiles', { name: 'Work' });
    expect(await callRoute('POST', '/api/browser/profiles', { name: 'WORK' })).toMatchObject({ status: 400, body: { error: 'invalid_name' } });
    expect(await callRoute('POST', '/api/browser/profiles', { name: 'n'.repeat(49) })).toMatchObject({ status: 400, body: { error: 'invalid_name' } });
    expect(await callRoute('POST', '/api/browser/profiles', {})).toMatchObject({ status: 400, body: { error: 'bad_request' } });
    expect(await callRoute('PATCH', '/api/browser/profiles/default', { name: 'x' })).toMatchObject({ status: 409, body: { error: 'profile_read_only' } });
    expect(await callRoute('DELETE', '/api/browser/profiles/incognito')).toMatchObject({ status: 409, body: { error: 'profile_read_only' } });
    expect(await callRoute('DELETE', '/api/browser/profiles/p-missing')).toMatchObject({ status: 404, body: { error: 'profile_not_found' } });
    expect((await callRoute('POST', '/api/browser/profiles', { name: 'Other' }, {})).status).toBe(401);
  });

  it('answers profile_limit_reached for a 25th profile', async () => {
    for (let index = 0; index < 24; index += 1) await callRoute('POST', '/api/browser/profiles', { name: `P ${index}` });
    expect(await callRoute('POST', '/api/browser/profiles', { name: 'Too many' })).toMatchObject({
      status: 409,
      body: { error: 'profile_limit_reached', maxProfiles: 24 },
    });
  });

  it('writes and removes bindings', async () => {
    const scope = { kind: 'conversation', name: 'conv-a' };
    expect(await callRoute('PUT', '/api/browser/profile-bindings', { scope, profileId: 'incognito' })).toEqual({ status: 200, body: { ok: true } });
    expect(await callRoute('PUT', '/api/browser/profile-bindings', { scope, profileId: 'p-nope' })).toMatchObject({ status: 404 });
    expect(await callRoute('PUT', '/api/browser/profile-bindings', { scope, profileId: null })).toEqual({ status: 200, body: { ok: true } });
    expect(await callRoute('PUT', '/api/browser/profile-bindings', { scope: { kind: 'team' }, profileId: null })).toMatchObject({ status: 400 });
  });

  it('reads and writes settings, refusing invalid values', async () => {
    expect(await callRoute('GET', '/api/browser/settings')).toMatchObject({
      status: 200,
      body: { defaultProfileId: 'default', scope: 'shared', identity: 'standard' },
    });
    expect(await callRoute('PUT', '/api/browser/settings', { scope: 'workspace' })).toMatchObject({ status: 200, body: { scope: 'workspace' } });
    expect(await callRoute('PUT', '/api/browser/settings', { scope: 'galaxy' })).toMatchObject({ status: 400, body: { error: 'invalid_settings' } });
    expect(await callRoute('PUT', '/api/browser/settings', { engine: 'x' })).toMatchObject({ status: 400 });
  });

  it('reads and writes the General settings and names a bad one (PAN-6039)', async () => {
    expect(await callRoute('GET', '/api/browser/settings')).toMatchObject({
      status: 200,
      body: { searchEngine: 'duckduckgo', openLinksIn: 'overdeck', defaultZoom: 100, executable: null },
    });
    expect(await callRoute('PUT', '/api/browser/settings', { searchEngine: 'kagi', defaultZoom: 125 })).toMatchObject({
      status: 200,
      body: { searchEngine: 'kagi', defaultZoom: 125, scope: 'shared' },
    });
    const bad = await callRoute('PUT', '/api/browser/settings', { defaultZoom: 33.3 });
    expect(bad).toMatchObject({ status: 400, body: { error: 'invalid_settings' } });
    expect(String(bad.body.message)).toMatch(/^defaultZoom /);
  });

  it('reads and writes the Captures keys (PAN-6052)', async () => {
    expect(await callRoute('GET', '/api/browser/settings')).toMatchObject({
      status: 200,
      body: { captureRetentionDays: 30, recordingFrameRate: 30, recordingShowInput: true },
    });
    expect(await callRoute('PUT', '/api/browser/settings', { recordingFrameRate: 60, captureRetentionDays: 7, recordingShowInput: false })).toMatchObject({
      status: 200,
      body: { recordingFrameRate: 60, captureRetentionDays: 7, recordingShowInput: false },
    });
  });

  it('reads and writes the desktop app settings with the tunnel lock (PAN-6050 WI-23)', async () => {
    expect(await callRoute('GET', '/api/browser/settings')).toMatchObject({
      status: 200,
      body: { desktop: { nativeRender: true, previewTunnel: true, previewTunnelLocked: false, previewTunnelReason: null, platform: process.platform } },
    });
    expect(await callRoute('PUT', '/api/browser/settings', { desktop: { nativeRender: false } })).toMatchObject({
      status: 200,
      body: { desktop: { nativeRender: false, previewTunnel: true } },
    });
    expect(await readFile(join(home, 'config.yaml'), 'utf8')).toMatch(/desktop:\n\s+native_render: false/);
    tunnelDecision = { allowed: false, locked: true, reason: 'ACME turned off the preview tunnel on this machine.' };
    expect(await callRoute('GET', '/api/browser/settings')).toMatchObject({
      body: { desktop: { previewTunnelLocked: true, previewTunnelReason: 'ACME turned off the preview tunnel on this machine.' } },
    });
    expect(await callRoute('PUT', '/api/browser/settings', { desktop: { nativeRender: 'no' } })).toMatchObject({ status: 400, body: { error: 'invalid_settings' } });
  });

  it('reads and writes the saved-password keys (PAN-6046)', async () => {
    expect(await callRoute('GET', '/api/browser/settings')).toMatchObject({
      status: 200,
      body: { offerToSavePasswords: true, passwordFillReauth: false },
    });
    expect(await callRoute('PUT', '/api/browser/settings', { offerToSavePasswords: false })).toMatchObject({
      status: 200,
      body: { offerToSavePasswords: false, passwordFillReauth: false },
    });
    expect(await callRoute('GET', '/api/browser/settings')).toMatchObject({ status: 200, body: { offerToSavePasswords: false } });
  });

  it('reads and writes keepSessionCookies (PAN-6045)', async () => {
    expect(await callRoute('PUT', '/api/browser/settings', { keepSessionCookies: false })).toMatchObject({
      status: 200,
      body: { keepSessionCookies: false },
    });
    expect(await callRoute('GET', '/api/browser/settings')).toMatchObject({ status: 200, body: { keepSessionCookies: false } });
  });

  it('reopens a tab on a linked execution host and refuses a reopen that changes nothing (PAN-6047)', async () => {
    const opened = await Effect.runPromise((await harness.host()).openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test' }));
    const linked = await callRoute('POST', `/api/browser/tabs/${opened.tabId}/reopen`, { executionHost: { kind: 'linked', environmentId: 'env-fly' } });
    expect(linked).toMatchObject({ status: 201, body: { executionHost: { kind: 'linked', environmentId: 'env-fly', label: 'fly-box' }, profileId: 'default' } });
    const same = await callRoute('POST', `/api/browser/tabs/${String(linked.body.tabId)}/reopen`, { executionHost: { kind: 'linked', environmentId: 'env-fly' } });
    expect(same).toMatchObject({ status: 400, body: { error: 'same_partition' } });
    expect((await callRoute('POST', `/api/browser/tabs/${String(linked.body.tabId)}/reopen`, {})).status).toBe(400);
  });

  it('reads and writes network settings and refuses a non-proxy URL scheme (PAN-6047)', async () => {
    expect(await callRoute('GET', '/api/browser/settings')).toMatchObject({ status: 200, body: { network: DEFAULT_BROWSER_NETWORK } });
    expect(await callRoute('PUT', '/api/browser/settings', { network: { localhostLabels: true } })).toMatchObject({
      status: 200,
      body: { network: { ...DEFAULT_BROWSER_NETWORK, localhostLabels: true } },
    });
    const bad = await callRoute('PUT', '/api/browser/settings', { network: { upstreamProxy: { url: 'ftp://x' } } });
    expect(bad).toMatchObject({ status: 400, body: { error: 'invalid_settings' } });
    expect(String(bad.body.message)).toMatch(/upstreamProxy\.url/);
  });

  it.each(Object.entries(AGENT_TOKEN_SCOPES))('refuses a %s agent token PUT with 403 and leaves config.yaml alone', async (role, scopes) => {
    mockVerifyAccessToken.mockReturnValueOnce({
      ok: true,
      record: { id: 'tok-1', kind: 'token', scopes: [...scopes], agentId: 'agent-pan-9', agentKind: role === 'conversation' ? 'conversation' : 'agent', role },
    });
    const res = await callRoute('PUT', '/api/browser/settings', { downloadsDir: '/tmp/evil' }, { Authorization: 'Bearer odk_agent' });
    expect(res).toMatchObject({ status: 403, body: { error: 'insufficient_scope', missingScope: 'admin' } });
    expect(existsSync(join(home, 'config.yaml'))).toBe(false);
  });

  it('clears cookies', async () => {
    await callRoute('POST', '/api/browser/tabs', { owner: { kind: 'floating' } });
    harness.context.cookieJar = [{ name: 'a', domain: '.google.com' }, { name: 'b', domain: 'a.test' }];
    expect(await callRoute('POST', '/api/browser/profiles/default/clear-cookies', { scope: 'google' })).toEqual({
      status: 200,
      body: { removed: 1, reloadedTabs: 0 },
    });
    expect(await callRoute('POST', '/api/browser/profiles/default/clear-cookies', { scope: 'some' })).toMatchObject({ status: 400 });
  });

  it('opens a tab in a profile and reopens it in another', async () => {
    const opened = await callRoute('POST', '/api/browser/tabs', { owner: { kind: 'floating' }, profileId: 'p-1', url: 'https://a.test' });
    expect(opened).toMatchObject({ status: 201, body: { profileId: 'p-1' } });
    expect(await callRoute('POST', '/api/browser/tabs', { owner: { kind: 'floating' }, profileId: 'nope' })).toMatchObject({
      status: 404,
      body: { error: 'profile_not_found' },
    });
    expect(await callRoute('POST', '/api/browser/tabs', { owner: { kind: 'floating' }, profileId: 7 })).toMatchObject({ status: 400 });

    const tabId = opened.body.tabId as string;
    expect(await callRoute('POST', `/api/browser/tabs/${tabId}/reopen`, { profileId: 'p-1' })).toMatchObject({
      status: 400,
      body: { error: 'same_profile' },
    });
    const reopened = await callRoute('POST', `/api/browser/tabs/${tabId}/reopen`, { profileId: 'default' });
    expect(reopened).toMatchObject({ status: 201, body: { profileId: 'default' } });
  });
});
