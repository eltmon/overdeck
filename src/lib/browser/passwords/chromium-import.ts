// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser-passwords/browser-password-chromium-import.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046 (PRD WI-13, D-11, D-22): structure port. Orca reads through its own cookie-source,
// snapshot and key modules; Overdeck reads through P9's: the sources are
// `BROWSER_COOKIE_IMPORT_SOURCES` with the Chromium engine, the profile must be one
// `listSourceProfiles` lists (no path traversal), each of `Login Data` and `Login Data For Account`
// is copied privately with `copyCookieDatabase` (sidecars included) and read with the repo SQLite
// driver (one query per copy), the keys come from `resolveChromiumKeys`, and values are decrypted
// with `decryptChromiumValue(blob, keys, '', 0, platform)`: schema version 0 turns off the
// cookie-database host-hash strip, which `Login Data` does not have (H-6). This module is Effect
// because those readers are.
//
// Kept from Orca: only HTML-form rows (scheme 0) that are not "never save" rows and have a
// password; a federated sign-in has an empty password and is skipped; only `v10`/`v11` values are
// decrypted (Windows: `v10`) and every other value (app-bound `v20`, a value that fails) is counted
// undecryptable; identical (origin, username, password) rows across both files are kept once; a
// running browser does not block the read (a private copy), except a Windows exclusive lock
// (`busy` → `browserRunning`). Overdeck also skips rows whose origin is not http(s).
import { Effect, FileSystem, Schema } from 'effect';
import type { ChildProcessSpawner } from 'effect/unstable/process/ChildProcessSpawner';

import { openDatabase } from '../../database/driver.js';
import { decryptChromiumValue } from '../cookie-import/chromium-cookies.js';
import {
  ChromiumKeyFailure,
  resolveChromiumKeys,
  type ChromiumKeyDeps,
  type ChromiumKeyMaterial,
} from '../cookie-import/chromium-keys.js';
import {
  copyCookieDatabase,
  CookieDatabaseCopyError,
  type CookieDatabaseCopy,
} from '../cookie-import/cookie-database.js';
import {
  listSourceProfiles,
  type BrowserCookieImportPathContext,
  type BrowserCookieImportSourceDefinition,
} from '../cookie-import/sources.js';
import type { BrowserPasswordImportRow } from './import-merge.js';
import { toBrowserPasswordOrigin } from './origin.js';

/** The local and the account (Google-synced) password stores; a profile may have either or both. */
export const LOGIN_DATABASE_FILES = ['Login Data', 'Login Data For Account'] as const;

// Chrome stores times as microseconds since 1601-01-01 UTC.
const CHROME_EPOCH_OFFSET_MS = 11_644_473_600_000;

// PasswordForm::Scheme::kHtml; the others are HTTP auth and Android credentials.
const HTML_FORM_SCHEME = 0;

export const ChromiumPasswordImportFailure = Schema.Literals([
  ...ChromiumKeyFailure.literals,
  'browserRunning',
  'noLogins',
  'unknownSource',
  'unknownProfile',
]);
export type ChromiumPasswordImportFailure = typeof ChromiumPasswordImportFailure.Type;

/** Why the import read failed. Carries no row data, path or value. */
export class ChromiumPasswordImportError extends Schema.TaggedErrorClass<ChromiumPasswordImportError>()(
  'ChromiumPasswordImportError',
  { reason: ChromiumPasswordImportFailure },
) {
  override get message(): string {
    return `Could not read saved passwords (${this.reason})`;
  }
}

export interface ChromiumPasswordImportResult {
  readonly rows: BrowserPasswordImportRow[];
  readonly undecryptable: number;
}

export interface ChromiumPasswordImportDeps extends ChromiumKeyDeps {
  readonly copyDatabase?: (source: string) => Promise<CookieDatabaseCopy>;
}

export interface RawLogin {
  readonly originUrl: string;
  readonly username: string;
  readonly encryptedPassword: Buffer;
  readonly createdAt: number | undefined;
}

const fail = (reason: ChromiumPasswordImportFailure) => new ChromiumPasswordImportError({ reason });

