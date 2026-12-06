/**
 * PAN-5493 W-3 (D-7, D-9, D-10, D-11): the `CertificateAuthority` port and its
 * `acme-client` adapter.
 *
 * The certificate manager gets every certificate through `CertificateAuthority.issue`.
 * The production adapter runs one ACME order with TLS-ALPN-01 only: a P-256 account key
 * created once, a new P-256 certificate key per order, and a CSR whose only identifier is
 * the relay hostname (so a renewal is exempt from Let's Encrypt's per-domain limit).
 * `acme-client`'s local challenge verification stays on (D-9): its pre-check dials the
 * hostname through public DNS and the relay before the CA validates, and a failure there
 * deactivates the authorization so Let's Encrypt never counts a failed validation.
 *
 * PAN-5495 (S-F): the same adapter also serves the Google Trust Services fallback CA. GTS
 * refuses a new ACME account without External Account Binding, so an authority built with
 * `externalAccount` first asks the CA whether its account key already has an account
 * (`onlyReturnExisting`, no EAB). Only when that fails does it fetch one EAB key from the
 * account service and register; an EAB key registers one account and GTS accounts do not
 * expire, so a machine normally uses one key ever (D-4). The GTS account key is its own file,
 * `acme-account-gts.pem`, so the two CA accounts stay unlinked (D-5). The fallback is off
 * whenever OVERDECK_ACME_DIRECTORY is set, so a staging or Pebble check never reaches a real
 * GTS order (D-2).
 *
 * Tests pass a fake `AcmeModule`; `loadAcmeCertificateAuthority` and
 * `loadGtsCertificateAuthority` refuse to import the real module under Vitest (D-11). Error messages carry the CA's text cut to 200
 * characters and never a key, certificate or key authorization.
 */
import { readFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

import { writeSecret } from './cert-store.js';

export interface ChallengeResponder {
  set(keyPem: string, certPem: string): void;
  clear(): void;
}

export interface IssuedPair {
  keyPem: string;
  certPem: string;
}

export interface CertificateAuthority {
  /** The CA id recorded in issued.json, e.g. 'acme-v02.api.letsencrypt.org'. */
  readonly id: string;
  issue(hostname: string, challenges: ChallengeResponder): Promise<IssuedPair>;
}

/** `fallback_unavailable` (PAN-5495 D-9): the GTS EAB key could not be obtained. */
export type CertificateAuthorityErrorCode = 'rate_limited' | 'order_failed' | 'bad_acme_directory' | 'fallback_unavailable';

export class CertificateAuthorityError extends Error {
  constructor(readonly code: CertificateAuthorityErrorCode, message: string) {
    super(message);
    this.name = 'CertificateAuthorityError';
  }
}

export type AcmeModule = Pick<typeof import('acme-client'), 'Client' | 'crypto'>;

export const LETS_ENCRYPT_DIRECTORY = 'https://acme-v02.api.letsencrypt.org/directory';
/** PAN-5495: the Google Trust Services production directory, the fallback CA. */
export const GOOGLE_TRUST_SERVICES_DIRECTORY = 'https://dv.acme-v02.api.pki.goog/directory';

/** A one-time EAB key for a new GTS ACME account (RFC 8555 §7.3.4). Never log it. */
export interface ExternalAccountKey {
  keyId: string;
  hmacKey: string;
}

const MAX_ERROR_CHARS = 200;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const BAD_DIRECTORY = 'OVERDECK_ACME_DIRECTORY must be an https:// URL (http:// only for a loopback host).';

/** D-10: the ACME directory, from OVERDECK_ACME_DIRECTORY or Let's Encrypt production. */
export function resolveAcmeDirectory(
  env: NodeJS.ProcessEnv,
): { ok: true; url: string; id: string } | { ok: false; problem: string } {
  const raw = env.OVERDECK_ACME_DIRECTORY?.trim() || LETS_ENCRYPT_DIRECTORY;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, problem: BAD_DIRECTORY };
  }
  if (url.username !== '' || url.password !== '') return { ok: false, problem: BAD_DIRECTORY };
  const secure = url.protocol === 'https:';
  const loopback = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  if (!secure && !loopback) return { ok: false, problem: BAD_DIRECTORY };
  return { ok: true, url: url.toString(), id: url.host };
}

/** PAN-5495 D-2: the fallback CA, or null (fallback off) while OVERDECK_ACME_DIRECTORY is set. */
export function resolveFallbackDirectory(env: NodeJS.ProcessEnv): { url: string; id: string } | null {
  if (env.OVERDECK_ACME_DIRECTORY?.trim()) return null;
  return { url: GOOGLE_TRUST_SERVICES_DIRECTORY, id: new URL(GOOGLE_TRUST_SERVICES_DIRECTORY).host };
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_CHARS);
}

