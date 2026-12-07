// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/BrowserImport/SafariCookies.ts @ ea391565b00af800863f97d5ff8feb7e79215aff
// upstream: apps/desktop/src/preview/BrowserImport/SafariPermission.ts @ ea391565b00af800863f97d5ff8feb7e79215aff
//
// PAN-6045 adaptations (PRD §5.6 Safari): t3code's `Cookies.binarycookies` parser is kept. Safari
// never persists session cookies, so every record's expiry is converted from the 2001 epoch
// (t3code treated 0 as a session cookie); the import plan drops expired cookies. Records without
// a domain or name are counted as undecryptable instead of being dropped silently, and the reader
// returns a `CookieReadResult`. The jar is a plain file, never opened as a database, so it is read
// in place (NFR-2 concerns SQLite's `-shm` files only). `safariAccessDenied` (SafariPermission.ts's
// check, used for the Full Disk Access step) opens the jar for reading and treats EPERM and EACCES
// as denied; the file reads are injectable `fs/promises` calls.
import { open, readFile } from 'node:fs/promises';
import { Effect, Schema } from 'effect';

import { bareHost, cookieScope, type CookieReadResult, type ImportedCookie } from './cookie-database.js';

/** Safari's timestamps count seconds from 2001-01-01, not the UNIX epoch. */
const APPLE_EPOCH_OFFSET_SECONDS = 978_307_200;

const COOKIE_PAGE_HEADER_SIZE = 12;
const COOKIE_RECORD_HEADER_SIZE = 56;

const FLAG_SECURE = 0x1;
const FLAG_HTTP_ONLY = 0x4;

export const SafariCookieReadFailure = Schema.Literals(['needsFullDiskAccess', 'readFailed']);
export type SafariCookieReadFailure = typeof SafariCookieReadFailure.Type;

export class SafariCookieReadError extends Schema.TaggedErrorClass<SafariCookieReadError>()('SafariCookieReadError', {
  reason: SafariCookieReadFailure,
  cookieDatabasePath: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return this.cookieDatabasePath === undefined
      ? `Could not read Safari cookies: ${this.reason}.`
      : `Could not read Safari cookies at ${this.cookieDatabasePath}: ${this.reason}.`;
  }
}

function readCString(buffer: Buffer, start: number): string {
  const end = buffer.indexOf(0, start);
  return buffer.toString('utf8', start, end === -1 ? buffer.length : end);
}

const malformed = () => new SafariCookieReadError({ reason: 'readFailed' });

