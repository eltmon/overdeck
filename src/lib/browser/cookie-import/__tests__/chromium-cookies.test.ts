// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/BrowserImport/ChromiumCookies.test.ts @ ea391565b00af800863f97d5ff8feb7e79215aff
//
// PAN-6045 adaptations: databases are built with the repo SQLite driver in a temp directory and
// read directly or through a private copy; the partition (D-17), session-expiry, v20 and
// busy-copy cases are new. Fixture values are assembled at runtime and encrypted in the test.
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { layer as NodeServicesLayer } from '@effect/platform-node/NodeServices';
import { assert, describe, it } from '@effect/vitest';
import { Effect } from 'effect';
import { afterEach, beforeEach, expect } from 'vitest';

import { openDatabase } from '../../../database/driver.js';
import { deriveChromiumKey, ChromiumKeyError, type ChromiumKeyMaterial } from '../chromium-keys.js';
import { CookieDatabaseCopyError, copyCookieDatabase } from '../cookie-database.js';
import { readChromiumCookieDatabase, readChromiumCookies } from '../chromium-cookies.js';

const value = (n: number) => ['fixture', 'value', String(n)].join('-');
const keyringSecret = ['keyring', 'fixture'].join('-');
const CBC_IV = Buffer.alloc(16, 0x20);

const linuxKeys: ChromiumKeyMaterial = {
  cbcV10: deriveChromiumKey('peanuts', 1),
  cbcV11: deriveChromiumKey(keyringSecret, 1),
  cbcEmpty: deriveChromiumKey('', 1),
};

const hostHash = (host: string) => createHash('sha256').update(host).digest();

const cbc = (prefix: string, key: Buffer, plaintext: Buffer) => {
  const cipher = createCipheriv('aes-128-cbc', key, CBC_IV);
  return Buffer.concat([Buffer.from(prefix), cipher.update(plaintext), cipher.final()]);
};

const gcm = (key: Buffer, plaintext: Buffer) => {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([Buffer.from('v10'), nonce, body, cipher.getAuthTag()]);
};

