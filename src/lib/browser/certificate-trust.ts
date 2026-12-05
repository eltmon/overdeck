/**
 * Certificate trust (PAN-6044, PRD §5.10, D-8, ORCA-34, T3-46): opening a staging server whose
 * certificate a private authority signed, trusted per profile and bound to one certificate.
 *
 * - Each page overrides certificate errors on its own CDP session (`Security.enable`,
 *   `Security.setOverrideCertificateErrors`). On `Security.certificateError` the load continues
 *   only for a trustable error (authority, name or date invalid) with a trust record for
 *   (profile, origin, error) whose fingerprint equals the server's current leaf certificate, read
 *   by the fingerprint probe; everything else is cancelled.
 * - A cancel surfaces in Playwright as a silent `net::ERR_ABORTED`, so the handler remembers
 *   cancelled URLs for 10 s and `tab-page.ts` turns a main-frame ERR_ABORTED that matches one
 *   into `LoadFailed { description: 'net::<error>' }` plus the snapshot's `certificateError`.
 * - Chromium keeps an allowed certificate for the life of the partition's process, so forgetting
 *   a record restarts the partition (`BrowserProfiles.forgetCertificate`).
 */
import * as NodeNet from 'node:net';
import * as NodeTls from 'node:tls';

import type { BrowserCertificateError, BrowserTrustedCertificate } from '@overdeck/contracts';
import { Effect } from 'effect';

import type { ServerTab } from './host-types.js';
import type { TrustInput } from './site-store.js';
import type { BrowserTabManager } from './tab-manager.js';

/** The certificate errors an operator may trust, with Chromium's codes. */
export const TRUSTABLE_CERTIFICATE_ERRORS: Readonly<Record<string, number>> = {
  ERR_CERT_COMMON_NAME_INVALID: -200,
  ERR_CERT_DATE_INVALID: -201,
  ERR_CERT_AUTHORITY_INVALID: -202,
};
/** Chromium's codes for the other certificate errors the handler may see. */
const OTHER_CERTIFICATE_ERRORS: Readonly<Record<string, number>> = {
  ERR_CERT_CONTAINS_ERRORS: -203,
  ERR_CERT_NO_REVOCATION_MECHANISM: -204,
  ERR_CERT_UNABLE_TO_CHECK_REVOCATION: -205,
  ERR_CERT_REVOKED: -206,
  ERR_CERT_INVALID: -207,
  ERR_CERT_WEAK_SIGNATURE_ALGORITHM: -208,
  ERR_CERT_NON_UNIQUE_NAME: -210,
  ERR_CERT_WEAK_KEY: -211,
  ERR_CERT_NAME_CONSTRAINT_VIOLATION: -212,
  ERR_CERT_VALIDITY_TOO_LONG: -213,
  ERR_CERTIFICATE_TRANSPARENCY_REQUIRED: -214,
  ERR_CERT_SYMANTEC_LEGACY: -215,
  ERR_CERT_KNOWN_INTERCEPTION_BLOCKED: -217,
};

export const CERTIFICATE_CANCEL_TTL_MS = 10_000;
export const CERTIFICATE_PROBE_TIMEOUT_MS = 5_000;
export const CERTIFICATE_PROBE_CACHE_MS = 60_000;

export const UNTRUSTABLE_ERROR_REASON = 'This certificate error cannot be bypassed.';
export const PROBE_FAILED_REASON = "Overdeck could not read this server's certificate.";

export const isTrustableCertificateError = (errorType: string) => Object.hasOwn(TRUSTABLE_CERTIFICATE_ERRORS, errorType);

export const certificateErrorCode = (errorType: string) =>
  TRUSTABLE_CERTIFICATE_ERRORS[errorType] ?? OTHER_CERTIFICATE_ERRORS[errorType] ?? -2;

/** What the fingerprint probe reads from the server's leaf certificate. */
export interface CertificateProbe {
  readonly issuer: string;
  readonly subject: string;
  readonly validFrom: string | null;
  readonly validTo: string | null;
  /** SHA-256 of the leaf certificate, lowercase hex, no colons. */
  readonly fingerprint256: string;
}

