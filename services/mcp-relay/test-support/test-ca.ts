// PAN-5491 (PAN-5058 S-B): a throwaway certificate authority for relay tests.
// Keys are generated at runtime and never written to disk or committed:
// GitHub push protection rejects committed key material, and a fresh key per
// run keeps tests honest. Lives inside services/mcp-relay/ because the
// isolated Bun linker resolves @peculiar/x509 only from this workspace.

import type { webcrypto } from 'node:crypto';
import * as x509 from '@peculiar/x509';

x509.cryptoProvider.set(globalThis.crypto);

export interface IssuedCert {
  keyPem: string;
  certPem: string;
}

export interface TestCa {
  caPem: string;
  issue(dnsNames: string[]): Promise<IssuedCert>;
  issueExpiring(dnsNames: string[], notAfter: Date): Promise<IssuedCert>;
}

const SIGNING_ALGORITHM = { name: 'ECDSA', hash: 'SHA-256' } as const;
const KEY_ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const DAY_MS = 24 * 60 * 60 * 1000;

async function generateKeys(): Promise<webcrypto.CryptoKeyPair> {
  return globalThis.crypto.subtle.generateKey(KEY_ALGORITHM, true, ['sign', 'verify']);
}

async function exportKeyPem(key: webcrypto.CryptoKey): Promise<string> {
  const pkcs8 = await globalThis.crypto.subtle.exportKey('pkcs8', key);
  return x509.PemConverter.encode(pkcs8, 'PRIVATE KEY');
}

function randomSerial(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[0] = bytes[0]! & 0x7f; // keep the serial positive
  return Buffer.from(bytes).toString('hex');
}

export async function makeTestCa(): Promise<TestCa> {
  const caKeys = await generateKeys();
  const now = Date.now();
  const caCert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: randomSerial(),
    name: 'CN=Overdeck MCP relay test CA',
    notBefore: new Date(now - 60_000),
    notAfter: new Date(now + 2 * DAY_MS),
    signingAlgorithm: SIGNING_ALGORITHM,
    keys: caKeys,
    extensions: [
      new x509.BasicConstraintsExtension(true, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
    ],
  });

  async function issueUntil(dnsNames: string[], notAfter: Date): Promise<IssuedCert> {
    if (dnsNames.length === 0) throw new Error('issue: at least one DNS name is required');
    const leafKeys = await generateKeys();
    const notBefore = new Date(Math.min(Date.now() - 60_000, notAfter.getTime() - 60_000));
    const cert = await x509.X509CertificateGenerator.create({
      serialNumber: randomSerial(),
      subject: `CN=${dnsNames[0]}`,
      issuer: caCert.subject,
      notBefore,
      notAfter,
      signingAlgorithm: SIGNING_ALGORITHM,
      publicKey: leafKeys.publicKey,
      signingKey: caKeys.privateKey,
      extensions: [
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
        new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
        new x509.SubjectAlternativeNameExtension(dnsNames.map((value) => ({ type: 'dns' as const, value }))),
      ],
    });
    return { keyPem: await exportKeyPem(leafKeys.privateKey), certPem: cert.toString('pem') };
  }

  return {
    caPem: caCert.toString('pem'),
    issue: (dnsNames) => issueUntil(dnsNames, new Date(Date.now() + DAY_MS)),
    issueExpiring: (dnsNames, notAfter) => issueUntil(dnsNames, notAfter),
  };
}