interface Row {
  readonly host: string;
  readonly name: string;
  readonly value?: string;
  readonly encrypted?: Buffer;
  readonly expiresUnix?: number;
  readonly hasExpires?: number;
  readonly topFrameSite?: string;
  readonly crossSiteAncestor?: number;
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pan-6045-chromium-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function writeDatabase(file: string, schemaVersion: number, rows: ReadonlyArray<Row>, partitionColumns = true) {
  const database = openDatabase(file);
  database.exec('create table meta (key text, value text)');
  database.prepare('insert into meta values (?, ?)').run('version', String(schemaVersion));
  database.exec(
    `create table cookies (host_key text, name text, value text, encrypted_value blob, path text, expires_utc integer,
      is_secure integer, is_httponly integer, samesite integer, has_expires integer, is_persistent integer
      ${partitionColumns ? ', top_frame_site_key text, has_cross_site_ancestor integer' : ''})`,
  );
  const insert = database.prepare(
    `insert into cookies values (?, ?, ?, ?, '/', ?, 1, 0, 1, ?, ?${partitionColumns ? ', ?, ?' : ''})`,
  );
  for (const row of rows) {
    const expires = row.expiresUnix === undefined ? 0n : (BigInt(row.expiresUnix) + 11_644_473_600n) * 1_000_000n;
    const hasExpires = row.hasExpires ?? (row.expiresUnix === undefined ? 0 : 1);
    const values: unknown[] = [row.host, row.name, row.value ?? '', row.encrypted ?? Buffer.alloc(0), expires, hasExpires, hasExpires];
    if (partitionColumns) values.push(row.topFrameSite ?? '', row.crossSiteAncestor ?? 0);
    insert.run(...values);
  }
  database.close();
}

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

describe('readChromiumCookieDatabase', () => {
  it('decrypts v10, v11 and empty-passphrase v11 rows and strips the schema-24 host hash', async () => {
    const file = join(dir, 'Cookies');
    const host = '.example.com';
    const bound = (text: string) => Buffer.concat([hostHash(host), Buffer.from(text)]);
    writeDatabase(file, 24, [
      { host, name: 'a', encrypted: cbc('v10', linuxKeys.cbcV10!, bound(value(1))), expiresUnix: 2_000_000_000 },
      { host, name: 'b', encrypted: cbc('v11', linuxKeys.cbcV11!, bound(value(2))), expiresUnix: 2_000_000_000 },
      { host, name: 'c', encrypted: cbc('v11', linuxKeys.cbcEmpty!, bound(value(3))), expiresUnix: 2_000_000_000 },
    ]);
    const result = await run(readChromiumCookieDatabase(file, linuxKeys, 'linux'));
    expect(result.cookies.map((cookie) => cookie.value)).toEqual([value(1), value(2), value(3)]);
    expect(result.cookies[0]).toMatchObject({
      url: 'https://example.com/',
      domain: '.example.com',
      secure: true,
      httpOnly: false,
      sameSite: 'lax',
      expirationDate: 2_000_000_000,
    });
    expect(result.undecryptable).toBe(0);
  });

  it('keeps a schema-23 value unchanged and decrypts a Windows v10 GCM row', async () => {
    const file = join(dir, 'Cookies');
    const prefixed = Buffer.concat([hostHash('a.test'), Buffer.from(value(4))]);
    writeDatabase(file, 23, [{ host: 'a.test', name: 'a', encrypted: cbc('v10', linuxKeys.cbcV10!, prefixed) }]);
    const linux = await run(readChromiumCookieDatabase(file, linuxKeys, 'linux'));
    // Schema 23 predates the host hash, so the 32 bytes stay in front of the value.
    expect(linux.cookies[0]?.value.endsWith(value(4))).toBe(true);
    expect(linux.cookies[0]?.value.length).toBeGreaterThan(value(4).length);

    const windowsFile = join(dir, 'WinCookies');
    const gcmKey = randomBytes(32);
    writeDatabase(windowsFile, 23, [{ host: 'a.test', name: 'w', encrypted: gcm(gcmKey, Buffer.from(value(5))) }]);
    const windows = await run(readChromiumCookieDatabase(windowsFile, { gcmV10: gcmKey }, 'win32'));
    expect(windows.cookies.map((cookie) => cookie.value)).toEqual([value(5)]);
    expect(windows.cookies[0]).toMatchObject({ url: 'https://a.test/', domain: undefined, expirationDate: undefined });
  });

  it('counts a v20 row as undecryptable and reads an unencrypted value column', async () => {
    const file = join(dir, 'Cookies');
    writeDatabase(file, 23, [
      { host: '.locked.test', name: 'v20', encrypted: Buffer.concat([Buffer.from('v20'), randomBytes(40)]) },
      { host: 'plain.test', name: 'p', value: value(6), expiresUnix: 2_000_000_000 },
    ]);
    const result = await run(readChromiumCookieDatabase(file, { gcmV10: randomBytes(32) }, 'win32'));
    expect(result.cookies.map((cookie) => cookie.value)).toEqual([value(6)]);
    expect(result.undecryptable).toBe(1);
    expect(result.undecryptableHosts).toEqual(['locked.test']);
  });

  it('imports a partitioned row with a cross-site ancestor and counts one without it as invalid', async () => {
    const file = join(dir, 'Cookies');
    writeDatabase(file, 23, [
      { host: 'embed.test', name: 'chips', value: value(7), topFrameSite: 'https://example.com', crossSiteAncestor: 1 },
      { host: 'same.test', name: 'chips', value: value(8), topFrameSite: 'https://example.com', crossSiteAncestor: 0 },
      { host: 'odd.test', name: 'chips', value: value(9), topFrameSite: 'https://example.com:8443', crossSiteAncestor: 1 },
    ]);
    const result = await run(readChromiumCookieDatabase(file, linuxKeys, 'linux'));
    expect(result.cookies).toHaveLength(1);
    expect(result.cookies[0]).toMatchObject({ name: 'chips', value: value(7), partitionKey: 'https://example.com' });
    expect(result.undecryptable).toBe(2);
    expect(result.undecryptableHosts.sort()).toEqual(['odd.test', 'same.test']);
  });

  it('reads a schema without partition columns and makes rows without an expiry session cookies', async () => {
    const file = join(dir, 'Cookies');
    writeDatabase(file, 18, [{ host: 'old.test', name: 's', value: value(10), expiresUnix: 2_000_000_000, hasExpires: 0 }], false);
    const result = await run(readChromiumCookieDatabase(file, linuxKeys, 'linux'));
    expect(result.cookies[0]).toMatchObject({ value: value(10), expirationDate: undefined });
    expect(result.cookies[0]?.partitionKey).toBeUndefined();
  });

  it('fails with the v11 key error when only v11 rows exist and none decrypt', async () => {
    const file = join(dir, 'Cookies');
    writeDatabase(file, 23, [{ host: 'a.test', name: 'a', encrypted: cbc('v11', deriveChromiumKey(keyringSecret, 1), Buffer.from(value(11))) }]);
    const keys: ChromiumKeyMaterial = {
      cbcV10: linuxKeys.cbcV10,
      cbcEmpty: linuxKeys.cbcEmpty,
      cbcV11Error: new ChromiumKeyError({ reason: 'keychainUnavailable' }),
    };
    const error = await run(Effect.flip(readChromiumCookieDatabase(file, keys, 'linux')));
    expect(error).toMatchObject({ _tag: 'ChromiumKeyError', reason: 'keychainUnavailable' });
  });
});

describe('readChromiumCookies', () => {
  it.effect('reads through a private copy and fails with the keyring reason when only v11 rows exist', () =>
    Effect.gen(function* () {
      const file = join(dir, 'Cookies');
      writeDatabase(file, 23, [{ host: 'a.test', name: 'a', encrypted: cbc('v11', deriveChromiumKey(keyringSecret, 1), Buffer.from(value(12))) }]);
      const tempRoot = join(dir, 'import-tmp');
      const source = {
        cookieDatabasePath: file,
        keychainService: undefined,
        keychainAccount: undefined,
        linuxSecretApplication: 'chrome',
        localStatePath: undefined,
        platform: 'linux' as const,
      };
      const copyDatabase = (path: string) => copyCookieDatabase(path, { tempRoot });

      const ok = yield* readChromiumCookies(source, { copyDatabase, readLinuxSecret: async () => ({ ok: true, secret: keyringSecret }) });
      assert.deepEqual(
        ok.cookies.map((cookie) => cookie.value),
        [value(12)],
      );
      const error = yield* Effect.flip(
        readChromiumCookies(source, { copyDatabase, readLinuxSecret: async () => ({ ok: false, reason: 'keychainUnavailable' }) }),
      );
      assert.equal(error.reason, 'keychainUnavailable');
      assert.notInclude(error.message, value(12));
      assert.deepEqual(yield* Effect.promise(() => readdir(tempRoot)), []);
    }).pipe(Effect.provide(NodeServicesLayer)),
  );

  it.effect('maps a busy copy to browserRunning', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        readChromiumCookies(
          {
            cookieDatabasePath: join(dir, 'Cookies'),
            keychainService: undefined,
            keychainAccount: undefined,
            linuxSecretApplication: undefined,
            localStatePath: undefined,
            platform: 'linux',
          },
          {
            copyDatabase: async () => {
              throw new CookieDatabaseCopyError({ kind: 'busy', detail: 'EBUSY' });
            },
          },
        ),
      );
      assert.equal(error.reason, 'browserRunning');
    }).pipe(Effect.provide(NodeServicesLayer)),
  );
});
