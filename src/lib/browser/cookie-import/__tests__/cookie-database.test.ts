// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/BrowserImport/CookieDatabase.test.ts @ ea391565b00af800863f97d5ff8feb7e79215aff
//
// PAN-6045 adaptations: the WAL case tests `copyCookieDatabase` (a file copy) instead of
// `VACUUM INTO`, and also checks that the source directory gains no file; the mode, dispose,
// busy-retry, access-denied and `cookieScope` cases are new.
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openDatabase } from '../../../database/driver.js';
import { CookieDatabaseCopyError, cookieScope, copyCookieDatabase } from '../cookie-database.js';

let dir: string;
let tempRoot: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pan-6045-cookie-db-'));
  tempRoot = join(dir, 'import-tmp');
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

const errnoError = (code: string) => Object.assign(new Error(code), { code });

describe('copyCookieDatabase', () => {
  it('copies the WAL so the copy returns rows committed only in the WAL, and adds no file to the source directory', async () => {
    const sourceDir = join(dir, 'Default');
    await mkdir(sourceDir);
    const source = join(sourceDir, 'Cookies');
    const writer = openDatabase(source);
    try {
      writer.exec('PRAGMA journal_mode = WAL');
      writer.exec('PRAGMA wal_autocheckpoint = 0');
      writer.exec('CREATE TABLE cookies(name TEXT NOT NULL)');
      writer.prepare('INSERT INTO cookies(name) VALUES (?)').run('committed-in-wal');
      const before = (await readdir(sourceDir)).sort();
      expect(before).toContain('Cookies-wal');

      const copy = await copyCookieDatabase(source, { tempRoot });
      try {
        expect((await readdir(sourceDir)).sort()).toEqual(before);
        expect((await readdir(copy.directory)).sort()).toEqual(['Cookies', 'Cookies-wal']);
        const reader = openDatabase(copy.path);
        try {
          expect(reader.prepare('SELECT name FROM cookies').all()).toEqual([{ name: 'committed-in-wal' }]);
        } finally {
          reader.close();
        }
      } finally {
        await copy.dispose();
      }
    } finally {
      writer.close();
    }
  });

  it('creates the private directory with mode 0700 and removes it on dispose, also from a try/finally that throws', async () => {
    const source = join(dir, 'Cookies');
    const db = openDatabase(source);
    db.exec('CREATE TABLE cookies(name TEXT)');
    db.close();

    const copy = await copyCookieDatabase(source, { tempRoot });
    expect((await stat(copy.directory)).mode & 0o777).toBe(0o700);
    await copy.dispose();
    await expect(stat(copy.directory)).rejects.toMatchObject({ code: 'ENOENT' });

    let directory = '';
    await expect(
      (async () => {
        const second = await copyCookieDatabase(source, { tempRoot });
        directory = second.directory;
        try {
          throw new Error('reader failed');
        } finally {
          await second.dispose();
        }
      })(),
    ).rejects.toThrow('reader failed');
    await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('retries a busy file five times, 200 ms apart, then fails as busy', async () => {
    // Only setTimeout is fake: the private directory is made with real I/O before the first copy.
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const copyFile = vi.fn(async () => {
      throw errnoError('EBUSY');
    });
    const result = copyCookieDatabase(join(dir, 'Cookies'), { tempRoot, copyFile });
    const settled = result.then(
      () => null,
      (error: unknown) => error,
    );
    while (copyFile.mock.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(799);
    expect(copyFile).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(201);
    const error = await settled;
    expect(error).toBeInstanceOf(CookieDatabaseCopyError);
    expect(error).toMatchObject({ kind: 'busy' });
    expect(copyFile).toHaveBeenCalledTimes(5);
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it('fails as access denied on EPERM and EACCES', async () => {
    for (const code of ['EPERM', 'EACCES']) {
      const copyFile = vi.fn(async () => {
        throw errnoError(code);
      });
      await expect(copyCookieDatabase(join(dir, 'Cookies'), { tempRoot, copyFile })).rejects.toMatchObject({
        _tag: 'CookieDatabaseCopyError',
        kind: 'accessDenied',
      });
      expect(copyFile).toHaveBeenCalledTimes(1);
    }
  });

  it('fails when the database does not exist', async () => {
    await expect(copyCookieDatabase(join(dir, 'missing'), { tempRoot })).rejects.toMatchObject({ kind: 'failed' });
  });
});

describe('cookieScope', () => {
  it('leaves a host-only cookie without a domain', () => {
    expect(cookieScope('example.com', '/a', false)).toEqual({ url: 'http://example.com/a', domain: undefined });
  });

  it('keeps the domain of a domain cookie', () => {
    expect(cookieScope('.example.com', '/', true)).toEqual({ url: 'https://example.com/', domain: '.example.com' });
  });

  it('brackets an IPv6 host', () => {
    expect(cookieScope('::1', '/', false).url).toBe('http://[::1]/');
  });
});