export type ProbeCertificate = (origin: string) => Promise<CertificateProbe | null>;

const isoOrNull = (value: string | undefined) => {
  if (value === undefined) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
};

const firstOf = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

/** Reads the leaf certificate of an https origin with verification off; null on any failure. */
export function readServerCertificate(
  origin: string,
  connect: typeof NodeTls.connect = NodeTls.connect,
): Promise<CertificateProbe | null> {
  const url = URL.parse(origin);
  if (url === null || url.protocol !== 'https:') return Promise.resolve(null);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: CertificateProbe | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    const socket = connect({
      host,
      port: Number(url.port || 443),
      ...(NodeNet.isIP(host) ? {} : { servername: host }),
      rejectUnauthorized: false,
      timeout: CERTIFICATE_PROBE_TIMEOUT_MS,
    });
    socket.once('secureConnect', () => {
      const certificate = socket.getPeerCertificate();
      if (!certificate || typeof certificate.fingerprint256 !== 'string') return finish(null);
      finish({
        issuer: firstOf(certificate.issuer?.O) ?? firstOf(certificate.issuer?.CN) ?? '',
        subject: firstOf(certificate.subject?.CN) ?? '',
        validFrom: isoOrNull(certificate.valid_from),
        validTo: isoOrNull(certificate.valid_to),
        fingerprint256: certificate.fingerprint256.replaceAll(':', '').toLowerCase(),
      });
    });
    socket.once('timeout', () => finish(null));
    socket.once('error', () => finish(null));
  });
}

/** The probe with a 60 s cache per origin. */
export function createCertificateProbe(
  read: ProbeCertificate = (origin) => readServerCertificate(origin),
  now: () => number = Date.now,
): ProbeCertificate {
  const cache = new Map<string, { readonly at: number; readonly result: Promise<CertificateProbe | null> }>();
  return (origin) => {
    const cached = cache.get(origin);
    if (cached && now() - cached.at < CERTIFICATE_PROBE_CACHE_MS) return cached.result;
    const result = read(origin);
    cache.set(origin, { at: now(), result });
    return result;
  };
}

/** The certificate operations the host gives each tab. */
export interface CertificateDeps {
  readonly findTrust: (profileId: string, origin: string, error: string) => Promise<BrowserTrustedCertificate | null>;
  readonly insertTrust: (input: TrustInput) => Promise<BrowserTrustedCertificate>;
  readonly probe: ProbeCertificate;
}

const withoutHash = (url: string) => {
  const parsed = URL.parse(url);
  if (!parsed) return url;
  parsed.hash = '';
  return parsed.href;
};

/** Takes the remembered certificate cancel of a main-frame URL, if one is fresh. */
export function takeCertificateCancel(tab: Pick<ServerTab, 'certificateCancels'>, url: string, now: number): string | null {
  const key = withoutHash(url);
  const cancel = tab.certificateCancels.get(key);
  tab.certificateCancels.delete(key);
  return cancel !== undefined && now - cancel.at < CERTIFICATE_CANCEL_TTL_MS ? cancel.errorType : null;
}

interface CertificateErrorEvent {
  readonly eventId: number;
  readonly errorType: string;
  readonly requestURL: string;
}