function toAuthorityError(error: unknown): CertificateAuthorityError {
  if (error instanceof CertificateAuthorityError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code = /too many|rate ?limit/i.test(message) ? 'rate_limited' : 'order_failed';
  return new CertificateAuthorityError(code, message.slice(0, MAX_ERROR_CHARS));
}

async function loadOrCreateAccountKey(acme: AcmeModule, accountKeyPath: string): Promise<string> {
  try {
    return await readFile(accountKeyPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const key = (await acme.crypto.createPrivateEcdsaKey('P-256')).toString();
  await writeSecret(dirname(accountKeyPath), basename(accountKeyPath), key);
  return key;
}

export function createAcmeCertificateAuthority(opts: {
  acme: AcmeModule;
  directoryUrl: string;
  accountKeyPath: string;
  /** PAN-5495: the CA needs EAB; fetches one key when the account key has no account yet (D-4). */
  externalAccount?: () => Promise<ExternalAccountKey>;
}): CertificateAuthority {
  const { acme, directoryUrl, accountKeyPath } = opts;
  return {
    id: new URL(directoryUrl).host,
    async issue(hostname, challenges) {
      try {
        const accountKey = await loadOrCreateAccountKey(acme, accountKeyPath);
        const certKey = await acme.crypto.createPrivateEcdsaKey('P-256');
        const [, csr] = await acme.crypto.createCsr({ commonName: hostname, altNames: [hostname] }, certKey);
        let client = new acme.Client({ directoryUrl, accountKey });
        if (opts.externalAccount) {
          try {
            await client.createAccount({ onlyReturnExisting: true });
          } catch {
            let eab: ExternalAccountKey;
            try {
              eab = await opts.externalAccount();
            } catch (error) {
              throw error instanceof CertificateAuthorityError ? error : new CertificateAuthorityError('fallback_unavailable', errorText(error));
            }
            client = new acme.Client({ directoryUrl, accountKey, externalAccountBinding: { kid: eab.keyId, hmacKey: eab.hmacKey } });
            await client.createAccount({ termsOfServiceAgreed: true });
          }
        }
        const certPem = await client.auto({
          csr,
          termsOfServiceAgreed: true,
          challengePriority: ['tls-alpn-01'],
          challengeCreateFn: async (authz, challenge, keyAuthorization) => {
            const type: string = challenge.type;
            if (type !== 'tls-alpn-01') throw new Error(`unsupported ACME challenge type ${type}`);
            const [key, cert] = await acme.crypto.createAlpnCertificate(authz, keyAuthorization);
            challenges.set(key.toString(), cert.toString());
          },
          challengeRemoveFn: async () => {
            challenges.clear();
          },
        });
        return { keyPem: certKey.toString(), certPem };
      } catch (error) {
        throw toAuthorityError(error);
      }
    },
  };
}

/** D-11: build the production authority; refuses a real directory under Vitest. */
export async function loadAcmeCertificateAuthority(opts: {
  env: NodeJS.ProcessEnv;
  accountKeyPath: string;
  importAcme?: () => Promise<AcmeModule>;
}): Promise<CertificateAuthority> {
  const directory = resolveAcmeDirectory(opts.env);
  if (!directory.ok) throw new CertificateAuthorityError('bad_acme_directory', directory.problem);
  if (process.env.VITEST && opts.importAcme === undefined) {
    throw new CertificateAuthorityError('order_failed', 'Real ACME directories are disabled under Vitest.');
  }
  const importAcme = opts.importAcme ?? (async (): Promise<AcmeModule> => import('acme-client'));
  const acme = await importAcme();
  return createAcmeCertificateAuthority({ acme, directoryUrl: directory.url, accountKeyPath: opts.accountKeyPath });
}

/** PAN-5495: the Google Trust Services fallback authority; refuses while the fallback is off or under Vitest. */
export async function loadGtsCertificateAuthority(opts: {
  env: NodeJS.ProcessEnv;
  accountKeyPath: string;
  fetchEab: () => Promise<ExternalAccountKey>;
  importAcme?: () => Promise<AcmeModule>;
}): Promise<CertificateAuthority> {
  const fallback = resolveFallbackDirectory(opts.env);
  if (fallback === null) {
    throw new CertificateAuthorityError('fallback_unavailable', 'The Google Trust Services fallback is off while OVERDECK_ACME_DIRECTORY is set.');
  }
  if (process.env.VITEST && opts.importAcme === undefined) {
    throw new CertificateAuthorityError('order_failed', 'Real ACME directories are disabled under Vitest.');
  }
  const importAcme = opts.importAcme ?? (async (): Promise<AcmeModule> => import('acme-client'));
  const acme = await importAcme();
  return createAcmeCertificateAuthority({ acme, directoryUrl: fallback.url, accountKeyPath: opts.accountKeyPath, externalAccount: opts.fetchEab });
}
