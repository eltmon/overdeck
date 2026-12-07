/**
 * PAN-5493 W-2 (D-4, D-5, D-6, D-8): the machine's relay certificate files.
 *
 * Everything lives in `<OVERDECK_HOME>/mcp-relay/` (mode 0700), every file mode 0600,
 * each written through a temporary sibling and a rename:
 *   - `acme-account.pem`  the ACME account key (created once by `acme.ts`)
 *   - `acme-account-gts.pem`  the Google Trust Services account key (PAN-5495 D-5)
 *   - `cert-key.pem`, `cert.pem`  the serving key and certificate chain, replaced as a pair
 *   - `issued.json`  every certificate this machine obtained (the S-G contract, D-6)
 *   - `acme-state.json`  the persisted back-off after a failed order (D-5), with the CA
 *     counters `primaryFailures` and `primaryRateLimited` (PAN-5495 D-7)
 *
 * A pair that does not parse, does not cover the hostname, has a mismatched key or has
 * expired loads as "no certificate". Nothing here logs or throws key or certificate text.
 * Async file calls only: this module runs inside the dashboard server.
 */
import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import tls from 'node:tls';

import { getOverdeckHome } from '../../paths.js';

export const RELAY_CERT_DIR = 'mcp-relay';
export const ACCOUNT_KEY_FILE = 'acme-account.pem';
export const GTS_ACCOUNT_KEY_FILE = 'acme-account-gts.pem';
export const CERT_KEY_FILE = 'cert-key.pem';
export const CERT_FILE = 'cert.pem';
export const ISSUED_FILE = 'issued.json';
export const ACME_STATE_FILE = 'acme-state.json';

export function relayCertDir(home: string = getOverdeckHome()): string {
  return join(home, RELAY_CERT_DIR);
}

async function ensureSecretDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
}

