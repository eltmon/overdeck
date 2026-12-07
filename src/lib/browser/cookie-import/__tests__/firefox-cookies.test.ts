// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/BrowserImport/FirefoxCookies.test.ts @ ea391565b00af800863f97d5ff8feb7e79215aff
//
// PAN-6045 adaptations: databases are built with the repo SQLite driver and read through a private
// copy; the partition, container, millisecond-expiry and Full Disk Access cases are new. Fixture
// values are assembled at runtime.
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../../database/driver.js';
import { CookieDatabaseCopyError, copyCookieDatabase } from '../cookie-database.js';
import { readFirefoxCookies, readFirefoxOriginAttributes } from '../firefox-cookies.js';

const value = (n: number) => ['fixture', 'value', String(n)].join('-');

interface Row {
  readonly host: string;
  readonly name: string;
  readonly expiry?: number;
  readonly sameSite?: number | null;
  readonly originAttributes?: string;
}

let dir: string;
let tempRoot: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pan-6045-firefox-'));
  tempRoot = join(dir, 'import-tmp');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function writeDatabase(rows: ReadonlyArray<Row>, userVersion = 17): string {
  const file = join(dir, 'cookies.sqlite');
  const database = openDatabase(file);
  database.exec(`pragma user_version = ${userVersion}`);
  database.exec(
    `create table moz_cookies (id integer primary key, originAttributes text not null default '', name text, value text,
      host text, path text, expiry integer, isSecure integer, isHttpOnly integer, sameSite integer, rawSameSite integer)`,
  );
  const insert = database.prepare(
    'insert into moz_cookies (originAttributes, name, value, host, path, expiry, isSecure, isHttpOnly, sameSite, rawSameSite) values (?, ?, ?, ?, ?, ?, 1, 1, ?, 0)',
  );
  rows.forEach((row, index) => {
    insert.run(row.originAttributes ?? '', row.name, value(index), row.host, '/', row.expiry ?? 0, row.sameSite === undefined ? 1 : row.sameSite);
  });
  database.close();
  return file;
}

const read = (file: string, platform: NodeJS.Platform = 'linux') =>
  Effect.runPromise(readFirefoxCookies(file, platform, { copyDatabase: (path) => copyCookieDatabase(path, { tempRoot }) }));

describe('readFirefoxCookies', () => {
  it('imports a CHIPS row with its partition key, raw or URL-encoded', async () => {
    const file = writeDatabase([
      { host: '.embed.test', name: 'raw', originAttributes: '^partitionKey=(https,example.com)' },
      { host: '.embed.test', name: 'encoded', originAttributes: '^partitionKey=%28https%2Cexample.org%29' },
    ]);
    const result = await read(file);
    expect(result.cookies.map((cookie) => [cookie.name, cookie.partitionKey])).toEqual([
      ['raw', 'https://example.com'],
      ['encoded', 'https://example.org'],
    ]);
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it('reads expiry in seconds and in milliseconds', async () => {
    const file = writeDatabase([
      { host: 'a.test', name: 'seconds', expiry: 1_893_456_000 },
      { host: 'a.test', name: 'millis', expiry: 1_893_456_000_000 },
      { host: 'a.test', name: 'session' },
    ]);
    const result = await read(file);
    expect(result.cookies.map((cookie) => cookie.expirationDate)).toEqual([1_893_456_000, 1_893_456_000, undefined]);
  });

  it('counts container and private-browsing rows as invalid', async () => {
    const file = writeDatabase([
      { host: 'kept.test', name: 'kept' },
      { host: '.work.test', name: 'container', originAttributes: '^userContextId=2' },
      { host: 'private.test', name: 'private', originAttributes: '^privateBrowsingId=1' },
      { host: 'both.test', name: 'both', originAttributes: '^partitionKey=(https,example.com)&userContextId=2' },
    ]);
    const result = await read(file);
    expect(result.cookies.map((cookie) => cookie.name)).toEqual(['kept']);
    expect(result.cookies[0]).toMatchObject({ url: 'https://kept.test/', domain: undefined, httpOnly: true, sameSite: 'lax' });
    expect(result.undecryptable).toBe(3);
    expect([...result.undecryptableHosts].sort()).toEqual(['both.test', 'private.test', 'work.test']);
  });

  it('maps SameSite values, keeping NULL and unknown values unspecified', async () => {
    const file = writeDatabase([
      { host: 'a.test', name: 'none', sameSite: 0 },
      { host: 'a.test', name: 'strict', sameSite: 2 },
      { host: 'a.test', name: 'null', sameSite: null },
      { host: 'a.test', name: 'odd', sameSite: 9 },
    ]);
    const result = await read(file);
    expect(result.cookies.map((cookie) => cookie.sameSite)).toEqual(['no_restriction', 'strict', 'unspecified', 'unspecified']);
  });

  it('maps an access-denied copy to needsFullDiskAccess on macOS, and a busy one to browserRunning', async () => {
    const denied = async () => {
      throw new CookieDatabaseCopyError({ kind: 'accessDenied', detail: 'EPERM' });
    };
    const busy = async () => {
      throw new CookieDatabaseCopyError({ kind: 'busy', detail: 'EBUSY' });
    };
    const file = join(dir, 'cookies.sqlite');
    const failure = (platform: NodeJS.Platform, copyDatabase: typeof denied) =>
      Effect.runPromise(Effect.flip(readFirefoxCookies(file, platform, { copyDatabase })));
    expect(await failure('darwin', denied)).toMatchObject({ reason: 'needsFullDiskAccess' });
    expect(await failure('linux', denied)).toMatchObject({ reason: 'readFailed' });
    expect(await failure('win32', busy)).toMatchObject({ reason: 'browserRunning' });
  });
});

describe('readFirefoxOriginAttributes', () => {
  it('rejects a partition key with a port or an unknown shape', () => {
    expect(readFirefoxOriginAttributes('^partitionKey=(https,example.com,f)')).toEqual({ status: 'partitioned', topLevelSite: 'https://example.com' });
    expect(readFirefoxOriginAttributes('^partitionKey=(https,example.com,8443)')).toEqual({ status: 'unreadable' });
    expect(readFirefoxOriginAttributes('^partitionKey=example.com')).toEqual({ status: 'unreadable' });
    expect(readFirefoxOriginAttributes('^firstPartyDomain=example.com')).toEqual({ status: 'unreadable' });
  });
});
