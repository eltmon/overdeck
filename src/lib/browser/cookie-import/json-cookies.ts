// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/cookies/imports/import-cookie-file.ts @ 6d07da27398c72f494245f6acc335f596c0feaf9
// upstream: src/main/browser/cookies/sources/browser-cookie-validation.ts @ 6d07da27398c72f494245f6acc335f596c0feaf9
// upstream: src/main/browser/cookies/sources/browser-cookie-source-partition.ts @ 6d07da27398c72f494245f6acc335f596c0feaf9
//
// PAN-6045 adaptations (PRD §5.6 JSON, D-16): the dashboard uploads the file's text, so
// `parseCookieFile(text)` takes text (5 MiB cap) instead of a path, and returns the cookies instead
// of writing them. Besides Orca's array of Cookie-Editor entries it accepts Playwright's
// `{ "cookies": [...] }` storage state, `expires` in seconds (-1 = session) as well as
// `expirationDate`, `hostOnly`, and a `partitionKey` string or `{ topLevelSite }` (a
// `hasCrossSiteAncestor: false` key cannot be written through Playwright, D-17). Entries past
// 20,000 are counted invalid without being read. `__Host-` cookies are always host-only.
import {
  BROWSER_COOKIE_IMPORT_MAX_FILE_BYTES,
  BROWSER_COOKIE_IMPORT_MAX_FILE_ENTRIES,
} from '@overdeck/contracts';

import { normalizeCookiePartitionSite } from './chromium-cookies.js';
import { bareHost, cookieScope, type ImportedCookie } from './cookie-database.js';

export type CookieFileFailure = 'fileTooLarge' | 'fileInvalidJson' | 'fileNotArray' | 'fileEmpty' | 'fileNoValidCookies';

export type CookieFileResult =
  | {
      readonly ok: true;
      readonly cookies: ReadonlyArray<ImportedCookie>;
      /** Entries that are not cookies Overdeck can import. */
      readonly invalid: number;
      readonly invalidHosts: ReadonlyArray<string>;
    }
  /** `count` is the number of entries, for `fileNoValidCookies`. */
  | { readonly ok: false; readonly reason: CookieFileFailure; readonly count?: number };

// 0=None, 1=Lax, 2=Strict; anything else is unspecified.
function normalizeSameSite(raw: unknown): ImportedCookie['sameSite'] {
  if (typeof raw === 'number') {
    if (raw === 0) return 'no_restriction';
    if (raw === 1) return 'lax';
    if (raw === 2) return 'strict';
    return 'unspecified';
  }
  if (typeof raw !== 'string') return 'unspecified';
  const lower = raw.toLowerCase();
  if (lower === 'lax') return 'lax';
  if (lower === 'strict') return 'strict';
  if (lower === 'none' || lower === 'no_restriction') return 'no_restriction';
  return 'unspecified';
}

const isFlag = (raw: unknown) => raw === true || raw === 1;

/** Seconds since the epoch, or undefined for a session cookie. */
function readExpiry(entry: Record<string, unknown>): number | undefined {
  const raw = entry.expirationDate ?? entry.expires;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

type PartitionRead = { readonly status: 'unpartitioned' } | { readonly status: 'partitioned'; readonly topLevelSite: string } | { readonly status: 'unreadable' };

/** Absent partition metadata means unpartitioned; incomplete or opaque metadata cannot be imported. */
function readJsonCookiePartition(raw: unknown, opaque: unknown): PartitionRead {
  if (opaque === true) return { status: 'unreadable' };
  if (raw === undefined || raw === null) return { status: 'unpartitioned' };
  let site: unknown = raw;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const key = raw as Record<string, unknown>;
    if (key.hasCrossSiteAncestor === false) return { status: 'unreadable' };
    site = key.topLevelSite;
  }
  if (typeof site !== 'string' || site === '') return { status: 'unreadable' };
  const topLevelSite = normalizeCookiePartitionSite(site);
  return topLevelSite === null ? { status: 'unreadable' } : { status: 'partitioned', topLevelSite };
}

/** One file entry as a cookie, or null when it is not one Overdeck can import. */
export function validateCookieEntry(raw: unknown): ImportedCookie | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;
  if (typeof entry.domain !== 'string' || entry.domain.trim() === '') return null;
  if (typeof entry.name !== 'string' || entry.name.trim() === '') return null;
  if (typeof entry.value !== 'string') return null;

  const name = entry.name.trim();
  const domain = entry.domain.trim();
  // `__Host-` cookies must stay host-only; Cookie-Editor's hostOnly names the rest; a leading dot otherwise.
  const hostOnly = name.startsWith('__Host-') || entry.hostOnly === true;
  const host = hostOnly ? bareHost(domain) : entry.hostOnly === false && !domain.startsWith('.') ? `.${domain}` : domain;
  if (bareHost(host) === '') return null;
  const path = typeof entry.path === 'string' && entry.path.startsWith('/') ? entry.path : '/';
  const secure = isFlag(entry.secure);
  const scope = cookieScope(host, path, secure);
  if (URL.parse(scope.url) === null) return null;
  const partition = readJsonCookiePartition(entry.partitionKey, entry.partitionKeyOpaque);
  if (partition.status === 'unreadable') return null;

  const expirationDate = readExpiry(entry);
  return {
    url: scope.url,
    name,
    value: entry.value,
    domain: scope.domain,
    path,
    secure,
    httpOnly: isFlag(entry.httpOnly),
    expirationDate,
    sameSite: normalizeSameSite(entry.sameSite),
    ...(partition.status === 'partitioned' ? { partitionKey: partition.topLevelSite } : {}),
  };
}

/** Parses an uploaded cookie file (D-16): a JSON array, or an object with a `cookies` array. */
export function parseCookieFile(text: string): CookieFileResult {
  if (Buffer.byteLength(text, 'utf8') > BROWSER_COOKIE_IMPORT_MAX_FILE_BYTES) return { ok: false, reason: 'fileTooLarge' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'fileInvalidJson' };
  }
  const entries: unknown =
    typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>).cookies : parsed;
  if (!Array.isArray(entries)) return { ok: false, reason: 'fileNotArray' };
  if (entries.length === 0) return { ok: false, reason: 'fileEmpty' };

  const cookies: ImportedCookie[] = [];
  let invalid = Math.max(0, entries.length - BROWSER_COOKIE_IMPORT_MAX_FILE_ENTRIES);
  const invalidHosts = new Set<string>();
  for (const entry of entries.slice(0, BROWSER_COOKIE_IMPORT_MAX_FILE_ENTRIES)) {
    const cookie = validateCookieEntry(entry);
    if (cookie) {
      cookies.push(cookie);
      continue;
    }
    invalid += 1;
    const domain = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>).domain : undefined;
    if (typeof domain === 'string' && bareHost(domain.trim()) !== '') invalidHosts.add(bareHost(domain.trim()));
  }
  if (cookies.length === 0) return { ok: false, reason: 'fileNoValidCookies', count: entries.length };
  return { ok: true, cookies, invalid, invalidHosts: [...invalidHosts] };
}