/** Reads the usable login rows of a private copy of a `Login Data` file. Throws on a file that is not one. */
export function readLoginRows(databasePath: string): RawLogin[] {
  const database = openDatabase(databasePath);
  try {
    const columns = new Set(
      database
        .prepare('pragma table_info(logins)')
        .all()
        .flatMap((column) => (typeof column.name === 'string' ? [column.name] : [])),
    );
    const has = (name: string): boolean => columns.has(name);
    if (!has('origin_url') || !has('username_value') || !has('password_value')) {
      throw new Error('logins table is missing required columns');
    }
    const select = [
      'origin_url',
      'username_value',
      'password_value',
      has('blacklisted_by_user') ? 'blacklisted_by_user' : '0 AS blacklisted_by_user',
      has('scheme') ? 'scheme' : `${HTML_FORM_SCHEME} AS scheme`,
      // Milliseconds since the Unix epoch, computed in SQL so the 64-bit Chrome time never reaches JS.
      has('date_created') ? `date_created / 1000 - ${CHROME_EPOCH_OFFSET_MS} AS created_ms` : '0 AS created_ms',
    ].join(', ');
    const logins: RawLogin[] = [];
    for (const row of database.prepare(`SELECT ${select} FROM logins`).all()) {
      const record = row as Record<string, unknown>;
      // "Never save" rows carry no password; non-HTML schemes are not web form logins.
      if (Number(record.blacklisted_by_user) !== 0 || Number(record.scheme) !== HTML_FORM_SCHEME) continue;
      const originUrl = record.origin_url;
      const password = record.password_value;
      if (typeof originUrl !== 'string' || !(password instanceof Uint8Array)) continue;
      // An empty blob is a federated (e.g. Google sign-in) credential: there is no password.
      if (password.length === 0) continue;
      if (toBrowserPasswordOrigin(originUrl) === null) continue;
      const createdMs = Number(record.created_ms);
      logins.push({
        originUrl,
        username: typeof record.username_value === 'string' ? record.username_value : '',
        encryptedPassword: Buffer.from(password),
        createdAt: Number.isFinite(createdMs) && createdMs > 0 ? createdMs : undefined,
      });
    }
    return logins;
  } finally {
    database.close();
  }
}

const versionOf = (value: Buffer) => value.subarray(0, 3).toString('latin1');

const decryptable = (value: Buffer, platform: NodeJS.Platform): boolean => {
  const version = versionOf(value);
  return platform === 'win32' ? version === 'v10' : version === 'v10' || version === 'v11';
};

