// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/BrowserImport/CookieDatabase.ts @ ea391565b00af800863f97d5ff8feb7e79215aff
//
// PAN-6045 adaptations (PRD §5.4, NFR-2): `ImportedCookie` gains an optional `partitionKey` (a
// CHIPS top-level site; Overdeck keeps partitioned cookies, as Orca does). t3code's
// `snapshotCookieDatabase` ran `VACUUM INTO` on a read-only open of the browser's own file; a
// read-only open of a WAL database can still create a `-shm` file in the browser's profile, so
// `copyCookieDatabase` never opens the source: it copies the database and its `-wal` and `-journal`
// sidecars with `fs/promises` into a private 0700 directory under ~/.overdeck/browser/import-tmp,
// where opening the copy replays the WAL. The `-shm` index is not copied: SQLite rebuilds it from
// the copied WAL, and a copied index could point past the frames copied. A busy file (Windows) is
// retried; failures are typed by mechanism (`CookieDatabaseCopyError`) and the service maps them
// to wizard reasons.
import { copyFile as fsCopyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Schema } from 'effect';

import { getOverdeckHome } from '../../paths.js';

export interface ImportedCookie {
  readonly url: string;
  readonly name: string;
  readonly value: string;
  /** Undefined for a host-only cookie: a supplied domain widens it, and `__Host-` cookies must not have one. */
  readonly domain: string | undefined;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  /** Seconds since the epoch; undefined for a session cookie. */
  readonly expirationDate: number | undefined;
  readonly sameSite: 'unspecified' | 'no_restriction' | 'lax' | 'strict';
  /** CHIPS top-level site, e.g. `https://example.com`; undefined for an unpartitioned cookie. */
  readonly partitionKey?: string;
}

export interface CookieReadResult {
  readonly cookies: ReadonlyArray<ImportedCookie>;
  /** Rows that could not be decrypted or expressed (counted as invalid). */
  readonly undecryptable: number;
  readonly undecryptableHosts: ReadonlyArray<string>;
}

export const cookieScope = (
  host: string,
  path: string,
  secure: boolean,
): { readonly url: string; readonly domain: string | undefined } => {
  const isDomainCookie = host.startsWith('.');
  const unwrappedHost = bareHost(host);
  const authority =
    unwrappedHost.includes(':') && !(unwrappedHost.startsWith('[') && unwrappedHost.endsWith(']'))
      ? `[${unwrappedHost}]`
      : unwrappedHost;
  return {
    url: `${secure ? 'https' : 'http'}://${authority}${path}`,
    domain: isDomainCookie ? host : undefined,
  };
};

export const bareHost = (host: string): string => (host.startsWith('.') ? host.slice(1) : host);

/**
 * Why a copy failed. `accessDenied`: the OS refused to read the file (macOS Full Disk Access);
 * `busy`: another process holds it open exclusively (a running browser on Windows); `failed`:
 * anything else. `detail` holds an error code or path, never file contents.
 */
export class CookieDatabaseCopyError extends Schema.TaggedErrorClass<CookieDatabaseCopyError>()('CookieDatabaseCopyError', {
  kind: Schema.Literals(['accessDenied', 'busy', 'failed']),
  detail: Schema.String,
}) {
  override get message(): string {
    return `Could not copy the cookie database (${this.kind}): ${this.detail}`;
  }
}

/** Reading a private copy failed (not SQLite, no expected table). `detail` names the error, never row data. */
export class CookieDatabaseReadError extends Schema.TaggedErrorClass<CookieDatabaseReadError>()('CookieDatabaseReadError', {
  detail: Schema.String,
}) {
  override get message(): string {
    return `Could not read the cookie database copy: ${this.detail}`;
  }

  /** Wraps a thrown driver error, keeping only its name and code. */
  static fromCause(cause: unknown): CookieDatabaseReadError {
    const name = cause instanceof Error ? cause.name : 'error';
    const code = typeof cause === 'object' && cause !== null && 'code' in cause ? String(cause.code) : '';
    return new CookieDatabaseReadError({ detail: code === '' ? name : `${name} ${code}` });
  }
}

/** A private copy of a cookie database. Call `dispose` in a `finally`. */
export interface CookieDatabaseCopy {
  /** The copied database file. */
  readonly path: string;
  /** The private directory holding the copy. */
  readonly directory: string;
  readonly dispose: () => Promise<void>;
}

export interface CookieDatabaseCopyDeps {
  readonly copyFile?: (source: string, target: string) => Promise<void>;
  /** Parent of the private directories; defaults to ~/.overdeck/browser/import-tmp. */
  readonly tempRoot?: string;
}

/** Sidecars that hold committed data the copy needs. `-shm` is rebuilt by SQLite (see the header). */
const SIDECAR_SUFFIXES = ['-wal', '-journal'] as const;
export const COOKIE_DATABASE_COPY_ATTEMPTS = 5;
export const COOKIE_DATABASE_COPY_RETRY_MS = 200;

export function cookieImportTempRoot(): string {
  return join(getOverdeckHome(), 'browser', 'import-tmp');
}

const errorCode = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Copies one file, retrying a busy one; resolves false when an optional file does not exist. */
async function copyOne(
  copyFile: (source: string, target: string) => Promise<void>,
  source: string,
  target: string,
  optional: boolean,
): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await copyFile(source, target);
      return true;
    } catch (error) {
      const code = errorCode(error);
      if (optional && code === 'ENOENT') return false;
      if (code === 'EPERM' || code === 'EACCES') {
        throw new CookieDatabaseCopyError({ kind: 'accessDenied', detail: `${code} reading ${source}` });
      }
      if (code === 'EBUSY') {
        if (attempt < COOKIE_DATABASE_COPY_ATTEMPTS) {
          await delay(COOKIE_DATABASE_COPY_RETRY_MS);
          continue;
        }
        throw new CookieDatabaseCopyError({ kind: 'busy', detail: `EBUSY reading ${source}` });
      }
      throw new CookieDatabaseCopyError({ kind: 'failed', detail: `${code ?? 'error'} reading ${source}` });
    }
  }
}

/**
 * Copies a browser's cookie database (and its `-wal`/`-journal` sidecars) into a new private
 * directory. The source is only ever read by `copyFile`; it is never opened as a database.
 */
export async function copyCookieDatabase(source: string, deps: CookieDatabaseCopyDeps = {}): Promise<CookieDatabaseCopy> {
  const copyFile = deps.copyFile ?? ((from: string, to: string) => fsCopyFile(from, to));
  const root = deps.tempRoot ?? cookieImportTempRoot();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'copy-'));
  const dispose = () => rm(directory, { recursive: true, force: true });
  try {
    const target = join(directory, basename(source));
    await copyOne(copyFile, source, target, false);
    for (const suffix of SIDECAR_SUFFIXES) {
      await copyOne(copyFile, `${source}${suffix}`, `${target}${suffix}`, true);
    }
    return { path: target, directory, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
