import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type AcmeModule, createAcmeIssuer } from '../../../../services/mcp-relay/src/acme-issuer.ts';
import { type ChallengeStore, writeSecretFile } from '../../../../services/mcp-relay/src/control-tls.ts';

const CONTROL_HOST = 'mcp-relay.overdeck.ai';
const DIRECTORY = 'https://acme-staging-v02.api.letsencrypt.org/directory';

interface AutoOptions {
  csr: Buffer;
  email?: string;
  termsOfServiceAgreed?: boolean;
  challengePriority?: string[];
  skipChallengeVerification?: boolean;
  challengeCreateFn: (authz: unknown, challenge: { type: string }, keyAuthorization: string) => Promise<unknown>;
  challengeRemoveFn: (authz: unknown, challenge: { type: string }, keyAuthorization: string) => Promise<unknown>;
}

/** A fake acme-client module that records every call. */
function fakeAcme() {
  const calls = {
    keys: 0,
    clientOptions: [] as Array<{ directoryUrl: string; accountKey: string }>,
    csr: [] as Array<{ data: unknown; key: string }>,
    auto: [] as AutoOptions[],
  };
  const acme = {
    Client: class {
      constructor(options: { directoryUrl: string; accountKey: string }) {
        calls.clientOptions.push(options);
      }
      async auto(options: AutoOptions) {
        calls.auto.push(options);
        return 'ISSUED-CERT-PEM';
      }
    },
    crypto: {
      createPrivateEcdsaKey: async () => Buffer.from(`GENERATED-KEY-${++calls.keys}`),
      createCsr: async (data: unknown, key: Buffer) => {
        calls.csr.push({ data, key: key.toString() });
        return [key, Buffer.from('CSR')];
      },
      createAlpnCertificate: async () => [Buffer.from('ALPN-KEY'), Buffer.from('ALPN-CERT')],
    },
  };
  return { acme: acme as unknown as AcmeModule, calls };
}

function recordingStore() {
  const store = { sets: [] as Array<[string, string]>, clears: 0 } as {
    sets: Array<[string, string]>;
    clears: number;
  } & ChallengeStore;
  store.set = (key, cert) => store.sets.push([key, cert]);
  store.clear = () => {
    store.clears += 1;
  };
  return store;
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mcp-relay-acme-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('createAcmeIssuer (PAN-5491 W-8)', () => {
  it('orders with TLS-ALPN-01 only, agrees to the terms and omits a null email', async () => {
    const { acme, calls } = fakeAcme();
    const accountKeyPath = join(dir, 'control', 'account-key.pem');
    const issuer = createAcmeIssuer({ acme, directoryUrl: DIRECTORY, email: null, accountKeyPath });
    const issued = await issuer.issue(CONTROL_HOST, recordingStore());
    expect(calls.clientOptions).toEqual([{ directoryUrl: DIRECTORY, accountKey: 'GENERATED-KEY-1' }]);
    expect(calls.csr).toEqual([{ data: { commonName: CONTROL_HOST, altNames: [CONTROL_HOST] }, key: 'GENERATED-KEY-2' }]);
    const auto = calls.auto[0]!;
    expect(auto.challengePriority).toEqual(['tls-alpn-01']);
    expect(auto.skipChallengeVerification).toBe(true);
    expect(auto.termsOfServiceAgreed).toBe(true);
    expect('email' in auto).toBe(false);
    expect(issued).toEqual({ keyPem: 'GENERATED-KEY-2', certPem: 'ISSUED-CERT-PEM' });
  });

  it('passes a configured email', async () => {
    const { acme, calls } = fakeAcme();
    const issuer = createAcmeIssuer({ acme, directoryUrl: DIRECTORY, email: 'ops@example.com', accountKeyPath: join(dir, 'a.pem') });
    await issuer.issue(CONTROL_HOST, recordingStore());
    expect(calls.auto[0]!.email).toBe('ops@example.com');
  });

  it('creates a missing account key with mode 0600 and reuses an existing one', async () => {
    const { acme, calls } = fakeAcme();
    const accountKeyPath = join(dir, 'control', 'account-key.pem');
    const issuer = createAcmeIssuer({ acme, directoryUrl: DIRECTORY, email: null, accountKeyPath });
    await issuer.issue(CONTROL_HOST, recordingStore());
    expect(await readFile(accountKeyPath, 'utf8')).toBe('GENERATED-KEY-1');
    expect((await stat(accountKeyPath)).mode & 0o777).toBe(0o600);

    const reused = fakeAcme();
    await writeSecretFile(accountKeyPath, 'STORED-ACCOUNT-KEY');
    const again = createAcmeIssuer({ acme: reused.acme, directoryUrl: DIRECTORY, email: null, accountKeyPath });
    await again.issue(CONTROL_HOST, recordingStore());
    expect(reused.calls.clientOptions[0]!.accountKey).toBe('STORED-ACCOUNT-KEY');
    // Only the certificate key was generated.
    expect(reused.calls.keys).toBe(1);
    expect(calls.keys).toBe(2);
  });

  it('refuses challenges other than tls-alpn-01 and stores the ALPN certificate', async () => {
    const { acme, calls } = fakeAcme();
    const store = recordingStore();
    const issuer = createAcmeIssuer({ acme, directoryUrl: DIRECTORY, email: null, accountKeyPath: join(dir, 'a.pem') });
    await issuer.issue(CONTROL_HOST, store);
    const auto = calls.auto[0]!;
    await expect(auto.challengeCreateFn({}, { type: 'http-01' }, 'key-auth')).rejects.toThrow(/http-01/);
    expect(store.sets).toEqual([]);
    await auto.challengeCreateFn({}, { type: 'tls-alpn-01' }, 'key-auth');
    expect(store.sets).toEqual([['ALPN-KEY', 'ALPN-CERT']]);
    await auto.challengeRemoveFn({}, { type: 'tls-alpn-01' }, 'key-auth');
    expect(store.clears).toBe(1);
  });
});
