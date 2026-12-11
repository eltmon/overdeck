// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/BrowserImport/FirefoxCookies.ts @ ea391565b00af800863f97d5ff8feb7e79215aff
//
// PAN-6045 adaptations (PRD §5.6 Firefox, D-17): t3code's SameSite and expiry rules are kept, over
// a private copy read with the repo SQLite driver. t3code read only `originAttributes = ''`;
// Overdeck also imports CHIPS cookies whose only attribute is `partitionKey=(scheme,host)` (raw or
// URL-encoded, as Firefox writes it), turning it into a Playwright `partitionKey` top-level site.
// Rows with any other origin attribute (containers, private browsing, first-party isolation) are
// counted as invalid instead of being dropped silently. Expiry values above 1e11 are milliseconds
// (newer schemas), whatever the schema version says. A copy refused on macOS maps to
// `needsFullDiskAccess`, a busy one to `browserRunning`.
import { Effect, Schema } from 'effect';

import { openDatabase } from '../../database/driver.js';
import { normalizeCookiePartitionSite } from './chromium-cookies.js';
import {
  CookieDatabaseCopyError,
  CookieDatabaseReadError,
  bareHost,
  cookieScope,
  copyCookieDatabase,
  type CookieDatabaseCopy,
  type CookieReadResult,
  type ImportedCookie,
} from './cookie-database.js';

export const FirefoxCookieReadReason = Schema.Literals(['needsFullDiskAccess', 'browserRunning', 'readFailed']);
export type FirefoxCookieReadReason = typeof FirefoxCookieReadReason.Type;

export class FirefoxCookieReadError extends Schema.TaggedErrorClass<FirefoxCookieReadError>()('FirefoxCookieReadError', {
  reason: FirefoxCookieReadReason,
  cookieDatabasePath: Schema.String,
}) {
  override get message(): string {
    return `Could not read Firefox cookies at ${this.cookieDatabasePath}: ${this.reason}.`;
  }
}

/** Unset and unknown SameSite values stay unspecified; mapping them to None would permit cross-site use. */
const SAMESITE_NONE = 0;
const SAMESITE_LAX = 1;
const SAMESITE_STRICT = 2;

/** Schemas 10–14 defaulted sameSite to Lax; rawSameSite preserves the declared value until migration. */
const FIREFOX_RAW_SAMESITE_FIRST_SCHEMA = 10;
const FIREFOX_RAW_SAMESITE_LAST_SCHEMA = 14;

const sameSiteFromColumn = (value: unknown, rawValue: unknown): ImportedCookie['sameSite'] => {
  // Schema 9 added the column with no default, so older rows carry NULL.
  if (typeof value !== 'number') return 'unspecified';
  if (value === SAMESITE_LAX && rawValue === SAMESITE_NONE) return 'unspecified';
  if (value === SAMESITE_NONE) return 'no_restriction';
  if (value === SAMESITE_LAX) return 'lax';
  if (value === SAMESITE_STRICT) return 'strict';
  return 'unspecified';
};

/** Newer schemas store milliseconds; 1e11 seconds is far past any real cookie lifetime. */
const MILLISECONDS_THRESHOLD = 1e11;

const expiryToSeconds = (expiry: number): number | undefined => {
  if (!Number.isFinite(expiry) || expiry <= 0) return undefined;
  return expiry > MILLISECONDS_THRESHOLD ? Math.floor(expiry / 1000) : expiry;
};

export type FirefoxPartitionRead =
  | { readonly status: 'unpartitioned' }
  | { readonly status: 'partitioned'; readonly topLevelSite: string }
  | { readonly status: 'unreadable' };

/**
 * Reads `originAttributes`: `''` is the default container; `^partitionKey=(https,example.com)`
 * (the value may be URL-encoded) is a CHIPS cookie; any other attribute cannot be imported.
 */
export function readFirefoxOriginAttributes(originAttributes: string): FirefoxPartitionRead {
  if (originAttributes === '') return { status: 'unpartitioned' };
  if (!originAttributes.startsWith('^')) return { status: 'unreadable' };
  const attributes = originAttributes.slice(1).split('&');
  if (attributes.length !== 1) return { status: 'unreadable' };
  const [key, raw] = attributes[0]!.split('=', 2);
  if (key !== 'partitionKey' || raw === undefined) return { status: 'unreadable' };
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return { status: 'unreadable' };
  }
  // `(scheme,host)` or `(scheme,host,f)` (the foreign-ancestor flag); a port cannot be a Playwright site.
  const match = /^\(([a-z]+),([^,()]+)(?:,f)?\)$/.exec(decoded);
  if (!match) return { status: 'unreadable' };
  const topLevelSite = normalizeCookiePartitionSite(`${match[1]}://${match[2]}`);
  return topLevelSite === null ? { status: 'unreadable' } : { status: 'partitioned', topLevelSite };
}

