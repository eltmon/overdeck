// PAN-5491 (PAN-5058 S-B, D-10): the acme-client adapter behind ControlCertIssuer.
// main.ts passes the real acme-client module in; tests pass a fake object, so
// nothing under tests/ resolves acme-client (isolated linker) and no test
// touches the network. skipChallengeVerification is on because a Fly machine
// may not reach its own public IPv4.

import { readFile } from 'node:fs/promises';
import { type ChallengeStore, type ControlCertIssuer, writeSecretFile } from './control-tls.ts';

export type AcmeModule = Pick<typeof import('acme-client'), 'Client' | 'crypto'>;

export interface AcmeIssuerOptions {
  acme: AcmeModule;
  directoryUrl: string;
  email: string | null;
  accountKeyPath: string;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}

export function createAcmeIssuer(opts: AcmeIssuerOptions): ControlCertIssuer {
  const { acme, directoryUrl, email, accountKeyPath } = opts;

  async function loadAccountKey(): Promise<string> {
    try {
      return await readFile(accountKeyPath, 'utf8');
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
    const key = (await acme.crypto.createPrivateEcdsaKey('P-256')).toString();
    await writeSecretFile(accountKeyPath, key);
    return key;
  }

  return {
    async issue(hostname: string, challenges: ChallengeStore) {
      const client = new acme.Client({ directoryUrl, accountKey: await loadAccountKey() });
      const certKey = await acme.crypto.createPrivateEcdsaKey('P-256');
      const [, csr] = await acme.crypto.createCsr({ commonName: hostname, altNames: [hostname] }, certKey);
      const certPem = await client.auto({
        csr,
        ...(email === null ? {} : { email }),
        termsOfServiceAgreed: true,
        challengePriority: ['tls-alpn-01'],
        skipChallengeVerification: true,
        challengeCreateFn: async (authz, challenge, keyAuthorization) => {
          // acme-client's rfc8555 Challenge type lists only http-01 and dns-01.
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
    },
  };
}
