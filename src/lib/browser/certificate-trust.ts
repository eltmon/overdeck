/**
 * Certificate failures (PAN-6044, PRD §5.10, D-8, ORCA-34, T3-46).
 *
 * Every certificate error Chromium reports on a page's own CDP session is cancelled
 * (`Security.setOverrideCertificateErrors`). A cancel surfaces in Playwright as a silent
 * `net::ERR_ABORTED`, so cancelled URLs are remembered for 10 s and `tab-page.ts` turns a
 * main-frame ERR_ABORTED that matches one into `LoadFailed { description: 'net::<error>' }` plus
 * the snapshot's `certificateError`, whose details (issuer, subject, validity, SHA-256 fingerprint,
 * SPKI hash) come from a fingerprint probe: a Node TLS connection to the same origin.
 *
 * Trusting a certificate is not available in P8 (operator decision 2026-12-05, after the security
 * re-check of PR #6105). It would have to bind to the exact certificate Chromium received, and
 * nothing Overdeck can drive offers that: CDP shows no certificate while a certificate error is
 * pending (and `Network.getCertificate` hangs while the response is held), and Chromium's
 * `--ignore-certificate-errors-spki-list` hashes every certificate the server presents,
 * intermediates included, before verification, clears every error on a match and ignores the
 * hostname (services/network/ignore_errors_cert_verifier.cc). Every failure therefore reports
 * `trustable: false` with `TRUST_UNAVAILABLE_REASON`; a follow-up issue tracks a design that can
 * see the certificate.
 */
import { createHash, X509Certificate } from 'node:crypto';
import * as NodeNet from 'node:net';
import * as NodeTls from 'node:tls';

import type { BrowserCertificateError } from '@overdeck/contracts';

import type { ServerTab } from './host-types.js';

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
/** The most origins the probe cache holds; the oldest is evicted first. */
export const CERTIFICATE_PROBE_CACHE_MAX = 64;
/** Why no certificate failure is trustable in P8 (see the module header). */
export const TRUST_UNAVAILABLE_REASON =
  "Overdeck cannot trust this certificate yet: it cannot check the exact certificate the browser received.";

export const UNTRUSTABLE_ERROR_REASON = 'This certificate error cannot be bypassed.';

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
  /** Base64 SHA-256 of the leaf's SubjectPublicKeyInfo (Chromium's SPKI-list form). */
  readonly spki256: string;
}

/** Base64 SHA-256 of a certificate's SubjectPublicKeyInfo, from its DER. */
export function spkiHash(der: Buffer): string {
  const publicKey = new X509Certificate(der).publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(publicKey).digest('base64');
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
      if (!certificate || typeof certificate.fingerprint256 !== 'string' || !Buffer.isBuffer(certificate.raw)) return finish(null);
      let spki256: string;
      try {
        spki256 = spkiHash(certificate.raw);
      } catch {
        return finish(null);
      }
      finish({
        spki256,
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

/** The probe with a 60 s cache per origin, holding at most 64 origins (the oldest evicted first). */
export function createCertificateProbe(
  read: ProbeCertificate = (origin) => readServerCertificate(origin),
  now: () => number = Date.now,
): ProbeCertificate {
  const cache = new Map<string, { readonly at: number; readonly result: Promise<CertificateProbe | null> }>();
  return (origin) => {
    const at = now();
    for (const [key, entry] of cache) if (at - entry.at >= CERTIFICATE_PROBE_CACHE_MS) cache.delete(key);
    const cached = cache.get(origin);
    if (cached) return cached.result;
    const result = read(origin);
    cache.set(origin, { at, result });
    while (cache.size > CERTIFICATE_PROBE_CACHE_MAX) cache.delete(cache.keys().next().value as string);
    return result;
  };
}

/** The certificate operations the host uses: the probe that describes a failure. */
export interface CertificateDeps {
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

/**
 * Cancels every certificate error Chromium reports on the tab's own CDP session (D-8) and
 * remembers the cancelled URL.
 */
export async function installCertificateHandler(
  tab: Pick<ServerTab, 'cdp' | 'certificateCancels'>,
  deps: { readonly now: () => number; readonly warn: (message: string, error?: unknown) => void },
): Promise<void> {
  const onCertificateError = async (event: CertificateErrorEvent) => {
    const now = deps.now();
    for (const [url, cancel] of tab.certificateCancels) {
      if (now - cancel.at >= CERTIFICATE_CANCEL_TTL_MS) tab.certificateCancels.delete(url);
    }
    tab.certificateCancels.set(withoutHash(event.requestURL), { errorType: event.errorType, at: now });
    await tab.cdp
      .send('Security.handleCertificateError', { eventId: event.eventId, action: 'cancel' })
      .catch((error: unknown) => deps.warn('[browser] could not answer a certificate error:', error));
  };

  tab.cdp.on('Security.certificateError', (event) => void onCertificateError(event as CertificateErrorEvent));
  await tab.cdp.send('Security.enable');
  await tab.cdp.send('Security.setOverrideCertificateErrors', { override: true });
}

/**
 * The snapshot's certificate failure for a cancelled main-frame load. Never trustable in P8; the
 * reason says why (an error that can never be bypassed, or trust not available yet).
 */
export async function describeCertificateFailure(
  url: string,
  errorType: string,
  probe: ProbeCertificate,
): Promise<BrowserCertificateError> {
  const origin = URL.parse(url)?.origin ?? url;
  const bypassable = isTrustableCertificateError(errorType);
  const details = bypassable ? await probe(origin).catch(() => null) : null;
  return {
    url,
    origin,
    error: errorType,
    code: certificateErrorCode(errorType),
    trustable: false,
    reason: bypassable ? TRUST_UNAVAILABLE_REASON : UNTRUSTABLE_ERROR_REASON,
    issuer: details?.issuer ?? null,
    subject: details?.subject ?? null,
    validFrom: details?.validFrom ?? null,
    validTo: details?.validTo ?? null,
    fingerprint256: details?.fingerprint256 ?? null,
    spki256: details?.spki256 ?? null,
  };
}
