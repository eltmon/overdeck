import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../overdeck/infra.js';
import { COOKIE_IMPORT_HISTORY_LIMIT, importedProfileIds, lastImport, recordImport } from '../import-history.js';

// PAN-6045 §5.9: the cookie-import history table.

const entry = (n: number, profileId = 'p-1') => ({
  profileId,
  profileName: `Profile ${n}`,
  sourceLabel: `Chrome · Profile ${n}`,
  imported: n,
  skipped: 1,
});

describe('cookie import history (PAN-6045)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6045-import-history-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
  });

  afterEach(() => {
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('reads no import before the first one', async () => {
    expect(await lastImport()).toBeNull();
    expect(await importedProfileIds()).toEqual([]);
  });

  it('returns the newest record with an ISO time', async () => {
    await recordImport(entry(1), Date.UTC(2026, 11, 1));
    await recordImport(entry(2), Date.UTC(2026, 11, 6, 12));
    expect(await lastImport()).toEqual({
      profileId: 'p-1',
      profileName: 'Profile 2',
      sourceLabel: 'Chrome · Profile 2',
      imported: 2,
      skipped: 1,
      importedAt: '2026-12-06T12:00:00.000Z',
    });
  });

  it('keeps only the newest 50 rows', async () => {
    for (let n = 1; n <= COOKIE_IMPORT_HISTORY_LIMIT + 1; n += 1) await recordImport(entry(n, `p-${n}`), n);
    const count = getOverdeckDatabase().prepare('SELECT count(*) AS count FROM browser_cookie_imports').get() as { count: number };
    expect(count.count).toBe(COOKIE_IMPORT_HISTORY_LIMIT);
    expect(await lastImport()).toMatchObject({ profileId: `p-${COOKIE_IMPORT_HISTORY_LIMIT + 1}` });
    expect(await importedProfileIds()).not.toContain('p-1');
  });

  it('lists each imported profile once', async () => {
    await recordImport(entry(1, 'p-a'));
    await recordImport(entry(2, 'p-a'));
    await recordImport(entry(3, 'p-b'));
    expect(await importedProfileIds()).toEqual(['p-a', 'p-b']);
  });
});
