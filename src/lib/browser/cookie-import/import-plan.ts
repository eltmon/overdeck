// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/cookies/browser-cookie-import-write.ts @ 6d07da27398c72f494245f6acc335f596c0feaf9
//
// PAN-6045 adaptations (PRD §5.7, ORCA-9): Orca's write planning (expired rows, unreadable
// partitions, `__Host-` forced host-only at path `/`) runs as one pure pass that also applies the
// Google exclusion (`isGoogleCookieDomain`, reused from cookie-clear.ts, which ported Orca's
// cookie-import-exclusions.ts) and the secure-prefix rules, and shapes each write for Playwright's
// `addCookies` instead of Electron's cookie store. A host-only cookie is written by `url` with no
// `domain`; Playwright derives the path from the URL's directory, so a path that does not end in
// `/` gains one (narrower, never wider). Each write carries the identity the read-back (D-9)
// should find. No value is logged.
import type { BrowserContext } from 'playwright-core';
import { BROWSER_COOKIE_IMPORT_SKIPPED_DOMAINS } from '@overdeck/contracts';

import { isGoogleCookieDomain, normalizeCookieDomain } from '../cookie-clear.js';
import type { CookieReadResult, ImportedCookie } from './cookie-database.js';

export type PlaywrightCookieParam = Parameters<BrowserContext['addCookies']>[0][number];

/** Playwright refuses expiries past this (year 9999). */
const MAX_COOKIE_EXPIRES_SECONDS = 253_402_300_799;

export interface PlannedCookie {
  /** The `addCookies` entry. */
  readonly cookie: PlaywrightCookieParam;
  /** Normalized domain (no leading dot), for progress and the domain-scoped replace. */
  readonly domain: string;
  /** `name, domain, path, partitionKey` as `context.cookies()` will report the written cookie. */
  readonly identity: string;
}

export interface ImportPlan {
  readonly writes: ReadonlyArray<PlannedCookie>;
  readonly skippedGoogle: number;
  /** Undecryptable or invalid at the source, expired, or breaking a cookie-prefix rule. */
  readonly skippedInvalid: number;
  /** Normalized domains of the writes, most cookies first. */
  readonly domains: ReadonlyArray<string>;
  /** Google domains first, then invalid ones; at most `BROWSER_COOKIE_IMPORT_SKIPPED_DOMAINS`. */
  readonly skippedDomains: ReadonlyArray<string>;
}

/** The key a read-back cookie is matched by; `domain` keeps the leading dot of a domain cookie. */
export function cookieIdentity(cookie: {
  readonly name: string;
  readonly domain: string;
  readonly path: string;
  readonly partitionKey?: string | undefined;
}): string {
  return [cookie.name, cookie.domain, cookie.path, cookie.partitionKey ?? ''].join('\u0000');
}

const PLAYWRIGHT_SAME_SITE = { no_restriction: 'None', lax: 'Lax', strict: 'Strict' } as const;

const hostOf = (cookie: ImportedCookie): string | null => {
  if (cookie.domain !== undefined) return cookie.domain;
  return URL.parse(cookie.url)?.hostname ?? null;
};

/**
 * The URL path from which Playwright stores exactly `path`: since 1.66 it follows RFC 6265 and
 * takes everything before the last slash (`/app/` gives `/app`), and `/` for the root.
 */
const urlPathFor = (path: string) => (path === '/' ? path : `${path}/`);

type Decision =
  | { readonly kind: 'google'; readonly domain: string }
  | { readonly kind: 'invalid'; readonly domain: string | null }
  | { readonly kind: 'write'; readonly planned: PlannedCookie };