/** Overrides certificate errors on the tab's own CDP session (D-8). */
export async function installCertificateHandler(
  tab: Pick<ServerTab, 'cdp' | 'profileId' | 'certificateCancels'>,
  deps: CertificateDeps & { readonly now: () => number; readonly warn: (message: string, error?: unknown) => void },
): Promise<void> {
  const decide = async (event: CertificateErrorEvent): Promise<'continue' | 'cancel'> => {
    const origin = URL.parse(event.requestURL)?.origin;
    if (!origin || !isTrustableCertificateError(event.errorType)) return 'cancel';
    const record = await deps.findTrust(tab.profileId, origin, event.errorType);
    if (record === null) return 'cancel';
    const probe = await deps.probe(origin);
    return probe?.fingerprint256 === record.fingerprint256 ? 'continue' : 'cancel';
  };

  const onCertificateError = async (event: CertificateErrorEvent) => {
    let action: 'continue' | 'cancel' = 'cancel';
    try {
      action = await decide(event);
    } catch (error) {
      deps.warn('[browser] certificate decision failed:', error);
    }
    if (action === 'cancel') {
      const now = deps.now();
      for (const [url, cancel] of tab.certificateCancels) {
        if (now - cancel.at >= CERTIFICATE_CANCEL_TTL_MS) tab.certificateCancels.delete(url);
      }
      tab.certificateCancels.set(withoutHash(event.requestURL), { errorType: event.errorType, at: now });
    }
    await tab.cdp
      .send('Security.handleCertificateError', { eventId: event.eventId, action })
      .catch((error: unknown) => deps.warn('[browser] could not answer a certificate error:', error));
  };

  tab.cdp.on('Security.certificateError', (event) => void onCertificateError(event as CertificateErrorEvent));
  await tab.cdp.send('Security.enable');
  await tab.cdp.send('Security.setOverrideCertificateErrors', { override: true });
}

/** The snapshot's certificate failure for a cancelled main-frame load: trustable only with a probe. */
export async function describeCertificateFailure(
  url: string,
  errorType: string,
  probe: ProbeCertificate,
): Promise<BrowserCertificateError> {
  const origin = URL.parse(url)?.origin ?? url;
  const trustable = isTrustableCertificateError(errorType);
  const details = trustable ? await probe(origin).catch(() => null) : null;
  return {
    url,
    origin,
    error: errorType,
    code: certificateErrorCode(errorType),
    trustable: trustable && details !== null,
    reason: !trustable ? UNTRUSTABLE_ERROR_REASON : details === null ? PROBE_FAILED_REASON : null,
    issuer: details?.issuer ?? null,
    subject: details?.subject ?? null,
    validFrom: details?.validFrom ?? null,
    validTo: details?.validTo ?? null,
    fingerprint256: details?.fingerprint256 ?? null,
  };
}

/**
 * Trusts the certificate the tab failed on (§5.10): inserts the record, clears the failure,
 * loads the URL again, and reloads every other tab of the profile that failed on the same
 * origin and certificate. Returns false when the tab's failure is not trustable.
 */
export async function trustTabCertificate(
  tab: ServerTab,
  internals: {
    readonly tabs: ReadonlyMap<string, ServerTab>;
    readonly manager: BrowserTabManager['Service'];
    readonly certificates: CertificateDeps;
    readonly navigate: (tab: ServerTab, url: string) => Promise<unknown>;
  },
): Promise<boolean> {
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  const failure = (await run(internals.manager.get(tab.tabId))).certificateError;
  if (!failure?.trustable || failure.fingerprint256 === null) return false;
  await internals.certificates.insertTrust({
    profileId: tab.profileId,
    origin: failure.origin,
    error: failure.error,
    fingerprint256: failure.fingerprint256,
    issuer: failure.issuer ?? '',
    subject: failure.subject ?? '',
    validTo: failure.validTo,
  });
  const others: Array<{ tab: ServerTab; url: string }> = [];
  for (const other of internals.tabs.values()) {
    if (other === tab || other.profileId !== tab.profileId) continue;
    const otherFailure = (await run(internals.manager.get(other.tabId)).catch(() => null))?.certificateError;
    if (otherFailure?.origin === failure.origin && otherFailure.fingerprint256 === failure.fingerprint256) {
      others.push({ tab: other, url: otherFailure.url });
    }
  }
  for (const target of [{ tab, url: failure.url }, ...others]) {
    await run(Effect.ignore(internals.manager.setSiteState({ tabId: target.tab.tabId, certificateError: null })));
    await internals.navigate(target.tab, target.url);
  }
  return true;
}
