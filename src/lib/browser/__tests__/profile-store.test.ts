import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeOverdeckDatabase, getOverdeckDatabase } from '../../overdeck/infra.js';
import { createSqliteProfileStore, type StoredProfile } from '../profile-store.js';
import { createSqliteSiteStore } from '../site-store.js';

// PAN-6044 WI-3: browser_profiles and browser_profile_bindings.

const profile = (overrides: Partial<StoredProfile> = {}): StoredProfile => ({
  profileId: 'p-0a1b2c3d',
  name: 'Work',
  kind: 'persistent',
  owner: null,
  source: null,
  createdAt: 1_000,
  updatedAt: 1_000,
  ...overrides,
});

describe('browser profile store (PAN-6044, §5.3)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6044-profile-store-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
  });

  afterEach(() => {
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('round-trips user, imported and managed profiles', async () => {
    const store = createSqliteProfileStore({ now: () => 5_000 });
    const imported = profile({
      profileId: 'p-11111111',
      name: 'From Chrome',
      kind: 'imported',
      source: { browserFamily: 'chrome', profileName: 'Profile 1', importedAt: '2026-12-05T00:00:00.000Z' },
      createdAt: 2_000,
    });
    const managed = profile({
      profileId: 'm-issue-PAN-1',
      name: 'feature-pan-1',
      kind: 'managed',
      owner: { kind: 'issue', issueId: 'PAN-1' },
      createdAt: 3_000,
    });
    await store.insertProfile(profile());
    await store.insertProfile(imported);
    await store.insertProfile(managed);

    expect(await store.listProfiles()).toEqual([profile(), imported, managed]);
    expect(await store.getProfile('m-issue-PAN-1')).toEqual(managed);
    expect(await store.getProfile('p-missing')).toBeNull();
  });

  it('renames a profile and reports a missing one', async () => {
    const store = createSqliteProfileStore({ now: () => 9_000 });
    await store.insertProfile(profile());
    expect(await store.updateProfile('p-0a1b2c3d', { name: 'Personal' })).toBe(true);
    expect(await store.getProfile('p-0a1b2c3d')).toMatchObject({ name: 'Personal', updatedAt: 9_000 });
    expect(await store.updateProfile('p-missing', { name: 'x' })).toBe(false);
  });

  it('upserts and deletes bindings', async () => {
    let clock = 1;
    const store = createSqliteProfileStore({ now: () => clock++ });
    const scope = { kind: 'project', projectKey: 'overdeck' } as const;
    await store.setBinding(scope, 'p-0a1b2c3d');
    await store.setBinding(scope, 'p-11111111');
    await store.setBinding({ kind: 'conversation', name: 'conv-a' }, 'incognito');
    expect(await store.getBinding(scope)).toEqual({ scope, profileId: 'p-11111111', updatedAt: 2 });
    expect(await store.listBindings()).toHaveLength(2);
    await store.deleteBinding(scope);
    expect(await store.getBinding(scope)).toBeNull();
    expect(await store.listBindings()).toEqual([
      { scope: { kind: 'conversation', name: 'conv-a' }, profileId: 'incognito', updatedAt: 3 },
    ]);
  });

  it("deleting a profile deletes its rows in all five tables and keeps other profiles' rows", async () => {
    const profiles = createSqliteProfileStore();
    const sites = createSqliteSiteStore();
    await profiles.insertProfile(profile());
    await profiles.insertProfile(profile({ profileId: 'p-22222222', name: 'Other' }));
    await profiles.setBinding({ kind: 'issue', issueId: 'PAN-1' }, 'p-0a1b2c3d');
    await profiles.setBinding({ kind: 'issue', issueId: 'PAN-2' }, 'p-22222222');
    for (const id of ['p-0a1b2c3d', 'p-22222222']) {
      await sites.setPermission(id, 'https://a.test', 'camera', 'allow');
      await sites.setDisplay(id, 'a.test', { zoomPercent: 125, appearance: null });
      await sites.insertTrust({
        profileId: id, origin: 'https://a.test', error: 'ERR_CERT_AUTHORITY_INVALID',
        fingerprint256: 'ab'.repeat(32), spki256: 'A'.repeat(43) + '=', issuer: 'CN=CA', subject: 'CN=a.test', validTo: null,
      });
    }

    await profiles.deleteProfileRows('p-0a1b2c3d');

    const count = (table: string, id: string) =>
      (getOverdeckDatabase().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE profile_id = ?`).get(id) as { n: number }).n;
    for (const table of ['browser_profiles', 'browser_profile_bindings', 'browser_site_permissions', 'browser_site_display', 'browser_certificate_trust']) {
      expect(count(table, 'p-0a1b2c3d')).toBe(0);
      expect(count(table, 'p-22222222')).toBe(1);
    }
  });

  it('skips a damaged row (bad JSON in source_json) with one warning', async () => {
    const warn = vi.fn();
    const store = createSqliteProfileStore({ warn });
    await store.insertProfile(profile());
    await store.insertProfile(profile({ profileId: 'p-33333333', name: 'Broken' }));
    await store.insertProfile(profile({ profileId: 'p-44444444', name: 'Unknown kind' }));
    getOverdeckDatabase().prepare("UPDATE browser_profiles SET source_json = '{not json' WHERE profile_id = 'p-33333333'").run();
    getOverdeckDatabase().prepare("UPDATE browser_profiles SET kind = 'shiny' WHERE profile_id = 'p-44444444'").run();

    expect((await store.listProfiles()).map((p) => p.profileId)).toEqual(['p-0a1b2c3d']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/p-33333333 \(source_json is not JSON\)/);
    expect(warn.mock.calls[0]![0]).toMatch(/p-44444444 \(unknown kind shiny\)/);
  });
});