function decide(cookie: ImportedCookie, nowSeconds: number): Decision {
  const host = hostOf(cookie);
  const domain = host === null ? null : normalizeCookieDomain(host);
  if (domain === null) return { kind: 'invalid', domain: null };
  if (isGoogleCookieDomain(domain)) return { kind: 'google', domain };
  const invalid: Decision = { kind: 'invalid', domain };
  if (cookie.expirationDate !== undefined && cookie.expirationDate <= nowSeconds) return invalid;
  if (cookie.name === '' || !/^[^\u0000-\u001f\u007f]*$/.test(cookie.value)) return invalid;
  const isHostPrefixed = cookie.name.startsWith('__Host-');
  if ((isHostPrefixed || cookie.name.startsWith('__Secure-')) && !cookie.secure) return invalid;
  if (cookie.sameSite === 'no_restriction' && !cookie.secure) return invalid;

  const hostOnly = isHostPrefixed || cookie.domain === undefined;
  const sameSite = cookie.sameSite === 'unspecified' ? undefined : PLAYWRIGHT_SAME_SITE[cookie.sameSite];
  const expires =
    cookie.expirationDate === undefined ? undefined : Math.min(Math.floor(cookie.expirationDate), MAX_COOKIE_EXPIRES_SECONDS);
  const common = {
    name: cookie.name,
    value: cookie.value,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    ...(sameSite === undefined ? {} : { sameSite }),
    ...(expires === undefined ? {} : { expires }),
    ...(cookie.partitionKey === undefined ? {} : { partitionKey: cookie.partitionKey }),
  };
  if (hostOnly) {
    const authority = domain.includes(':') ? `[${domain.replace(/^\[|\]$/g, '')}]` : domain;
    const path = isHostPrefixed ? '/' : cookie.path || '/';
    return {
      kind: 'write',
      planned: {
        cookie: { ...common, url: `${cookie.secure ? 'https' : 'http'}://${authority}${urlPathFor(path)}` },
        domain,
        identity: cookieIdentity({ name: cookie.name, domain, path, partitionKey: cookie.partitionKey }),
      },
    };
  }
  const path = cookie.path || '/';
  return {
    kind: 'write',
    planned: {
      cookie: { ...common, domain: `.${domain}`, path },
      domain,
      identity: cookieIdentity({ name: cookie.name, domain: `.${domain}`, path, partitionKey: cookie.partitionKey }),
    },
  };
}

const byCountDescending = (counts: Map<string, number>) =>
  [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([domain]) => domain);

/** Decides, per cookie, write or skip (PRD §5.7). Pure; `nowSeconds` is the expiry cutoff. */
export function planImport(read: CookieReadResult, nowSeconds: number): ImportPlan {
  const writes: PlannedCookie[] = [];
  let skippedGoogle = 0;
  let skippedInvalid = read.undecryptable;
  const writeCounts = new Map<string, number>();
  const googleCounts = new Map<string, number>();
  const invalidCounts = new Map<string, number>();
  for (const host of read.undecryptableHosts) {
    const domain = normalizeCookieDomain(host);
    if (domain !== null) invalidCounts.set(domain, (invalidCounts.get(domain) ?? 0) + 1);
  }
  for (const cookie of read.cookies) {
    const decision = decide(cookie, nowSeconds);
    if (decision.kind === 'write') {
      writes.push(decision.planned);
      writeCounts.set(decision.planned.domain, (writeCounts.get(decision.planned.domain) ?? 0) + 1);
    } else if (decision.kind === 'google') {
      skippedGoogle += 1;
      googleCounts.set(decision.domain, (googleCounts.get(decision.domain) ?? 0) + 1);
    } else {
      skippedInvalid += 1;
      if (decision.domain !== null) invalidCounts.set(decision.domain, (invalidCounts.get(decision.domain) ?? 0) + 1);
    }
  }
  const google = byCountDescending(googleCounts);
  const skippedDomains = [...google, ...byCountDescending(invalidCounts).filter((domain) => !googleCounts.has(domain))].slice(
    0,
    BROWSER_COOKIE_IMPORT_SKIPPED_DOMAINS,
  );
  return { writes, skippedGoogle, skippedInvalid, domains: byCountDescending(writeCounts), skippedDomains };
}
