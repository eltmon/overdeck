/**
 * PAN-5493 W-2: the relay certificate store. Real files in a temporary directory and
 * certificates from a runtime test CA; nothing here waits on a timer.
 */
import { X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { makeTestCa, type IssuedCert, type TestCa } from '../../../../../services/mcp-relay/test-support/test-ca.ts';
import {
  ACME_STATE_FILE,
  CERT_FILE,
  CERT_KEY_FILE,
  ISSUED_FILE,
  loadRelayCertificate,
  readAcmeState,
  readIssuedCertificates,
  recordIssuedCertificate,
  relayCertDir,
  saveRelayCertificate,
  writeAcmeState,
  type IssuedEntry,
} from '../../../../../src/lib/mcp/relay/cert-store.js';

const HOST = 'abcdefghijk2.mcp.overdeck.ai';
const OTHER_HOST = 'bcdefghijkl2.mcp.overdeck.ai';

let ca: TestCa;
let cert: IssuedCert;
let otherCert: IssuedCert;
let root: string;
let dir: string;

beforeAll(async () => {
  ca = await makeTestCa();
  cert = await ca.issue([HOST]);
  otherCert = await ca.issue([HOST]);
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'relay-cert-store-'));
  dir = relayCertDir(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function entry(serial: string): IssuedEntry {
  return {
    hostname: HOST,
    serial,
    notBefore: '2026-12-03T13:00:00.000Z',
    notAfter: '2027-03-03T13:00:00.000Z',
    ca: 'test-ca',
    obtainedAt: '2026-12-03T13:05:00.000Z',
  };
}

describe('relayCertDir', () => {
  it('is the mcp-relay directory under the home', () => {
    expect(relayCertDir('/home/x/.overdeck')).toBe(join('/home/x/.overdeck', 'mcp-relay'));
  });
});

describe('saveRelayCertificate / loadRelayCertificate', () => {
  it('loads a saved pair back with the lowercased serial, in a 0700 directory of 0600 files', async () => {
    await saveRelayCertificate(dir, cert.keyPem, cert.certPem);

    const loaded = await loadRelayCertificate(dir, HOST, Date.now());
    const x509 = new X509Certificate(cert.certPem);
    expect(loaded).not.toBeNull();
    expect(loaded?.serial).toBe(x509.serialNumber.toLowerCase());
    expect(loaded?.notBefore).toBe(Date.parse(x509.validFrom));
    expect(loaded?.notAfter).toBe(Date.parse(x509.validTo));
    expect(loaded?.context).toBeDefined();

    if (process.platform !== 'win32') {
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
      expect((await stat(join(dir, CERT_KEY_FILE))).mode & 0o777).toBe(0o600);
      expect((await stat(join(dir, CERT_FILE))).mode & 0o777).toBe(0o600);
    }
  });

  it('replaces an earlier pair', async () => {
    await saveRelayCertificate(dir, cert.keyPem, cert.certPem);
    await saveRelayCertificate(dir, otherCert.keyPem, otherCert.certPem);
    const loaded = await loadRelayCertificate(dir, HOST, Date.now());
    expect(loaded?.serial).toBe(new X509Certificate(otherCert.certPem).serialNumber.toLowerCase());
  });

  it('loads nothing from an empty directory', async () => {
    expect(await loadRelayCertificate(dir, HOST, Date.now())).toBeNull();
  });

  it('loads a key from another certificate as null', async () => {
    await saveRelayCertificate(dir, otherCert.keyPem, cert.certPem);
    expect(await loadRelayCertificate(dir, HOST, Date.now())).toBeNull();
  });

  it('loads a certificate for another hostname as null', async () => {
    const wrongHost = await ca.issue([OTHER_HOST]);
    await saveRelayCertificate(dir, wrongHost.keyPem, wrongHost.certPem);
    expect(await loadRelayCertificate(dir, HOST, Date.now())).toBeNull();
  });

  it('loads an expired certificate as null', async () => {
    const notAfter = new Date(Date.now() + 60 * 60 * 1000);
    const expiring = await ca.issueExpiring([HOST], notAfter);
    await saveRelayCertificate(dir, expiring.keyPem, expiring.certPem);
    expect(await loadRelayCertificate(dir, HOST, Date.now())).not.toBeNull();
    const notAfterMs = Date.parse(new X509Certificate(expiring.certPem).validTo);
    expect(await loadRelayCertificate(dir, HOST, notAfterMs + 1000)).toBeNull();
  });

  it('loads garbage files as null', async () => {
    await saveRelayCertificate(dir, 'not a key', 'not a certificate');
    expect(await loadRelayCertificate(dir, HOST, Date.now())).toBeNull();
  });
});

describe('issued.json', () => {
  it('reads two recorded entries back in order', async () => {
    await recordIssuedCertificate(dir, entry('0a'));
    await recordIssuedCertificate(dir, entry('0b'));
    const entries = await readIssuedCertificates(dir);
    expect(entries.map((e) => e.serial)).toEqual(['0a', '0b']);
    expect(entries[0]).toEqual(entry('0a'));

    const raw = JSON.parse(await readFile(join(dir, ISSUED_FILE), 'utf8')) as { v: number };
    expect(raw.v).toBe(1);
    if (process.platform !== 'win32') {
      expect((await stat(join(dir, ISSUED_FILE))).mode & 0o777).toBe(0o600);
    }
  });

  it('reads a missing file as an empty list', async () => {
    expect(await readIssuedCertificates(dir)).toEqual([]);
  });

  it('reads a file containing "not json" as an empty list', async () => {
    await recordIssuedCertificate(dir, entry('0a'));
    await writeFile(join(dir, ISSUED_FILE), 'not json');
    expect(await readIssuedCertificates(dir)).toEqual([]);
  });

  it('drops entries with a missing or non-string field', async () => {
    await recordIssuedCertificate(dir, entry('0a'));
    const bad = { ...entry('0b'), ca: 7 };
    const { ca: _ca, ...missing } = entry('0c');
    await writeFile(join(dir, ISSUED_FILE), JSON.stringify({ v: 1, certificates: [entry('0a'), bad, missing, null] }));
    expect((await readIssuedCertificates(dir)).map((e) => e.serial)).toEqual(['0a']);
  });
});

describe('acme-state.json', () => {
  it('round-trips a state with its CA counters', async () => {
    const state = { hostname: HOST, failures: 3, retryAt: 1_800_000_000_000, primaryFailures: 2, primaryRateLimited: true };
    await writeAcmeState(dir, state);
    expect(await readAcmeState(dir)).toEqual(state);
    const raw = JSON.parse(await readFile(join(dir, ACME_STATE_FILE), 'utf8')) as { v: number };
    expect(raw.v).toBe(1);
  });

  it('writes a state without CA counters as zero counters (PAN-5495 D-7)', async () => {
    await writeAcmeState(dir, { hostname: HOST, failures: 1, retryAt: 1 });
    expect(await readAcmeState(dir)).toEqual({ hostname: HOST, failures: 1, retryAt: 1, primaryFailures: 0, primaryRateLimited: false });
  });

  it('reads an S-D file without CA counters, and bad counters, as zero counters', async () => {
    await writeAcmeState(dir, { hostname: HOST, failures: 1, retryAt: 1 });
    await writeFile(join(dir, ACME_STATE_FILE), JSON.stringify({ v: 1, hostname: HOST, failures: 2, retryAt: 5 }));
    expect(await readAcmeState(dir)).toEqual({ hostname: HOST, failures: 2, retryAt: 5, primaryFailures: 0, primaryRateLimited: false });
    for (const primaryFailures of [-1, '2', 1.5]) {
      await writeFile(join(dir, ACME_STATE_FILE), JSON.stringify({ v: 1, hostname: HOST, failures: 2, retryAt: 5, primaryFailures, primaryRateLimited: 'yes' }));
      expect(await readAcmeState(dir)).toMatchObject({ primaryFailures: 0, primaryRateLimited: false });
    }
  });

  it('deletes the file on null, and a second null does not throw', async () => {
    await writeAcmeState(dir, { hostname: HOST, failures: 1, retryAt: 1 });
    await writeAcmeState(dir, null);
    expect(await readAcmeState(dir)).toBeNull();
    await expect(stat(join(dir, ACME_STATE_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(writeAcmeState(dir, null)).resolves.toBeUndefined();
  });

  it('reads a state with a non-integer failures field as null', async () => {
    await writeAcmeState(dir, { hostname: HOST, failures: 1, retryAt: 1 });
    await writeFile(join(dir, ACME_STATE_FILE), JSON.stringify({ v: 1, hostname: HOST, failures: 'x', retryAt: 1 }));
    expect(await readAcmeState(dir)).toBeNull();
  });

  it('reads a wrong version or an unparsable file as null', async () => {
    await writeAcmeState(dir, { hostname: HOST, failures: 1, retryAt: 1 });
    await writeFile(join(dir, ACME_STATE_FILE), JSON.stringify({ v: 2, hostname: HOST, failures: 1, retryAt: 1 }));
    expect(await readAcmeState(dir)).toBeNull();
    await writeFile(join(dir, ACME_STATE_FILE), 'not json');
    expect(await readAcmeState(dir)).toBeNull();
  });
});
