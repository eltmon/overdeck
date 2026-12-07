// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/BrowserImport/ChromiumCookies.ts @ ea391565b00af800863f97d5ff8feb7e79215aff
// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/cookies/sources/browser-cookie-source-partition.ts @ 6d07da27398c72f494245f6acc335f596c0feaf9
//
// PAN-6045 adaptations (PRD §5.6, D-17): the decryption (`decryptChromiumValue`), host-hash
// stripping and expiry conversion are t3code's. The database is a private copy
// (`copyCookieDatabase`) read with the repo SQLite driver instead of `VACUUM INTO` + SqlClient.
// Optional columns are read only when `pragma table_info(cookies)` lists them; `has_expires = 0`
// or `is_persistent = 0` makes a session cookie. t3code skipped every partitioned row; Overdeck
// keeps them through Orca's `readChromiumRowPartition`: a row whose top-frame site has a
// cross-site ancestor imports with `partitionKey` (Playwright writes that bit as true), and any
// other partitioned or unreadable row is counted as undecryptable. A failed copy of a busy file
// maps to `browserRunning`. Errors carry a reason and path only, never a value or key.
import { createDecipheriv, createHash } from 'node:crypto';
import { Effect, FileSystem, Schema } from 'effect';
import { ChildProcessSpawner } from 'effect/unstable/process/ChildProcessSpawner';

import { openDatabase, type SqliteDatabase } from '../../database/driver.js';
import { ChromiumKeyError, ChromiumKeyFailure, resolveChromiumKeys, type ChromiumKeyDeps, type ChromiumKeyMaterial } from './chromium-keys.js';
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

/** OSCrypt's CBC mode uses a fixed IV of 16 spaces rather than a per-record one. */
const AES_CBC_IV = Buffer.alloc(16, 0x20);
const AES_GCM_NONCE_LENGTH = 12;
const AES_GCM_TAG_LENGTH = 16;

export const ChromiumCookieReadReason = Schema.Literals([...ChromiumKeyFailure.literals, 'browserRunning']);
export type ChromiumCookieReadReason = typeof ChromiumCookieReadReason.Type;

export class ChromiumCookieReadError extends Schema.TaggedErrorClass<ChromiumCookieReadError>()('ChromiumCookieReadError', {
  reason: ChromiumCookieReadReason,
  cookieDatabasePath: Schema.String,
}) {
  override get message(): string {
    return `Could not read Chromium cookies at ${this.cookieDatabasePath}: ${this.reason}.`;
  }
}

/** Preserve unspecified SameSite; guessing no_restriction would widen cookie scope. */
const sameSiteFromColumn = (value: number): ImportedCookie['sameSite'] => {
  if (value === 0) return 'no_restriction';
  if (value === 1) return 'lax';
  if (value === 2) return 'strict';
  return 'unspecified';
};

/** Microseconds are divided in SQL: node:sqlite refuses integers beyond JavaScript's safe range. */
const WEBKIT_EPOCH_OFFSET_SECONDS = 11_644_473_600;
const toUnixSeconds = (webkitSeconds: number): number | undefined =>
  webkitSeconds <= 0 ? undefined : webkitSeconds - WEBKIT_EPOCH_OFFSET_SECONDS;

/** Chromium 127+ (cookie schema 24) prefixes plaintext with SHA-256(host_key) to bind its domain. */
const stripDomainBinding = (plaintext: Buffer, domain: string, schemaVersion: number): Buffer | null => {
  if (schemaVersion < 24) return plaintext;
  const domainHash = createHash('sha256').update(domain).digest();
  return plaintext.length >= 32 && plaintext.subarray(0, 32).equals(domainHash) ? plaintext.subarray(32) : null;
};

const decryptCbc = (payload: Buffer, key: Buffer, domain: string, schemaVersion: number): string | null => {
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, AES_CBC_IV);
    decipher.setAutoPadding(true);
    const plaintext = Buffer.concat([decipher.update(payload), decipher.final()]);
    return stripDomainBinding(plaintext, domain, schemaVersion)?.toString('utf8') ?? null;
  } catch {
    return null;
  }
};