interface FirefoxRow {
  readonly host: string;
  readonly name: string;
  readonly value: string;
  readonly path: string;
  readonly expiry: unknown;
  readonly isSecure: unknown;
  readonly isHttpOnly: unknown;
  readonly sameSite: unknown;
  readonly rawSameSite: unknown;
  readonly originAttributes: string;
}

const isFirefoxRow = (row: unknown): row is FirefoxRow =>
  typeof row === 'object' &&
  row !== null &&
  'host' in row &&
  typeof row.host === 'string' &&
  'name' in row &&
  typeof row.name === 'string' &&
  'value' in row &&
  typeof row.value === 'string' &&
  'path' in row &&
  typeof row.path === 'string' &&
  'originAttributes' in row &&
  typeof row.originAttributes === 'string';

function readRows(copyPath: string): ReadonlyArray<FirefoxRow> {
  const database = openDatabase(copyPath);
  try {
    const version = database.prepare('pragma user_version').get() as { readonly user_version?: unknown } | undefined;
    const schemaVersion = Number(version?.user_version ?? 0);
    const hasRawSameSite = schemaVersion >= FIREFOX_RAW_SAMESITE_FIRST_SCHEMA && schemaVersion <= FIREFOX_RAW_SAMESITE_LAST_SCHEMA;
    return database
      .prepare(
        `select host, name, value, path, expiry, isSecure, isHttpOnly, sameSite,
                ${hasRawSameSite ? 'rawSameSite' : 'null as rawSameSite'}, originAttributes
           from moz_cookies`,
      )
      .all()
      .flatMap((row: unknown) => (isFirefoxRow(row) ? [row] : []));
  } finally {
    database.close();
  }
}

/** Converts the rows of a private copy; rows of other containers or unreadable partitions count as undecryptable. */
export const readFirefoxCookieDatabase = Effect.fn('FirefoxCookies.readFirefoxCookieDatabase')(function* (
  copyPath: string,
): Effect.fn.Return<CookieReadResult, CookieDatabaseReadError> {
  const rows = yield* Effect.try({ try: () => readRows(copyPath), catch: CookieDatabaseReadError.fromCause });
  const cookies: ImportedCookie[] = [];
  let undecryptable = 0;
  const undecryptableHosts = new Set<string>();
  for (const row of rows) {
    const partition = readFirefoxOriginAttributes(row.originAttributes);
    if (partition.status === 'unreadable') {
      undecryptable += 1;
      undecryptableHosts.add(bareHost(row.host));
      continue;
    }
    const secure = row.isSecure === 1;
    const scope = cookieScope(row.host, row.path, secure);
    cookies.push({
      url: scope.url,
      name: row.name,
      value: row.value,
      domain: scope.domain,
      path: row.path,
      secure,
      httpOnly: row.isHttpOnly === 1,
      expirationDate: expiryToSeconds(Number(row.expiry)),
      sameSite: sameSiteFromColumn(row.sameSite, row.rawSameSite),
      ...(partition.status === 'partitioned' ? { partitionKey: partition.topLevelSite } : {}),
    });
  }
  return { cookies, undecryptable, undecryptableHosts: [...undecryptableHosts] };
});

export interface FirefoxCookieDeps {
  readonly copyDatabase?: (source: string) => Promise<CookieDatabaseCopy>;
}

const copyFailureReason = (error: unknown, platform: NodeJS.Platform): FirefoxCookieReadReason => {
  if (!(error instanceof CookieDatabaseCopyError)) return 'readFailed';
  if (error.kind === 'accessDenied' && platform === 'darwin') return 'needsFullDiskAccess';
  if (error.kind === 'busy') return 'browserRunning';
  return 'readFailed';
};

/** Reads every importable cookie of one Firefox or Zen profile through a private copy. */
export const readFirefoxCookies = Effect.fn('FirefoxCookies.readFirefoxCookies')(function* (
  cookieDatabasePath: string,
  platform: NodeJS.Platform,
  deps: FirefoxCookieDeps = {},
): Effect.fn.Return<CookieReadResult, FirefoxCookieReadError> {
  const fail = (reason: FirefoxCookieReadReason) => new FirefoxCookieReadError({ reason, cookieDatabasePath });
  const copyDatabase = deps.copyDatabase ?? ((path: string) => copyCookieDatabase(path));
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({ try: () => copyDatabase(cookieDatabasePath), catch: (error) => fail(copyFailureReason(error, platform)) }),
    (copy) => readFirefoxCookieDatabase(copy.path).pipe(Effect.mapError(() => fail('readFailed'))),
    (copy) => Effect.promise(() => copy.dispose()),
  );
});
