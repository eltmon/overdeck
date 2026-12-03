/**
 * PAN-5493 W-3: the CertificateAuthority port's acme-client adapter, driven by a fake
 * acme module that records its calls. The real module and any network directory are
 * never used.
 */
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CertificateAuthorityError,
  createAcmeCertificateAuthority,
  LETS_ENCRYPT_DIRECTORY,
  loadAcmeCertificateAuthority,
  resolveAcmeDirectory,
  type AcmeModule,
  type ChallengeResponder,
} from '../../../../../src/lib/mcp/relay/acme.js';

const HOST = 'abcdefghijk2.mcp.overdeck.ai';
const DIRECTORY = 'https://ca.test/directory';
const ISSUED_CERT = '-----FAKE ISSUED CERT-----';

interface AutoOptions {
  challengeCreateFn: (authz: unknown, challenge: { type: string }, keyAuthorization: string) => Promise<unknown>;
  challengeRemoveFn: (authz: unknown, challenge: { type: string }, keyAuthorization: string) => Promise<unknown>;
  [key: string]: unknown;
}

interface FakeAcme {
  module: AcmeModule;
  keysCreated: string[];
  clientOptions: Array<Record<string, unknown>>;
  autoOptions: AutoOptions[];
  csrData: Array<Record<string, unknown>>;
  /** Replaces the default auto behavior (return ISSUED_CERT). */
  auto?: (opts: AutoOptions) => Promise<string>;
}

function fakeAcme(): FakeAcme {
  const fake: FakeAcme = {
    module: undefined as unknown as AcmeModule,
    keysCreated: [],
    clientOptions: [],
    autoOptions: [],
    csrData: [],
  };
  class Client {
    constructor(opts: Record<string, unknown>) {
      fake.clientOptions.push(opts);
    }
    async auto(opts: AutoOptions): Promise<string> {
      fake.autoOptions.push(opts);
      return fake.auto ? fake.auto(opts) : ISSUED_CERT;
    }
  }
  const crypto = {
    createPrivateEcdsaKey: async (curve: string): Promise<Buffer> => {
      const key = `fake-key-${fake.keysCreated.length + 1}-${curve}`;
      fake.keysCreated.push(key);
      return Buffer.from(key);
    },
    createCsr: async (data: Record<string, unknown>, key: Buffer): Promise<[Buffer, Buffer]> => {
      fake.csrData.push(data);
      return [key, Buffer.from('fake-csr')];
    },
    createAlpnCertificate: async (): Promise<[Buffer, Buffer]> => [Buffer.from('alpn-key'), Buffer.from('alpn-cert')],
  };
  fake.module = { Client, crypto } as unknown as AcmeModule;
  return fake;
}

function recordingResponder(): ChallengeResponder & { sets: Array<[string, string]>; clears: number } {
  const responder = {
    sets: [] as Array<[string, string]>,
    clears: 0,
    set(keyPem: string, certPem: string) {
      responder.sets.push([keyPem, certPem]);
    },
    clear() {
      responder.clears += 1;
    },
  };
  return responder;
}