const decryptGcm = (payload: Buffer, key: Buffer, domain: string, schemaVersion: number): string | null => {
  if (payload.length < AES_GCM_NONCE_LENGTH + AES_GCM_TAG_LENGTH) return null;
  try {
    const nonce = payload.subarray(0, AES_GCM_NONCE_LENGTH);
    const ciphertext = payload.subarray(AES_GCM_NONCE_LENGTH, -AES_GCM_TAG_LENGTH);
    const tag = payload.subarray(-AES_GCM_TAG_LENGTH);
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return stripDomainBinding(plaintext, domain, schemaVersion)?.toString('utf8') ?? null;
  } catch {
    return null;
  }
};

/** Decrypts one `encrypted_value` by its version prefix; null when it cannot be decrypted. */
export function decryptChromiumValue(
  encrypted: Uint8Array,
  keys: ChromiumKeyMaterial,
  domain: string,
  schemaVersion = 23,
  platform: NodeJS.Platform = 'linux',
): string | null {
  const buffer = Buffer.from(encrypted);
  if (buffer.length === 0) return '';
  const prefix = buffer.subarray(0, 3).toString('latin1');
  const payload = buffer.subarray(3);

  // Windows v10 uses AES-256-GCM; app-bound v20 records have no key here.
  if (platform === 'win32') {
    return prefix === 'v10' && keys.gcmV10 ? decryptGcm(payload, keys.gcmV10, domain, schemaVersion) : null;
  }

  // Retry the empty-passphrase key used by some Linux clients (crbug.com/1195256).
  if (prefix === 'v10' || prefix === 'v11') {
    const key = prefix === 'v10' ? keys.cbcV10 : keys.cbcV11;
    const primary = key ? decryptCbc(payload, key, domain, schemaVersion) : null;
    return primary ?? (keys.cbcEmpty ? decryptCbc(payload, keys.cbcEmpty, domain, schemaVersion) : null);
  }
  if (platform === 'darwin' || platform === 'linux') {
    return stripDomainBinding(buffer, domain, schemaVersion)?.toString('utf8') ?? null;
  }
  return null;
}

/** Orca: a partitioned Chromium cookie needs a schemeful top-level site and the cross-site-ancestor bit. */
export type SourcePartitionRead =
  | { readonly status: 'unpartitioned' }
  | { readonly status: 'partitioned'; readonly topLevelSite: string; readonly hasCrossSiteAncestor: boolean }
  | { readonly status: 'unreadable' };

const UNPARTITIONED: SourcePartitionRead = { status: 'unpartitioned' };
const UNREADABLE: SourcePartitionRead = { status: 'unreadable' };

function readSqliteFlag(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'bigint') return raw === 0n ? false : raw === 1n ? true : null;
  if (typeof raw === 'number') return raw === 0 ? false : raw === 1 ? true : null;
  return null;
}

/** `https://example.com` for a bare http(s) origin; null for anything else. */
export function normalizeCookiePartitionSite(raw: string): string | null {
  const site = URL.parse(raw);
  if (
    site === null ||
    (site.protocol !== 'http:' && site.protocol !== 'https:') ||
    !site.hostname ||
    site.username ||
    site.password ||
    site.port ||
    site.pathname !== '/' ||
    site.search ||
    site.hash
  ) {
    return null;
  }
  return site.origin;
}

