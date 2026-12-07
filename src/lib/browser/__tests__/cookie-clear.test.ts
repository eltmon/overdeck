import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { clearProfileCookies, GOOGLE_COOKIE_DOMAINS, isGoogleCookieDomain } from '../cookie-clear.js';
import { createSqliteProfileStore } from '../profile-store.js';
import { make } from '../profiles.js';
import { createSqliteSiteStore, type SiteStore } from '../site-store.js';
import { FakeContext, hostHarness, settle, stopServerBrowser, type HostHarness } from './browser-host-fakes.js';

// PAN-6044 WI-7: clearing a profile's cookies (§5.11, ORCA-11).

const jar = () => [
  { name: 'SID', domain: 'accounts.google.com' },
  { name: 'NID', domain: '.google.com' },
  { name: 'YSC', domain: '.youtube.com' },
  { name: 'x', domain: 'notgoogle.com' },
];

describe('isGoogleCookieDomain', () => {
  it('matches google.com and its subdomains only', () => {
    expect(GOOGLE_COOKIE_DOMAINS).toEqual(['google.com']);
    expect(isGoogleCookieDomain('.google.com')).toBe(true);
    expect(isGoogleCookieDomain('Accounts.Google.com')).toBe(true);
    expect(isGoogleCookieDomain('youtube.com')).toBe(false);
    expect(isGoogleCookieDomain('notgoogle.com')).toBe(false);
    expect(isGoogleCookieDomain('google.com.evil.test')).toBe(false);
    expect(isGoogleCookieDomain('')).toBe(false);
  });
});

describe('clearProfileCookies', () => {
  it("'google' removes the two google.com cookies and keeps youtube.com and notgoogle.com", async () => {
    const context = new FakeContext();
    context.cookieJar = jar();
    expect(await clearProfileCookies(context as never, 'google')).toEqual({ removed: 2 });
    expect(context.cookieJar.map((cookie) => cookie.domain)).toEqual(['.youtube.com', 'notgoogle.com']);
  });

  it("'all' reports the removed count", async () => {
    const context = new FakeContext();
    context.cookieJar = jar();
    expect(await clearProfileCookies(context as never, 'all')).toEqual({ removed: 4 });
    expect(context.cookieJar).toEqual([]);
  });
});

