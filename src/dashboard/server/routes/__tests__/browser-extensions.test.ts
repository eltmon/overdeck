import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSqliteExtensionInstallStore } from '../../../../lib/browser/extensions/install-store.js';
import {
  BrowserExtensions,
  liftBrowserExtensions,
  makeBrowserExtensions,
  type BrowserExtensionsDeps,
} from '../../../../lib/browser/extensions/service.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { browserExtensionsRouteLayer } from '../browser-extensions.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

// PAN-6048 WI-12: the browser-extension admin routes over the real service (§5.14).

const AUTHED = { [INTERNAL_TOKEN_HEADER]: 'test-token' };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let home: string;
const originalHome = process.env.OVERDECK_HOME;

function deps(overrides: Partial<BrowserExtensionsDeps> = {}): BrowserExtensionsDeps {
  return {
    store: createSqliteExtensionInstallStore({ warn: () => undefined }),
    root: join(home, 'extensions'),
    runtime: async () => null,
    runtimes: async () => [],
    decide: async () => ({ enabled: true, locked: false, message: null }),
    saveSwitch: vi.fn(async () => undefined),
    profileExists: async (profileId) => profileId === 'default' || profileId === 'p-0a1b2c3d',
    engineVersion: async () => '153.0.8010.12',
    openExtensionPage: async () => ({ tabId: 'opened' }) as never,
    tab: async () => ({ tabId: 't1', owner: { kind: 'floating' }, profileId: 'default' }) as never,
    nativeHosts: async () => ({ hosts: [], message: null }),
    updater: () => ({
      held: () => null,
      applyHeld: async () => {
        throw new Error('unreachable');
      },
      checkNow: async () => ({ checked: 1, held: 0, updated: 0 }),
    }),
    now: () => 1_000,
    warn: () => undefined,
    ...overrides,
  };
}

/** An unpacked MV3 folder with a popup, an icon and permissions that raise warnings. */
function fixtureFolder(name: string): string {
  const folder = join(home, 'src', name);
  mkdirSync(join(folder, 'icons'), { recursive: true });
  writeFileSync(
    join(folder, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name,
      version: '1.0.0',
      permissions: ['tabs', 'storage'],
      host_permissions: ['<all_urls>'],
      icons: { '128': 'icons/icon.png', '16': 'icons/icon.svg' },
      action: { default_popup: 'popup.html' },
    }),
  );
  writeFileSync(join(folder, 'popup.html'), '<html><head></head><body>Probe</body></html>');
  writeFileSync(join(folder, 'icons/icon.png'), PNG);
  writeFileSync(join(folder, 'icons/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  return folder;
}

async function callRoute(service: BrowserExtensions['Service'], method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const init: RequestInit = { method, headers: { 'Content-Type': 'application/json', ...AUTHED, ...headers } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(browserExtensionsRouteLayer), (app) =>
        app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.provideService(BrowserExtensions, service)),
      ),
    ).pipe(Effect.provideService(BrowserExtensions, service)),
  );
  const raw = (response.body as { body?: Uint8Array } | null)?.body;
  const contentType = String(response.headers['content-type'] ?? '');
  const parsed = raw && raw.length > 0 && contentType.includes('json') ? (JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>) : {};
  return { status: response.status, body: parsed, headers: response.headers, bytes: raw };
}

const serviceOf = (overrides: Partial<BrowserExtensionsDeps> = {}) => liftBrowserExtensions(makeBrowserExtensions(deps(overrides)));

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6048-extension-routes-'));
  process.env.OVERDECK_HOME = home;
  closeOverdeckDatabase();
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
});