export function readChromiumRowPartition(row: Record<string, unknown>, columns: ReadonlySet<string>): SourcePartitionRead {
  // Schemas without this column predate partitioned cookies.
  if (!columns.has('top_frame_site_key')) return UNPARTITIONED;
  const rawSite = row.top_frame_site_key;
  if (rawSite === '' || rawSite === null) return UNPARTITIONED;
  if (typeof rawSite !== 'string') return UNREADABLE;
  const topLevelSite = normalizeCookiePartitionSite(rawSite);
  if (!topLevelSite || !columns.has('has_cross_site_ancestor')) return UNREADABLE;
  const hasCrossSiteAncestor = readSqliteFlag(row.has_cross_site_ancestor);
  if (hasCrossSiteAncestor === null) return UNREADABLE;
  return { status: 'partitioned', topLevelSite, hasCrossSiteAncestor };
}

const OPTIONAL_COLUMNS = ['samesite', 'has_expires', 'is_persistent', 'top_frame_site_key', 'has_cross_site_ancestor'] as const;

interface CookieRow {
  readonly host_key: string;
  readonly name: string;
  readonly value: string;
  readonly encrypted_value: Uint8Array;
  readonly path: string;
  readonly expires_seconds: number;
  readonly is_secure: number;
  readonly is_httponly: number;
  readonly samesite?: number;
  readonly has_expires?: number;
  readonly is_persistent?: number;
  readonly [column: string]: unknown;
}

const isCookieRow = (row: unknown): row is CookieRow =>
  typeof row === 'object' &&
  row !== null &&
  'host_key' in row &&
  typeof row.host_key === 'string' &&
  'name' in row &&
  typeof row.name === 'string' &&
  'value' in row &&
  typeof row.value === 'string' &&
  'encrypted_value' in row &&
  row.encrypted_value instanceof Uint8Array &&
  'path' in row &&
  typeof row.path === 'string';

interface CookieTable {
  readonly rows: ReadonlyArray<CookieRow>;
  readonly columns: ReadonlySet<string>;
  readonly schemaVersion: number;
}

function readCookieTable(database: SqliteDatabase): CookieTable {
  // Chromium razes a damaged jar to a file with no tables and rebuilds it on its next write.
  const table = database.prepare("select 1 from sqlite_master where type = 'table' and name = 'cookies'").get();
  if (table === undefined) return { rows: [], columns: new Set(), schemaVersion: 0 };
  const meta = database.prepare("select value from meta where key = 'version' limit 1").get() as { readonly value?: unknown } | undefined;
  const schemaVersion = Number(meta?.value ?? 0);
  const columns = new Set(
    database
      .prepare('pragma table_info(cookies)')
      .all()
      .flatMap((column) => (typeof column.name === 'string' ? [column.name] : [])),
  );
  const optional = OPTIONAL_COLUMNS.filter((column) => columns.has(column));
  const select = [
    'host_key',
    'name',
    'value',
    'encrypted_value',
    'path',
    'expires_utc / 1000000 as expires_seconds',
    'is_secure',
    'is_httponly',
    ...optional,
  ].join(', ');
  const rows = database
    .prepare(`select ${select} from cookies`)
    .all()
    .flatMap((row: unknown) => (isCookieRow(row) ? [row] : []));
  return { rows, columns, schemaVersion: Number.isInteger(schemaVersion) ? schemaVersion : 0 };
}

