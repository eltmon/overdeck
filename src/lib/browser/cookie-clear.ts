// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/cookies/policy/cookie-import-exclusions.ts @ 7ea5734d99fd2a73bcc3a450b8b4c53d3d54249d
// upstream: src/main/browser/cookies/policy/cookie-domain-normalization.ts @ 7ea5734d99fd2a73bcc3a450b8b4c53d3d54249d
//
// PAN-6044 adaptations (PRD §5.11, ORCA-11): Orca's NON_TRANSPLANTABLE_DOMAINS rule is exported
// as GOOGLE_COOKIE_DOMAINS / isGoogleCookieDomain (P9's cookie import reuses it), and
// `clearProfileCookies` is an Overdeck addition that clears a Playwright context's cookies.
// `isGoogleSourceBoundCookie` is not ported (P9 owns import).
import type { BrowserContext } from 'playwright-core';

import { cookiesWritten } from './desktop/cookie-mirror.js';

// Preserve device-bound Google sessions; YouTube accepts imports and stays eligible.
// Entries must be canonical lowercase ASCII registrable domains, never public suffixes.
export const GOOGLE_COOKIE_DOMAINS = ['google.com'] as const;

export function normalizeCookieDomain(domain: string): string | null {
  const candidate = domain.trim().replace(/^\.+/, '');
  const isBracketedIpv6 = candidate.startsWith('[') && candidate.endsWith(']');
  if (!candidate || /[/\\@?#%]/.test(candidate) || (!isBracketedIpv6 && candidate.includes(':'))) {
    return null;
  }
  try {
    const parsed = new URL(`https://${candidate}/`);
    const normalized = parsed.hostname.toLowerCase();
    if (
      parsed.username ||
      parsed.password ||
      parsed.port ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash ||
      normalized.endsWith('.') ||
      normalized.includes('..')
    ) {
      return null;
    }
    return normalized;
  } catch {
    return null;
  }
}

/** Leading dot stripped, lowercase; exact match or a subdomain of a Google cookie domain. */
export function isGoogleCookieDomain(domain: string): boolean {
  const normalized = normalizeCookieDomain(domain);
  if (!normalized) {
    return false;
  }
  return GOOGLE_COOKIE_DOMAINS.some((root) => normalized === root || normalized.endsWith(`.${root}`));
}

/** Playwright's domain filter for the Google cookie domains (cookie domains keep their leading dot). */
const GOOGLE_COOKIE_DOMAIN_PATTERN = /(^|\.)google\.com$/i;

/**
 * Clears every cookie, or only the Google ones; reports how many went. With `profileId`, the
 * profile's native desktop partition hears the change at once (PAN-6050 D-6 rule 4).
 */
export async function clearProfileCookies(
  context: Pick<BrowserContext, 'cookies' | 'clearCookies'>,
  scope: 'all' | 'google',
  profileId?: string,
): Promise<{ removed: number }> {
  const before = (await context.cookies()).length;
  if (scope === 'all') await context.clearCookies();
  else await context.clearCookies({ domain: GOOGLE_COOKIE_DOMAIN_PATTERN });
  const removed = before - (await context.cookies()).length;
  if (profileId !== undefined) await cookiesWritten(profileId);
  return { removed };
}