describe('BrowserProfiles.clearCookies (PAN-6044)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let harness: HostHarness;
  let sites: SiteStore;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6044-cookie-clear-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
    harness = hostHarness();
    sites = createSqliteSiteStore();
  });

  afterEach(async () => {
    await stopServerBrowser();
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  const service = async () => {
    const host = await harness.host();
    const restartPartition = vi.spyOn(host, 'restartPartition');
    const profiles = createSqliteProfileStore({ sites });
    const browserProfiles = make(host, {
      profiles,
      sites,
      resolution: {
        profiles,
        readConfig: () => DEFAULT_NORMALIZED_BROWSER,
        projectForIssue: async () => null,
        projectForConversation: async () => null,
        now: Date.now,
      },
      readConfig: () => DEFAULT_NORMALIZED_BROWSER,
      readSettings: async () => ({ defaultProfile: 'default', profileScope: 'shared', identity: 'standard' }),
      saveSettings: async () => ({ defaultProfile: 'default', profileScope: 'shared', identity: 'standard' }),
      profilesDir: () => '/test/browser/profiles',
      extensions: { deleteProfileRows: async () => undefined },
      extensionsDir: () => '/test/browser/extensions',
      linkedEnvironmentIds: async () => [],
      readdir: async () => [],
      rm: async () => undefined,
      workspaceState: async () => 'present' as const,
      projectState: async () => 'present' as const,
      newProfileId: () => 'p-00000001',
      now: Date.now,
      warn: () => undefined,
      forgetPasswordVault: async () => true,
    });
    return { browserProfiles, restartPartition };
  };

  const trust = (origin: string) =>
    sites.insertTrust({
      profileId: 'default', origin, error: 'ERR_CERT_AUTHORITY_INVALID',
      fingerprint256: 'ab'.repeat(32), spki256: 'A'.repeat(43) + '=', issuer: 'CN=CA', subject: 'CN=x', validTo: null,
    });

  it("'all' deletes the trust records and restarts the partition once", async () => {
    const { browserProfiles, restartPartition } = await service();
    await Effect.runPromise((await harness.host()).openTab({ owner: { kind: 'floating' }, url: 'https://a.test' }));
    harness.context.cookieJar = jar();
    await trust('https://a.test');
    await trust('https://b.test');

    const result = await Effect.runPromise(browserProfiles.clearCookies('default', 'all'));
    expect(result).toEqual({ removed: 4, reloadedTabs: 1 });
    expect(await sites.listTrust('default')).toEqual([]);
    expect(restartPartition).toHaveBeenCalledTimes(1);
  });

  it("'all' without trust records does not restart the partition", async () => {
    const { browserProfiles, restartPartition } = await service();
    await Effect.runPromise((await harness.host()).openTab({ owner: { kind: 'floating' } }));
    harness.context.cookieJar = jar();
    expect(await Effect.runPromise(browserProfiles.clearCookies('default', 'all'))).toEqual({ removed: 4, reloadedTabs: 0 });
    expect(restartPartition).not.toHaveBeenCalled();
  });

  it("'google' keeps trust records and other cookies", async () => {
    const { browserProfiles, restartPartition } = await service();
    await Effect.runPromise((await harness.host()).openTab({ owner: { kind: 'floating' } }));
    harness.context.cookieJar = jar();
    await trust('https://a.test');
    expect(await Effect.runPromise(browserProfiles.clearCookies('default', 'google'))).toEqual({ removed: 2, reloadedTabs: 0 });
    expect(await sites.listTrust('default')).toHaveLength(1);
    expect(restartPartition).not.toHaveBeenCalled();
  });

  it('clearing incognito closes the incognito context and reports the count read before the close', async () => {
    const { browserProfiles } = await service();
    const tab = await Effect.runPromise(
      (await harness.host()).openTab({ owner: { kind: 'floating' }, profileId: 'incognito' }),
    );
    const incognito = harness.contexts.get('incognito')!;
    incognito.cookieJar = jar();
    expect(await Effect.runPromise(browserProfiles.clearCookies('incognito', 'all'))).toEqual({ removed: 4, reloadedTabs: 1 });
    await settle();
    expect(incognito.closed).toBe(true);
    const snapshot = await Effect.runPromise((await harness.host()).getTab(tab.tabId));
    expect(snapshot.lifecycle).toEqual({ _tag: 'Unloaded', reason: 'restored' });
  });

  it('clearing incognito when it is not open removes nothing', async () => {
    const { browserProfiles } = await service();
    expect(await Effect.runPromise(browserProfiles.clearCookies('incognito', 'all'))).toEqual({ removed: 0, reloadedTabs: 0 });
  });

  const trustIncognito = (origin: string) =>
    sites.insertTrust({
      profileId: 'incognito', origin, error: 'ERR_CERT_AUTHORITY_INVALID',
      fingerprint256: 'ab'.repeat(32), spki256: 'A'.repeat(43) + '=', issuer: 'CN=CA', subject: 'CN=x', validTo: null,
    });

  it("clearing all of incognito forgets its trusted certificates, open or not (FR-12)", async () => {
    const { browserProfiles } = await service();
    await trustIncognito('https://a.test');
    await Effect.runPromise(browserProfiles.clearCookies('incognito', 'all'));
    expect(await sites.listTrust('incognito')).toEqual([]);

    await Effect.runPromise((await harness.host()).openTab({ owner: { kind: 'floating' }, profileId: 'incognito' }));
    await trustIncognito('https://b.test');
    await Effect.runPromise(browserProfiles.clearCookies('incognito', 'all'));
    expect(await sites.listTrust('incognito')).toEqual([]);
  });

  it("clearing only Google cookies of incognito keeps its trusted certificates", async () => {
    const { browserProfiles } = await service();
    await trustIncognito('https://a.test');
    await Effect.runPromise(browserProfiles.clearCookies('incognito', 'google'));
    expect(await sites.listTrust('incognito')).toHaveLength(1);
  });
});
