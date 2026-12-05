/**
 * Certificate trust (PAN-6044, PRD §5.10, D-8, ORCA-34, T3-46): opening a staging server whose
 * certificate a private authority signed, trusted per profile and bound to one public key.
 *
 * - Chromium itself decides. Each persistent partition launches with
 *   `--ignore-certificate-errors-spki-list=<the profile's trusted SPKI hashes>`
 *   (server-browser-contexts.ts), so Chromium accepts a certificate error only for a certificate
 *   whose key the operator trusted, judged on the certificate it actually received. Trusting or
 *   forgetting changes the list, so it restarts the partition. Incognito runs on the shared
 *   browser and cannot trust certificates.
 * - Every other certificate error is cancelled on the page's own CDP session
 *   (`Security.setOverrideCertificateErrors`); no probe and no cache is in that decision. A cancel
 *   surfaces in Playwright as a silent `net::ERR_ABORTED`, so cancelled URLs are remembered for
 *   10 s and `tab-page.ts` turns a main-frame ERR_ABORTED that matches one into
 *   `LoadFailed { description: 'net::<error>' }` plus the snapshot's `certificateError`.
 * - The failure's details (issuer, subject, validity, SHA-256 fingerprint and SPKI hash) come from
 *   a fingerprint probe, a Node TLS connection to the same origin. They describe the certificate
 *   the operator is asked to trust, and the SPKI hash shown is exactly the key Chromium is then
 *   told to accept. The trust request names the origin and fingerprint the operator saw; the
 *   server refuses when the tab's current failure differs.
 */
import { createHash, X509Certificate } from 'node:crypto';
import * as NodeNet from 'node:net';
import * as NodeTls from 'node:tls';

import type { BrowserCertificateError, BrowserTrustedCertificate } from '@overdeck/contracts';
import { Effect } from 'effect';

import type { ServerTab } from './host-types.js';
import type { TrustInput } from './site-store.js';
import type { BrowserTabManager } from './tab-manager.js';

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
export const INCOGNITO_TRUST_REASON = 'Certificates cannot be trusted in Incognito. Open the page in another profile.';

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

/** The certificate operations the host uses. */
export interface CertificateDeps {
  readonly insertTrust: (input: TrustInput) => Promise<BrowserTrustedCertificate>;
  /** The profile's trusted SPKI hashes, for its partition's launch flag. */
  readonly trustedSpkis: (profileId: string) => Promise<readonly string[]>;
  readonly probe: ProbeCertificate;
}

/** Chromium's launch flag for a profile's trusted keys, or none. */
export const spkiListArgs = (spkis: readonly string[]): string[] =>
  spkis.length === 0 ? [] : [`--ignore-certificate-errors-spki-list=${[...new Set(spkis)].join(',')}`];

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
 * remembers the cancelled URL. A trusted key never reaches here: Chromium accepts it through the
 * partition's SPKI list, judged on the certificate it received.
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

/** The snapshot's certificate failure for a cancelled main-frame load: trustable only with a probe. */
export async function describeCertificateFailure(
  url: string,
  errorType: string,
  probe: ProbeCertificate,
  options: { readonly incognito?: boolean } = {},
): Promise<BrowserCertificateError> {
  const origin = URL.parse(url)?.origin ?? url;
  const trustable = isTrustableCertificateError(errorType);
  const details = trustable ? await probe(origin).catch(() => null) : null;
  const reason = !trustable
    ? UNTRUSTABLE_ERROR_REASON
    : details === null
      ? PROBE_FAILED_REASON
      : options.incognito === true
        ? INCOGNITO_TRUST_REASON
        : null;
  return {
    url,
    origin,
    error: errorType,
    code: certificateErrorCode(errorType),
    trustable: reason === null,
    reason,
    issuer: details?.issuer ?? null,
    subject: details?.subject ?? null,
    validFrom: details?.validFrom ?? null,
    validTo: details?.validTo ?? null,
    fingerprint256: details?.fingerprint256 ?? null,
    spki256: details?.spki256 ?? null,
  };
}

/** What the operator saw and asks to trust; the server refuses when the tab's failure differs. */
export interface ExpectedCertificate {
  readonly origin: string;
  readonly fingerprint256: string;
}

export type TrustOutcome = 'trusted' | 'not_trustable' | 'changed';

/**
 * Trusts the certificate the tab failed on (§5.10): checks it is the one the operator saw, stores
 * the record (with its SPKI hash), restarts the profile's partition so Chromium launches with the
 * new SPKI list, then loads this tab and every other tab of the profile that failed on the same
 * origin and certificate again.
 */
export async function trustTabCertificate(
  tabId: string,
  expected: ExpectedCertificate,
  internals: {
    readonly manager: BrowserTabManager['Service'];
    readonly certificates: Pick<CertificateDeps, 'insertTrust'>;
    readonly restartPartition: (profileId: string) => Promise<unknown>;
    readonly reload: (tabId: string) => Promise<unknown>;
  },
): Promise<TrustOutcome> {
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  const snapshot = await run(internals.manager.get(tabId));
  const failure = snapshot.certificateError;
  if (!failure?.trustable || failure.fingerprint256 === null || failure.spki256 === null) return 'not_trustable';
  if (failure.origin !== expected.origin || failure.fingerprint256 !== expected.fingerprint256.replaceAll(':', '').toLowerCase()) {
    return 'changed';
  }
  await internals.certificates.insertTrust({
    profileId: snapshot.profileId,
    origin: failure.origin,
    error: failure.error,
    fingerprint256: failure.fingerprint256,
    spki256: failure.spki256,
    issuer: failure.issuer ?? '',
    subject: failure.subject ?? '',
    validTo: failure.validTo,
  });
  const listed = (await run(internals.manager.list({ includeHidden: true }))).tabs;
  const affected = listed.filter(
    (tab) =>
      tab.profileId === snapshot.profileId &&
      tab.certificateError?.origin === failure.origin &&
      tab.certificateError.fingerprint256 === failure.fingerprint256,
  );
  for (const tab of affected) await run(Effect.ignore(internals.manager.setSiteState({ tabId: tab.tabId, certificateError: null })));
  await internals.restartPartition(snapshot.profileId);
  for (const tab of affected) await internals.reload(tab.tabId).catch(() => undefined);
  return 'trusted';
}
