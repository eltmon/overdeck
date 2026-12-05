import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeOverdeckDatabase, getOverdeckDatabase } from '../../overdeck/infra.js';
import { BROWSER_TRUST_RECORDS_PER_PROFILE, createSqliteSiteStore, type TrustInput } from '../site-store.js';

// PAN-6044 WI-3: browser_site_permissions, browser_site_display and browser_certificate_trust.

const trust = (overrides: Partial<TrustInput> = {}): TrustInput => ({
  profileId: 'default',
  origin: 'https://staging.internal',
  error: 'ERR_CERT_AUTHORITY_INVALID',
  fingerprint256: 'ab'.repeat(32),
  spki256: 'A'.repeat(43) + '=',
  issuer: 'CN=Internal CA',
  subject: 'CN=staging.internal',
  validTo: '2027-01-01T00:00:00.000Z',
  ...overrides,
});

describe('browser site store (PAN-6044, §5.3)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6044-site-store-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
  });

  afterEach(() => {
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('round-trips permission decisions per profile, origin and permission', async () => {
    const store = createSqliteSiteStore({ now: () => Date.parse('2026-12-05T00:00:00.000Z') });
    await store.setPermission('default', 'https://meet.test', 'camera', 'allow');
    await store.setPermission('default', 'https://meet.test', 'camera', 'block');
    await store.setPermission('default', 'https://meet.test', 'microphone', 'allow');
    await store.setPermission('p-1', 'https://meet.test', 'camera', 'allow');

    expect(await store.getPermission('default', 'https://meet.test', 'camera')).toBe('block');
    expect(await store.getPermission('default', 'https://other.test', 'camera')).toBeNull();
    expect(await store.listPermissions('default')).toEqual([
      { origin: 'https://meet.test', permission: 'camera', decision: 'block', updatedAt: '2026-12-05T00:00:00.000Z' },
      { origin: 'https://meet.test', permission: 'microphone', decision: 'allow', updatedAt: '2026-12-05T00:00:00.000Z' },
    ]);
    await store.deletePermission('default', 'https://meet.test', 'camera');
    expect(await store.getPermission('default', 'https://meet.test', 'camera')).toBeNull();
  });

  it('round-trips site display and deletes the row when both values are null', async () => {
    const store = createSqliteSiteStore();
    await store.setDisplay('default', 'localhost:6006', { zoomPercent: 125, appearance: 'dark' });
    await store.setDisplay('default', 'localhost:5173', { zoomPercent: null, appearance: 'light' });
    expect(await store.getDisplay('default', 'localhost:6006')).toEqual({ zoomPercent: 125, appearance: 'dark' });
    expect((await store.listDisplay('default')).map((row) => row.site)).toEqual(['localhost:5173', 'localhost:6006']);

    await store.setDisplay('default', 'localhost:6006', { zoomPercent: null, appearance: null });
    expect(await store.getDisplay('default', 'localhost:6006')).toBeNull();
  });

  it('replaces the trust record for the same profile, origin and error', async () => {
    let clock = 1;
    const store = createSqliteSiteStore({ now: () => clock++ });
    const first = await store.insertTrust(trust());
    const second = await store.insertTrust(trust({ fingerprint256: 'cd'.repeat(32) }));
    await store.insertTrust(trust({ error: 'ERR_CERT_DATE_INVALID' }));

    expect(second.id).not.toBe(first.id);
    expect(await store.findTrust('default', 'https://staging.internal', 'ERR_CERT_AUTHORITY_INVALID')).toEqual(second);
    expect(await store.listTrust('default')).toHaveLength(2);
  });

  it('keeps at most 200 trust records per profile: the 201st drops the oldest', async () => {
    let clock = 1;
    const store = createSqliteSiteStore({ now: () => clock++ });
    for (let index = 0; index < BROWSER_TRUST_RECORDS_PER_PROFILE; index += 1) {
      await store.insertTrust(trust({ origin: `https://host-${index}.test` }));
    }
    await store.insertTrust(trust({ profileId: 'p-other', origin: 'https://other.test' }));
    expect(await store.listTrust('default')).toHaveLength(200);

    await store.insertTrust(trust({ origin: 'https://host-200.test' }));
    const origins = (await store.listTrust('default')).map((record) => record.origin);
    expect(origins).toHaveLength(200);
    expect(origins).not.toContain('https://host-0.test');
    expect(origins).toContain('https://host-1.test');
    expect(origins).toContain('https://host-200.test');
    expect(await store.listTrust('p-other')).toHaveLength(1);
  });

  it('deletes one trust record by id and all of a profile', async () => {
    const store = createSqliteSiteStore();
    const record = await store.insertTrust(trust());
    await store.insertTrust(trust({ origin: 'https://b.test' }));
    expect(await store.deleteTrust('p-other', record.id)).toBeNull();
    expect(await store.deleteTrust('default', record.id)).toEqual(record);
    expect(await store.deleteTrustForProfile('default')).toBe(1);
    expect(await store.deleteTrustForProfile('default')).toBe(0);
  });

  it('skips damaged rows with one warning per read', async () => {
    const warn = vi.fn();
    const store = createSqliteSiteStore({ warn });
    await store.setPermission('default', 'https://a.test', 'camera', 'allow');
    await store.setPermission('default', 'https://b.test', 'camera', 'allow');
    await store.setPermission('default', 'https://c.test', 'camera', 'allow');
    const db = getOverdeckDatabase();
    db.prepare("UPDATE browser_site_permissions SET decision = 'maybe' WHERE origin = 'https://b.test'").run();
    db.prepare("UPDATE browser_site_permissions SET permission = 'midi' WHERE origin = 'https://c.test'").run();

    expect((await store.listPermissions('default')).map((row) => row.origin)).toEqual(['https://a.test']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/browser_site_permissions/);
  });
});