/** Never attempts v20 (app-bound) values; those, and any value that fails to decrypt, are counted. */
export function decryptLogins(
  logins: readonly RawLogin[],
  keys: ChromiumKeyMaterial | null,
  platform: NodeJS.Platform,
): ChromiumPasswordImportResult {
  const rows: BrowserPasswordImportRow[] = [];
  const seen = new Set<string>();
  let undecryptable = 0;
  for (const login of logins) {
    const password =
      keys && decryptable(login.encryptedPassword, platform)
        ? decryptChromiumValue(login.encryptedPassword, keys, '', 0, platform)
        : null;
    if (!password) {
      undecryptable += 1;
      continue;
    }
    // Both login databases often hold the same login; keep one copy.
    const identity = JSON.stringify([login.originUrl, login.username, password]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    rows.push({
      origin: login.originUrl,
      username: login.username,
      password,
      ...(login.createdAt === undefined ? {} : { createdAt: login.createdAt }),
    });
  }
  return { rows, undecryptable };
}

const fileExists = Effect.fnUntraced(function* (path: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.stat(path).pipe(
    Effect.map((info) => info.type === 'File'),
    Effect.orElseSucceed(() => false),
  );
});

/** The `Login Data*` files of a profile directory that exist. */
export const loginDatabasesOf = Effect.fnUntraced(function* (
  definition: BrowserCookieImportSourceDefinition,
  context: BrowserCookieImportPathContext,
  profileDirectory: string,
) {
  const root = definition.userDataDirectory(context);
  if (root === undefined) return [] as string[];
  const profilePath = context.path.isAbsolute(profileDirectory)
    ? profileDirectory
    : context.path.join(root, profileDirectory);
  const found: string[] = [];
  for (const file of LOGIN_DATABASE_FILES) {
    const path = context.path.join(profilePath, file);
    if (yield* fileExists(path)) found.push(path);
  }
  return found;
});

/** Chromium-family sources on this platform, each with its profiles that have saved logins. */
export const listChromiumPasswordSources = Effect.fn('ChromiumPasswords.listSources')(function* (
  sources: ReadonlyArray<BrowserCookieImportSourceDefinition>,
  context: BrowserCookieImportPathContext,
) {
  const listed: { sourceId: string; name: string; profiles: { directory: string; name: string }[] }[] = [];
  for (const definition of sources) {
    if (definition.engine !== 'chromium' || !definition.platforms.includes(context.platform)) continue;
    const profiles: { directory: string; name: string }[] = [];
    for (const profile of yield* listSourceProfiles(definition, context)) {
      if ((yield* loginDatabasesOf(definition, context, profile.directory)).length > 0) {
        profiles.push({ directory: profile.directory, name: profile.name });
      }
    }
    if (profiles.length > 0) listed.push({ sourceId: definition.id, name: definition.name, profiles });
  }
  return listed;
});

const copyFailure = (error: unknown): ChromiumPasswordImportError =>
  fail(error instanceof CookieDatabaseCopyError && error.kind === 'busy' ? 'browserRunning' : 'readFailed');

/** Reads every saved login of one listed Chromium-family profile: private copies, key, decrypt. */
export const readChromiumPasswords = Effect.fn('ChromiumPasswords.read')(function* (
  input: {
    readonly definition: BrowserCookieImportSourceDefinition;
    readonly context: BrowserCookieImportPathContext;
    readonly profileDirectory: string;
  },
  deps: ChromiumPasswordImportDeps = {},
): Effect.fn.Return<
  ChromiumPasswordImportResult,
  ChromiumPasswordImportError,
  FileSystem.FileSystem | ChildProcessSpawner
> {
  const { definition, context, profileDirectory } = input;
  if (definition.engine !== 'chromium' || !definition.platforms.includes(context.platform)) {
    return yield* fail('unknownSource');
  }
  const profiles = yield* listSourceProfiles(definition, context);
  if (!profiles.some((profile) => profile.directory === profileDirectory)) return yield* fail('unknownProfile');
  const files = yield* loginDatabasesOf(definition, context, profileDirectory);
  if (files.length === 0) return yield* fail('noLogins');

  const copyDatabase = deps.copyDatabase ?? ((path: string) => copyCookieDatabase(path));
  const logins: RawLogin[] = [];
  for (const file of files) {
    const read = yield* Effect.acquireUseRelease(
      Effect.tryPromise({ try: () => copyDatabase(file), catch: copyFailure }),
      (copy) => Effect.try({ try: () => readLoginRows(copy.path), catch: () => fail('readFailed') }),
      (copy) => Effect.promise(() => copy.dispose()),
    );
    logins.push(...read);
  }
  if (logins.length === 0) return yield* fail('noLogins');

  const keyNeeded = logins.some((login) => decryptable(login.encryptedPassword, context.platform));
  const root = definition.userDataDirectory(context);
  const keys = keyNeeded
    ? yield* resolveChromiumKeys(
        {
          platform: context.platform,
          keychainService: definition.keychainService,
          keychainAccount: definition.keychainAccount,
          linuxSecretApplication: definition.linuxSecretApplication,
          localStatePath: root === undefined ? undefined : context.path.join(root, 'Local State'),
        },
        deps,
      ).pipe(Effect.mapError((error) => fail(error.reason)))
    : null;
  const result = decryptLogins(logins, keys, context.platform);
  // P9's rule: when the keyring secret is the only thing in the way, say so instead of "0 imported".
  const v11Blocked =
    result.rows.length === 0 &&
    keys?.cbcV11Error !== undefined &&
    logins.some((login) => versionOf(login.encryptedPassword) === 'v11');
  if (v11Blocked && keys?.cbcV11Error) return yield* fail(keys.cbcV11Error.reason);
  return result;
});