/** Write `text` to a fresh 0600 temporary sibling of `name` and return its path. */
async function stageSecret(dir: string, name: string, text: string): Promise<string> {
  const tmp = join(dir, `${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, text, { mode: 0o600 });
    await chmod(tmp, 0o600);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
  return tmp;
}

async function commitSecret(tmp: string, target: string): Promise<void> {
  try {
    await rename(tmp, target);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

/** D-8: write one secret file atomically (0700 directory, 0600 file, temp + rename). */
export async function writeSecret(dir: string, name: string, text: string): Promise<void> {
  await ensureSecretDir(dir);
  const tmp = await stageSecret(dir, name, text);
  await commitSecret(tmp, join(dir, name));
}

export interface CertificateFacts {
  serial: string;
  notBefore: number;
  notAfter: number;
}

export interface StoredCertificate extends CertificateFacts {
  context: tls.SecureContext;
}

/** Facts for a key/cert pair that parses, matches and covers hostname; null otherwise. */
export function inspectCertificate(keyPem: string, certPem: string, hostname: string): StoredCertificate | null {
  try {
    const cert = new X509Certificate(certPem);
    if (cert.checkHost(hostname) === undefined) return null;
    if (!cert.checkPrivateKey(createPrivateKey(keyPem))) return null;
    const notBefore = Date.parse(cert.validFrom);
    const notAfter = Date.parse(cert.validTo);
    if (Number.isNaN(notBefore) || Number.isNaN(notAfter)) return null;
    return {
      serial: cert.serialNumber.toLowerCase(),
      notBefore,
      notAfter,
      context: tls.createSecureContext({ key: keyPem, cert: certPem }),
    };
  } catch {
    return null;
  }
}

export async function loadRelayCertificate(dir: string, hostname: string, now: number): Promise<StoredCertificate | null> {
  let keyPem: string;
  let certPem: string;
  try {
    keyPem = await readFile(join(dir, CERT_KEY_FILE), 'utf8');
    certPem = await readFile(join(dir, CERT_FILE), 'utf8');
  } catch {
    return null;
  }
  const stored = inspectCertificate(keyPem, certPem, hostname);
  if (stored === null || now >= stored.notAfter) return null;
  return stored;
}

/**
 * Replace the key and certificate as a pair: stage both temporaries, then rename the key,
 * then the certificate. A crash between the renames leaves a mismatched pair, which loads
 * as "no certificate" and costs one order.
 */
export async function saveRelayCertificate(dir: string, keyPem: string, certPem: string): Promise<void> {
  await ensureSecretDir(dir);
  const keyTmp = await stageSecret(dir, CERT_KEY_FILE, keyPem);
  let certTmp: string;
  try {
    certTmp = await stageSecret(dir, CERT_FILE, certPem);
  } catch (error) {
    await unlink(keyTmp).catch(() => {});
    throw error;
  }
  try {
    await commitSecret(keyTmp, join(dir, CERT_KEY_FILE));
  } catch (error) {
    await unlink(certTmp).catch(() => {});
    throw error;
  }
  await commitSecret(certTmp, join(dir, CERT_FILE));
}

export interface IssuedEntry {
  hostname: string;
  serial: string;
  notBefore: string;
  notAfter: string;
  ca: string;
  obtainedAt: string;
}

const ISSUED_FIELDS = ['hostname', 'serial', 'notBefore', 'notAfter', 'ca', 'obtainedAt'] as const;

function isIssuedEntry(value: unknown): value is IssuedEntry {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return ISSUED_FIELDS.every((field) => typeof record[field] === 'string');
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

/** D-6: missing or unparsable → []; entries with a missing or non-string field are dropped. */
export async function readIssuedCertificates(dir: string): Promise<IssuedEntry[]> {
  const parsed = await readJson(join(dir, ISSUED_FILE));
  if (typeof parsed !== 'object' || parsed === null) return [];
  const certificates = (parsed as { certificates?: unknown }).certificates;
  if (!Array.isArray(certificates)) return [];
  return certificates.filter(isIssuedEntry).map((entry) => ({
    hostname: entry.hostname,
    serial: entry.serial,
    notBefore: entry.notBefore,
    notAfter: entry.notAfter,
    ca: entry.ca,
    obtainedAt: entry.obtainedAt,
  }));
}

/** Append one entry; entries are never removed. */
export async function recordIssuedCertificate(dir: string, entry: IssuedEntry): Promise<void> {
  const certificates = [...(await readIssuedCertificates(dir)), entry];
  await writeSecret(dir, ISSUED_FILE, JSON.stringify({ v: 1, certificates }, null, 2) + '\n');
}

export interface AcmeBackoffState {
  hostname: string;
  failures: number;
  retryAt: number;
  /** PAN-5495 D-7: failed primary-CA orders in a row since the last success. */
  primaryFailures: number;
  /** PAN-5495 D-7: one of those failures was `rate_limited`. */
  primaryRateLimited: boolean;
}

/** What writeAcmeState takes: the counters default to none, so S-D callers write a valid state. */
export type AcmeBackoffStateInput = Omit<AcmeBackoffState, 'primaryFailures' | 'primaryRateLimited'> &
  Partial<Pick<AcmeBackoffState, 'primaryFailures' | 'primaryRateLimited'>>;

/**
 * D-5: missing, unparsable, wrong version or wrong field types → null. PAN-5495 D-7: a missing or
 * wrongly typed CA counter reads as 0 / false, so a file written before the counters still reads.
 */
export async function readAcmeState(dir: string): Promise<AcmeBackoffState | null> {
  const parsed = await readJson(join(dir, ACME_STATE_FILE));
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (record.v !== 1) return null;
  const { hostname, failures, retryAt } = record;
  if (typeof hostname !== 'string') return null;
  if (typeof failures !== 'number' || !Number.isInteger(failures)) return null;
  if (typeof retryAt !== 'number' || !Number.isFinite(retryAt)) return null;
  const primaryFailures =
    typeof record.primaryFailures === 'number' && Number.isInteger(record.primaryFailures) && record.primaryFailures >= 0 ? record.primaryFailures : 0;
  return { hostname, failures, retryAt, primaryFailures, primaryRateLimited: record.primaryRateLimited === true };
}

/** Write the back-off state; `null` deletes the file (already gone is fine). */
export async function writeAcmeState(dir: string, state: AcmeBackoffStateInput | null): Promise<void> {
  if (state === null) {
    try {
      await unlink(join(dir, ACME_STATE_FILE));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return;
  }
  const body = {
    v: 1,
    hostname: state.hostname,
    failures: state.failures,
    retryAt: state.retryAt,
    primaryFailures: state.primaryFailures ?? 0,
    primaryRateLimited: state.primaryRateLimited ?? false,
  };
  await writeSecret(dir, ACME_STATE_FILE, JSON.stringify(body, null, 2) + '\n');
}