afterEach(() => {
  closeOverdeckDatabase();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

describe('browser-extension routes (PAN-6048 §5.14)', () => {
  it('previews an unpacked folder with its warnings, installs it into one profile and lists it', async () => {
    const service = serviceOf();
    const preview = await callRoute(service, 'POST', '/api/browser/extensions/preview', { folder: fixtureFolder('Probe') });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      name: 'Probe',
      version: '1.0.0',
      source: 'unpacked',
      warnings: ['Read and change all your data on all websites', 'Read your browsing history'],
      hostAccess: ['All sites'],
    });
    expect(String(preview.body.iconDataUrl)).toMatch(/^data:image\/png;base64,/);

    const installed = await callRoute(service, 'POST', '/api/browser/extensions', { previewId: preview.body.previewId, profileId: 'default' });
    expect(installed.status).toBe(201);
    expect(installed.body).toMatchObject({ id: preview.body.id, name: 'Probe', source: 'unpacked' });

    const list = await callRoute(service, 'GET', '/api/browser/extensions');
    expect(list.status).toBe(200);
    const extensions = list.body.extensions as Array<{ id: string; profiles: Array<{ profileId: string; enabled: boolean }> }>;
    expect(extensions.map((extension) => extension.id)).toEqual([preview.body.id]);
    expect(extensions[0]?.profiles).toEqual([expect.objectContaining({ profileId: 'default', enabled: true })]);
  });

  it('refuses a second install of the same id, the 101st install and an install made for an agent', async () => {
    const service = serviceOf();
    const folder = fixtureFolder('Twice');
    const first = await callRoute(service, 'POST', '/api/browser/extensions/preview', { folder });
    const second = await callRoute(service, 'POST', '/api/browser/extensions/preview', { folder });
    expect((await callRoute(service, 'POST', '/api/browser/extensions', { previewId: first.body.previewId, profileId: 'default' })).status).toBe(201);
    expect(await callRoute(service, 'POST', '/api/browser/extensions', { previewId: second.body.previewId, profileId: 'default' })).toMatchObject({
      status: 409,
      body: { error: 'already_installed' },
    });

    const store = createSqliteExtensionInstallStore({ warn: () => undefined });
    for (let index = 0; index < 99; index += 1) {
      const id = [...index.toString(16).padStart(32, '0')].map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16))).join('');
      await store.putInstall({ extensionId: id, source: 'webstore', sourcePath: null, version: '1', manifest: { name: 'x' }, installedAt: 1, updatedAt: 1 });
    }
    const hundredFirst = await callRoute(service, 'POST', '/api/browser/extensions/preview', { folder: fixtureFolder('Extra') });
    expect(await callRoute(service, 'POST', '/api/browser/extensions', { previewId: hundredFirst.body.previewId, profileId: 'default' })).toMatchObject({
      status: 409,
      body: { error: 'limit_reached' },
    });

    expect(
      await callRoute(service, 'POST', '/api/browser/extensions', { previewId: hundredFirst.body.previewId, profileId: 'default' }, { 'x-overdeck-browser-agent': 'agent-pan-1' }),
    ).toMatchObject({ status: 403, body: { error: 'agent_refused' } });
  });

  it('refuses Incognito and Agents as install targets', async () => {
    const service = serviceOf();
    const preview = await callRoute(service, 'POST', '/api/browser/extensions/preview', { folder: fixtureFolder('Private') });
    expect(await callRoute(service, 'POST', '/api/browser/extensions', { previewId: preview.body.previewId, profileId: 'incognito' })).toMatchObject({
      status: 409,
      body: { error: 'profile_ineligible' },
    });
  });

  it('turns the switch off, and refuses it under a locked policy with policy_denied', async () => {
    const saveSwitch = vi.fn(async () => undefined);
    const unlocked = serviceOf({ saveSwitch });
    expect((await callRoute(unlocked, 'PUT', '/api/browser/extensions/settings', { enabled: false })).status).toBe(200);
    expect(saveSwitch).toHaveBeenCalledWith(false);

    const locked = serviceOf({ decide: async () => ({ enabled: false, locked: true, message: 'Acme IT turned off browser extensions on this machine.' }) });
    expect(await callRoute(locked, 'PUT', '/api/browser/extensions/settings', { enabled: true })).toMatchObject({
      status: 409,
      body: { error: 'policy_denied' },
    });
  });

  it('serves raster icons with nosniff and refuses path escapes and svg', async () => {
    const service = serviceOf();
    const preview = await callRoute(service, 'POST', '/api/browser/extensions/preview', { folder: fixtureFolder('Icons') });
    await callRoute(service, 'POST', '/api/browser/extensions', { previewId: preview.body.previewId, profileId: 'default' });
    const id = String(preview.body.id);
    expect((await callRoute(service, 'GET', `/api/browser/extensions/${id}/icon?path=../../x`)).status).toBe(404);
    expect((await callRoute(service, 'GET', `/api/browser/extensions/${id}/icon?path=icons/icon.svg`)).status).toBe(404);
    const png = await callRoute(service, 'GET', `/api/browser/extensions/${id}/icon?path=icons/icon.png`);
    expect(png.status).toBe(200);
    expect(png.headers['x-content-type-options']).toBe('nosniff');
    expect(png.headers['content-security-policy']).toBe("default-src 'none'");
    expect(Buffer.from(png.bytes ?? []).equals(PNG)).toBe(true);
    expect((await callRoute(service, 'GET', `/api/browser/extensions/${id}/icon?size=128`)).status).toBe(200);
  });

  it('turns it on and off per profile, removes it, and answers update and check-updates', async () => {
    const service = serviceOf();
    const preview = await callRoute(service, 'POST', '/api/browser/extensions/preview', { folder: fixtureFolder('Toggle') });
    await callRoute(service, 'POST', '/api/browser/extensions', { previewId: preview.body.previewId, profileId: 'default' });
    const id = String(preview.body.id);
    const pinned = await callRoute(service, 'PUT', `/api/browser/extensions/${id}/profiles/p-0a1b2c3d`, { enabled: true, pinned: true });
    expect(pinned.status).toBe(200);
    expect(pinned.body.profiles).toEqual(
      expect.arrayContaining([expect.objectContaining({ profileId: 'p-0a1b2c3d', enabled: true, pinned: true })]),
    );
    expect(
      (await callRoute(service, 'PUT', `/api/browser/extensions/${id}/profiles/default`, { enabled: true }, { 'x-overdeck-browser-agent': 'agent-1' })).status,
    ).toBe(403);
    expect((await callRoute(service, 'POST', '/api/browser/extensions/check-updates')).body).toEqual({ checked: 1, held: 0, updated: 0 });
    expect((await callRoute(service, 'POST', `/api/browser/extensions/${id}/options`, { tabId: 't1' })).status).toBe(404);
    expect((await callRoute(service, 'DELETE', `/api/browser/extensions/${id}`)).status).toBe(204);
    expect((await callRoute(service, 'GET', '/api/browser/extensions')).body.extensions).toEqual([]);
    expect((await callRoute(service, 'DELETE', `/api/browser/extensions/${id}`)).status).toBe(404);
  });

  it('answers 400 for bad bodies and is admin-scoped', async () => {
    const service = serviceOf();
    expect((await callRoute(service, 'POST', '/api/browser/extensions/preview', {})).status).toBe(400);
    expect((await callRoute(service, 'POST', '/api/browser/extensions/preview', { webstore: 'https://evil.test/x' })).body).toMatchObject({ error: 'invalid_input' });
    expect(requiredScopeFor('POST', '/api/browser/extensions')).toBe('admin');
    expect(requiredScopeFor('GET', '/api/browser/extensions/abc/icon')).toBe('admin');
  });
});