/** Decrypts and converts the rows of a private copy. Fails with the v11 key error when it is the only thing in the way. */
export const readChromiumCookieDatabase = Effect.fn('ChromiumCookies.readChromiumCookieDatabase')(function* (
  copyPath: string,
  keys: ChromiumKeyMaterial,
  platform: NodeJS.Platform,
): Effect.fn.Return<CookieReadResult, ChromiumKeyError | CookieDatabaseReadError> {
  const table = yield* Effect.try({
    try: () => {
      const database = openDatabase(copyPath);
      try {
        return readCookieTable(database);
      } finally {
        database.close();
      }
    },
    catch: CookieDatabaseReadError.fromCause,
  });

  const cookies: ImportedCookie[] = [];
  let undecryptable = 0;
  const undecryptableHosts = new Set<string>();
  const skip = (row: CookieRow) => {
    undecryptable += 1;
    undecryptableHosts.add(bareHost(row.host_key));
  };
  for (const row of table.rows) {
    const partition = readChromiumRowPartition(row, table.columns);
    // Playwright can only write a partitioned cookie with a cross-site ancestor (D-17).
    if (partition.status === 'unreadable' || (partition.status === 'partitioned' && !partition.hasCrossSiteAncestor)) {
      skip(row);
      continue;
    }
    const value =
      row.encrypted_value.length === 0
        ? row.value
        : decryptChromiumValue(row.encrypted_value, keys, row.host_key, table.schemaVersion, platform);
    if (value === null) {
      skip(row);
      continue;
    }
    const secure = row.is_secure === 1;
    const scope = cookieScope(row.host_key, row.path, secure);
    const session = row.has_expires === 0 || row.is_persistent === 0;
    cookies.push({
      url: scope.url,
      name: row.name,
      value,
      domain: scope.domain,
      path: row.path,
      secure,
      httpOnly: row.is_httponly === 1,
      expirationDate: session ? undefined : toUnixSeconds(Number(row.expires_seconds)),
      sameSite: sameSiteFromColumn(typeof row.samesite === 'number' ? row.samesite : -1),
      ...(partition.status === 'partitioned' ? { partitionKey: partition.topLevelSite } : {}),
    });
  }
  const v11Blocked =
    cookies.length === 0 &&
    keys.cbcV11Error !== undefined &&
    table.rows.some((row) => Buffer.from(row.encrypted_value.subarray(0, 3)).toString('latin1') === 'v11');
  if (v11Blocked && keys.cbcV11Error) return yield* keys.cbcV11Error;
  return { cookies, undecryptable, undecryptableHosts: [...undecryptableHosts] };
});

export interface ChromiumCookieSource {
  readonly cookieDatabasePath: string;
  readonly keychainService: string | undefined;
  readonly keychainAccount: string | undefined;
  readonly linuxSecretApplication: string | undefined;
  /** The source's `Local State` (Windows key). */
  readonly localStatePath: string | undefined;
  readonly platform: NodeJS.Platform;
}

export interface ChromiumCookieDeps extends ChromiumKeyDeps {
  readonly copyDatabase?: (source: string) => Promise<CookieDatabaseCopy>;
}

const copyFailureReason = (error: unknown): ChromiumCookieReadReason =>
  error instanceof CookieDatabaseCopyError && error.kind === 'busy' ? 'browserRunning' : 'readFailed';

/** Reads every importable cookie of one Chromium profile: key, private copy, decrypt, dispose. */
export const readChromiumCookies = Effect.fn('ChromiumCookies.readChromiumCookies')(function* (
  source: ChromiumCookieSource,
  deps: ChromiumCookieDeps = {},
): Effect.fn.Return<CookieReadResult, ChromiumCookieReadError, FileSystem.FileSystem | ChildProcessSpawner> {
  const fail = (reason: ChromiumCookieReadReason) =>
    new ChromiumCookieReadError({ reason, cookieDatabasePath: source.cookieDatabasePath });
  const keys = yield* resolveChromiumKeys(
    {
      platform: source.platform,
      keychainService: source.keychainService,
      keychainAccount: source.keychainAccount,
      linuxSecretApplication: source.linuxSecretApplication,
      localStatePath: source.localStatePath,
    },
    deps,
  ).pipe(Effect.mapError((error) => fail(error.reason)));
  const copyDatabase = deps.copyDatabase ?? ((path: string) => copyCookieDatabase(path));
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({ try: () => copyDatabase(source.cookieDatabasePath), catch: (error) => fail(copyFailureReason(error)) }),
    (copy) =>
      readChromiumCookieDatabase(copy.path, keys, source.platform).pipe(
        Effect.mapError((error) => fail(error instanceof ChromiumKeyError ? error.reason : 'readFailed')),
      ),
    (copy) => Effect.promise(() => copy.dispose()),
  );
});
