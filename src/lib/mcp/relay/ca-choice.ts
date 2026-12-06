/**
 * PAN-5495 W-5 (D-6): which CA the next relay certificate order goes to.
 *
 * The primary is Let's Encrypt (or OVERDECK_ACME_DIRECTORY); the fallback is Google Trust
 * Services. The machine orders from the fallback only when it is enabled and the primary has
 * answered `rate_limited`, or has failed FALLBACK_AFTER_FAILURES orders in a row since the
 * last success. A fallback `fallback_unavailable` (no EAB key) resets the counters, so the
 * next order goes back to the primary; any other fallback failure keeps them, so the next
 * order tries the fallback again. A success resets them (the manager deletes acme-state.json).
 *
 * Pure functions only: the certificate manager owns the timers and the persisted state.
 */
import type { CertificateAuthorityErrorCode } from './acme.js';

export type CaChoice = 'primary' | 'fallback';

/** Failed primary orders in a row after which the fallback takes over (PRD PAN-5058 D-13). */
export const FALLBACK_AFTER_FAILURES = 3;
/** The wait before the first fallback order after the primary fails, instead of the 1 h back-off. */
export const FALLBACK_SWITCH_DELAY_MS = 60_000;

export interface CaCounters {
  /** Failed primary orders in a row since the last success. */
  primaryFailures: number;
  /** One of those failures was `rate_limited`. */
  primaryRateLimited: boolean;
}

export const NO_CA_COUNTERS: CaCounters = { primaryFailures: 0, primaryRateLimited: false };

/** The failure codes a certificate order can end with (the manager adds its own two). */
export type OrderFailureCode = CertificateAuthorityErrorCode | 'order_timeout' | 'store_failed';

export function chooseAuthority(counters: CaCounters, fallbackEnabled: boolean): CaChoice {
  if (!fallbackEnabled) return 'primary';
  return counters.primaryRateLimited || counters.primaryFailures >= FALLBACK_AFTER_FAILURES ? 'fallback' : 'primary';
}

export function countersAfterFailure(counters: CaCounters, attempted: CaChoice, code: OrderFailureCode): CaCounters {
  if (attempted === 'primary') {
    return { primaryFailures: counters.primaryFailures + 1, primaryRateLimited: counters.primaryRateLimited || code === 'rate_limited' };
  }
  if (code === 'fallback_unavailable') return NO_CA_COUNTERS;
  return counters;
}