let root: string;
let accountKeyPath: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'relay-acme-'));
  accountKeyPath = join(root, 'mcp-relay', 'acme-account.pem');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('createAcmeCertificateAuthority', () => {
  it('orders TLS-ALPN-01 only, with verification on, no email, and a CSR for exactly the hostname', async () => {
    const fake = fakeAcme();
    const authority = createAcmeCertificateAuthority({ acme: fake.module, directoryUrl: DIRECTORY, accountKeyPath });
    expect(authority.id).toBe('ca.test');

    const pair = await authority.issue(HOST, recordingResponder());

    expect(pair).toEqual({ keyPem: 'fake-key-2-P-256', certPem: ISSUED_CERT });
    expect(fake.clientOptions).toEqual([{ directoryUrl: DIRECTORY, accountKey: 'fake-key-1-P-256' }]);
    expect(fake.csrData).toEqual([{ commonName: HOST, altNames: [HOST] }]);
    const auto = fake.autoOptions[0]!;
    expect(auto.challengePriority).toEqual(['tls-alpn-01']);
    expect(auto.termsOfServiceAgreed).toBe(true);
    expect('skipChallengeVerification' in auto).toBe(false);
    expect('email' in auto).toBe(false);
  });

  it('creates the account key once with mode 0600 and reuses it', async () => {
    const fake = fakeAcme();
    const authority = createAcmeCertificateAuthority({ acme: fake.module, directoryUrl: DIRECTORY, accountKeyPath });

    await authority.issue(HOST, recordingResponder());
    if (process.platform !== 'win32') {
      expect((await stat(accountKeyPath)).mode & 0o777).toBe(0o600);
    }
    await authority.issue(HOST, recordingResponder());

    // One account key, then one certificate key per order.
    expect(fake.keysCreated).toEqual(['fake-key-1-P-256', 'fake-key-2-P-256', 'fake-key-3-P-256']);
    expect(fake.clientOptions.map((o) => o.accountKey)).toEqual(['fake-key-1-P-256', 'fake-key-1-P-256']);
  });

  it('answers only tls-alpn-01 challenges, through the responder', async () => {
    const fake = fakeAcme();
    const responder = recordingResponder();
    let http01: unknown = null;
    fake.auto = async (opts) => {
      http01 = await opts.challengeCreateFn({}, { type: 'http-01' }, 'ka').then(
        () => 'resolved',
        (error: unknown) => error,
      );
      await opts.challengeCreateFn({}, { type: 'tls-alpn-01' }, 'ka');
      expect(responder.sets).toEqual([['alpn-key', 'alpn-cert']]);
      await opts.challengeRemoveFn({}, { type: 'tls-alpn-01' }, 'ka');
      return ISSUED_CERT;
    };
    const authority = createAcmeCertificateAuthority({ acme: fake.module, directoryUrl: DIRECTORY, accountKeyPath });

    await authority.issue(HOST, responder);

    expect(http01).toBeInstanceOf(Error);
    expect((http01 as Error).message).toBe('unsupported ACME challenge type http-01');
    expect(responder.sets).toEqual([['alpn-key', 'alpn-cert']]);
    expect(responder.clears).toBe(1);
  });

  it('maps a rate-limit refusal to rate_limited', async () => {
    const fake = fakeAcme();
    fake.auto = async () => {
      throw new Error('too many certificates (5) already issued for this exact set of identifiers');
    };
    const authority = createAcmeCertificateAuthority({ acme: fake.module, directoryUrl: DIRECTORY, accountKeyPath });
    await expect(authority.issue(HOST, recordingResponder())).rejects.toMatchObject({
      name: 'CertificateAuthorityError',
      code: 'rate_limited',
    });
  });

  it('maps any other error to order_failed with a message of at most 200 characters', async () => {
    const fake = fakeAcme();
    fake.auto = async () => {
      throw new Error('x'.repeat(500));
    };
    const authority = createAcmeCertificateAuthority({ acme: fake.module, directoryUrl: DIRECTORY, accountKeyPath });
    const error = await authority.issue(HOST, recordingResponder()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CertificateAuthorityError);
    expect((error as CertificateAuthorityError).code).toBe('order_failed');
    expect((error as CertificateAuthorityError).message).toBe('x'.repeat(200));
  });
});

describe('resolveAcmeDirectory', () => {
  it('defaults to Let\'s Encrypt production', () => {
    expect(resolveAcmeDirectory({})).toEqual({
      ok: true,
      url: LETS_ENCRYPT_DIRECTORY,
      id: 'acme-v02.api.letsencrypt.org',
    });
  });

  it('accepts staging and a loopback http directory', () => {
    const staging = resolveAcmeDirectory({ OVERDECK_ACME_DIRECTORY: 'https://acme-staging-v02.api.letsencrypt.org/directory' });
    expect(staging).toMatchObject({ ok: true, id: 'acme-staging-v02.api.letsencrypt.org' });
    expect(resolveAcmeDirectory({ OVERDECK_ACME_DIRECTORY: 'http://127.0.0.1:14000/dir' })).toMatchObject({
      ok: true,
      id: '127.0.0.1:14000',
    });
    expect(resolveAcmeDirectory({ OVERDECK_ACME_DIRECTORY: 'http://localhost:14000/dir' }).ok).toBe(true);
    expect(resolveAcmeDirectory({ OVERDECK_ACME_DIRECTORY: 'http://[::1]:14000/dir' }).ok).toBe(true);
  });

  it.each(['http://example.com/dir', 'ftp://x', 'https://u:p@ca.test/dir', 'not a url'])('refuses %s', (value) => {
    const result = resolveAcmeDirectory({ OVERDECK_ACME_DIRECTORY: value });
    expect(result).toEqual({
      ok: false,
      problem: 'OVERDECK_ACME_DIRECTORY must be an https:// URL (http:// only for a loopback host).',
    });
  });
});

describe('loadAcmeCertificateAuthority', () => {
  it('refuses under Vitest when no module is injected', async () => {
    await expect(loadAcmeCertificateAuthority({ env: {}, accountKeyPath })).rejects.toMatchObject({
      code: 'order_failed',
      message: 'Real ACME directories are disabled under Vitest.',
    });
  });

  it('builds an authority from an injected module', async () => {
    const fake = fakeAcme();
    const authority = await loadAcmeCertificateAuthority({ env: {}, accountKeyPath, importAcme: async () => fake.module });
    expect(authority.id).toBe('acme-v02.api.letsencrypt.org');
  });

  it('refuses a non-https directory with bad_acme_directory', async () => {
    const fake = fakeAcme();
    await expect(
      loadAcmeCertificateAuthority({
        env: { OVERDECK_ACME_DIRECTORY: 'http://example.com' },
        accountKeyPath,
        importAcme: async () => fake.module,
      }),
    ).rejects.toMatchObject({ code: 'bad_acme_directory' });
  });
});
