import { createCipheriv } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { layer as NodeServicesLayer } from '@effect/platform-node/NodeServices';
import { Effect, Exit, Path } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../../database/driver.js';
import { deriveChromiumKey } from '../../cookie-import/chromium-keys.js';
import { CookieDatabaseCopyError, copyCookieDatabase } from '../../cookie-import/cookie-database.js';
import type {
  BrowserCookieImportPathContext,
  BrowserCookieImportSourceDefinition,
} from '../../cookie-import/sources.js';
import {
  ChromiumPasswordImportError,
  listChromiumPasswordSources,
  readChromiumPasswords,
  type ChromiumPasswordImportDeps,
} from '../chromium-import.js';

// PAN-6046 (PRD WI-13, NFR-5): Login Data fixtures are built at runtime in a temp directory with
// the repo SQLite driver and encrypted with a known Linux v10 key; no real browser data is read.

const pw = (n: number) => ['fixture', 'login', String(n)].join('-');
const V10_KEY = deriveChromiumKey('peanuts', 1);
const CBC_IV = Buffer.alloc(16, 0x20);
const v10 = (plain: string) => {
  const cipher = createCipheriv('aes-128-cbc', V10_KEY, CBC_IV);
  return Buffer.concat([Buffer.from('v10'), cipher.update(plain, 'utf8'), cipher.final()]);
};

interface LoginRow {
  readonly origin: string;
  readonly username: string;
  readonly password: Buffer;
  readonly blacklisted?: number;
  readonly scheme?: number;
}

let dir: string;
let root: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pan-6046-chromium-'));
  root = join(dir, 'google-chrome');
  await mkdir(join(root, 'Default'), { recursive: true });
  await writeFile(
    join(root, 'Local State'),
    JSON.stringify({ profile: { info_cache: { Default: { name: 'Person 1' } } } }),
  );
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function writeLoginData(file: string, rows: ReadonlyArray<LoginRow>) {
  const database = openDatabase(join(root, 'Default', file));
  database.exec(
    `create table logins (origin_url text, username_value text, password_value blob, blacklisted_by_user integer,
      scheme integer, date_created integer)`,
  );
  const insert = database.prepare('insert into logins values (?, ?, ?, ?, ?, ?)');
  for (const row of rows) {
    // 2026-01-01T00:00:00Z in Chrome microseconds.
    const created = (1_767_225_600_000 + 11_644_473_600_000) * 1000;
    insert.run(row.origin, row.username, row.password, row.blacklisted ?? 0, row.scheme ?? 0, created);
  }
  database.close();
}

const DEFINITION: BrowserCookieImportSourceDefinition = {
  id: 'chrome',
  name: 'Google Chrome',
  engine: 'chromium',
  platforms: ['linux'],
  userDataDirectory: () => root,
};

const run = <A, E, R>(build: (context: BrowserCookieImportPathContext) => Effect.Effect<A, E, R>) =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      return yield* build({
        path,
        platform: 'linux',
        home: dir,
        linuxConfigHome: dir,
        linuxChromeConfigHome: dir,
        appData: undefined,
        localAppData: undefined,
      });
    }).pipe(Effect.provide(NodeServicesLayer)) as Effect.Effect<A, E, never>,
  );

const deps = (): ChromiumPasswordImportDeps => ({
  copyDatabase: (source) => copyCookieDatabase(source, { tempRoot: join(dir, 'tmp') }),
});

const read = (profileDirectory = 'Default', withDeps: ChromiumPasswordImportDeps = deps()) =>
  run((context) => readChromiumPasswords({ definition: DEFINITION, context, profileDirectory }, withDeps));

const failureReason = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? (exit.cause.reasons[0] as { error?: ChromiumPasswordImportError } | undefined)?.error?.reason
    : null;

describe('readChromiumPasswords', () => {
  it('decrypts a v10 row with its origin, username, password and creation time', async () => {
    writeLoginData('Login Data', [{ origin: 'https://a.test/login', username: 'ada', password: v10(pw(1)) }]);
    const exit = await read();
    expect(exit).toEqual(
      Exit.succeed({
        rows: [{ origin: 'https://a.test/login', username: 'ada', password: pw(1), createdAt: 1_767_225_600_000 }],
        undecryptable: 0,
      }),
    );
  });

  it('counts a v20 row undecryptable and skips blacklisted, federated, non-HTML and non-web rows', async () => {
    writeLoginData('Login Data', [
      { origin: 'https://a.test', username: 'ada', password: v10(pw(1)) },
      { origin: 'https://b.test', username: 'bob', password: Buffer.concat([Buffer.from('v20'), Buffer.alloc(40, 1)]) },
      { origin: 'https://c.test', username: 'cy', password: v10(pw(3)), blacklisted: 1 },
      { origin: 'https://d.test', username: 'di', password: Buffer.alloc(0) },
      { origin: 'https://e.test', username: 'ed', password: v10(pw(5)), scheme: 1 },
      { origin: 'android://hash@com.example/', username: 'fi', password: v10(pw(6)) },
    ]);
    const exit = await read();
    expect(Exit.isSuccess(exit) && exit.value).toEqual({
      rows: [expect.objectContaining({ origin: 'https://a.test', username: 'ada', password: pw(1) })],
      undecryptable: 1,
    });
  });

  it('keeps a login found in both Login Data files once', async () => {
    const row = { origin: 'https://a.test', username: 'ada', password: v10(pw(1)) };
    writeLoginData('Login Data', [row]);
    writeLoginData('Login Data For Account', [
      { ...row, password: v10(pw(1)) },
      { origin: 'https://b.test', username: 'b', password: v10(pw(2)) },
    ]);
    const exit = await read();
    expect(Exit.isSuccess(exit) && exit.value.rows.map((r) => r.origin)).toEqual(['https://a.test', 'https://b.test']);
  });

  it('fails with browserRunning when the copy is busy', async () => {
    writeLoginData('Login Data', [{ origin: 'https://a.test', username: 'ada', password: v10(pw(1)) }]);
    const busy: ChromiumPasswordImportDeps = {
      copyDatabase: () => Promise.reject(new CookieDatabaseCopyError({ kind: 'busy', detail: 'EBUSY' })),
    };
    expect(failureReason(await read('Default', busy))).toBe('browserRunning');
  });

  it('fails with noLogins without a Login Data file, and unknownProfile for an unlisted directory', async () => {
    expect(failureReason(await read())).toBe('noLogins');
    expect(failureReason(await read('../Default'))).toBe('unknownProfile');
  });

  it('lists only Chromium sources with a profile that has saved logins', async () => {
    writeLoginData('Login Data', [{ origin: 'https://a.test', username: 'ada', password: v10(pw(1)) }]);
    const firefox: BrowserCookieImportSourceDefinition = { ...DEFINITION, id: 'firefox', engine: 'firefox' };
    const exit = await run((context) => listChromiumPasswordSources([DEFINITION, firefox], context));
    expect(exit).toEqual(
      Exit.succeed([
        { sourceId: 'chrome', name: 'Google Chrome', profiles: [{ directory: 'Default', name: 'Person 1' }] },
      ]),
    );
  });
});