/** Parses a `Cookies.binarycookies` jar; throws `SafariCookieReadError` (readFailed) on malformed or truncated data. */
export function parseBinaryCookies(buffer: Buffer): CookieReadResult {
  if (buffer.length < 8 || buffer.toString('latin1', 0, 4) !== 'cook') throw malformed();

  const pageCount = buffer.readUInt32BE(4);
  // Buffer.subarray silently clamps invalid bounds, so reject truncated pages and overlapping records.
  if (8 + pageCount * 4 > buffer.length) throw malformed();
  const pageSizes: number[] = [];
  for (let index = 0; index < pageCount; index += 1) pageSizes.push(buffer.readUInt32BE(8 + index * 4));

  const cookies: ImportedCookie[] = [];
  let undecryptable = 0;
  const undecryptableHosts = new Set<string>();
  let pageStart = 8 + pageCount * 4;

  for (const pageSize of pageSizes) {
    if (pageSize < COOKIE_PAGE_HEADER_SIZE || pageStart + pageSize > buffer.length) throw malformed();
    const page = buffer.subarray(pageStart, pageStart + pageSize);
    pageStart += pageSize;

    // Page bodies switch to little-endian after the big-endian header.
    const cookieCount = page.readUInt32LE(4);
    const offsetTableEnd = COOKIE_PAGE_HEADER_SIZE + cookieCount * 4;
    if (offsetTableEnd > page.length) throw malformed();
    // Reject offsets into the header, table, or earlier records to avoid fabricated cookies.
    const accepted: Array<readonly [start: number, end: number]> = [];
    for (let index = 0; index < cookieCount; index += 1) {
      const cookieStart = page.readUInt32LE(8 + index * 4);
      if (cookieStart < offsetTableEnd || cookieStart + COOKIE_RECORD_HEADER_SIZE > page.length) throw malformed();
      const recordSize = page.readUInt32LE(cookieStart);
      const cookieEnd = cookieStart + recordSize;
      if (
        recordSize < COOKIE_RECORD_HEADER_SIZE ||
        cookieEnd > page.length ||
        accepted.some(([start, end]) => cookieStart < end && cookieEnd > start)
      ) {
        throw malformed();
      }
      accepted.push([cookieStart, cookieEnd]);
      const cookie = page.subarray(cookieStart, cookieEnd);

      const flags = cookie.readUInt32LE(8);
      const urlOffset = cookie.readUInt32LE(16);
      const nameOffset = cookie.readUInt32LE(20);
      const pathOffset = cookie.readUInt32LE(24);
      const valueOffset = cookie.readUInt32LE(28);
      const expiry = cookie.readDoubleLE(40);

      if ([urlOffset, nameOffset, pathOffset, valueOffset].some((offset) => offset < COOKIE_RECORD_HEADER_SIZE || offset >= cookie.length)) {
        throw malformed();
      }
      const domain = readCString(cookie, urlOffset);
      const name = readCString(cookie, nameOffset);
      const path = readCString(cookie, pathOffset) || '/';
      const value = readCString(cookie, valueOffset);
      if (domain === '' || name === '' || !Number.isFinite(expiry)) {
        undecryptable += 1;
        if (domain !== '') undecryptableHosts.add(bareHost(domain));
        continue;
      }

      const secure = (flags & FLAG_SECURE) !== 0;
      cookies.push({
        ...cookieScope(domain, path, secure),
        name,
        value,
        path,
        secure,
        httpOnly: (flags & FLAG_HTTP_ONLY) !== 0,
        expirationDate: Math.floor(expiry) + APPLE_EPOCH_OFFSET_SECONDS,
        // Safari's SameSite flag encoding is undocumented; guessing None would widen cookie scope.
        sameSite: 'lax',
      });
    }
  }

  // Pages end with an 8-byte checksum and an optional length-prefixed plist.
  const trailer = buffer.length - pageStart;
  const validTrailer =
    trailer === 0 || trailer === 8 || (trailer >= 12 && trailer === 8 + 4 + buffer.readUInt32BE(pageStart + 8));
  if (!validTrailer) throw malformed();

  return { cookies, undecryptable, undecryptableHosts: [...undecryptableHosts] };
}

const errorCode = (cause: unknown): string | undefined =>
  typeof cause === 'object' && cause !== null && 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined;

/** TCC refuses with EPERM; EACCES is a POSIX denial. Either way the step asks for Full Disk Access. */
const isAccessDenied = (cause: unknown) => {
  const code = errorCode(cause);
  return code === 'EPERM' || code === 'EACCES';
};

export interface SafariCookieDeps {
  readonly openForRead?: (path: string) => Promise<void>;
  readonly readFile?: (path: string) => Promise<Buffer>;
}

const defaultOpenForRead = async (path: string): Promise<void> => {
  const handle = await open(path, 'r');
  await handle.close();
};

/** stat succeeds without Full Disk Access, so presence alone does not prove a readable jar. */
export const safariAccessDenied = (jar: string, deps: SafariCookieDeps = {}): Effect.Effect<boolean> =>
  Effect.promise(() =>
    (deps.openForRead ?? defaultOpenForRead)(jar).then(
      () => false,
      (cause: unknown) => isAccessDenied(cause),
    ),
  );

export const readSafariCookies = Effect.fn('SafariCookies.readSafariCookies')(function* (
  cookiePath: string,
  deps: SafariCookieDeps = {},
): Effect.fn.Return<CookieReadResult, SafariCookieReadError> {
  const contents = yield* Effect.tryPromise({
    try: () => (deps.readFile ?? ((path: string) => readFile(path)))(cookiePath),
    catch: (cause) =>
      new SafariCookieReadError({ reason: isAccessDenied(cause) ? 'needsFullDiskAccess' : 'readFailed', cookieDatabasePath: cookiePath }),
  });
  return yield* Effect.try({
    try: () => parseBinaryCookies(contents),
    catch: (cause) =>
      new SafariCookieReadError({
        reason: cause instanceof SafariCookieReadError ? cause.reason : 'readFailed',
        cookieDatabasePath: cookiePath,
      }),
  });
});
