/** A signed-in computer that uses the bundled vault Worker, for the tests of `overdeck://vault` (PAN-4297). */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountRecord } from '../../../src/lib/account/store.js';
import { HostedVaultStore, type HostedStoreOptions } from '../../../src/lib/vault/store/hosted.js';
import type { VaultWorker } from './vault-worker.ts';

export const accountFor = (token: string, githubId = 1): AccountRecord => ({
  v: 1,
  baseUrl: 'https://account.overdeck.ai',
  accessToken: token,
  deviceId: 'd',
  label: 'Linux device',
  githubLogin: 'someone',
  githubId,
  signedInAt: '2026-12-30T00:00:00.000Z',
});

export interface TestMachine {
  root: string;
  /** `<METHOD> <path>` of every request, without the query. */
  requests: string[];
  /** Replaces the network; `fetch` until a test sets it. */
  network: typeof fetch;
  open(over?: HostedStoreOptions): Promise<HostedVaultStore>;
}

/** Opens stores with their own mirror folder below `parent`. */
export function hostedMachine(worker: Pick<VaultWorker, 'url'>, token: string, parent = tmpdir()): TestMachine {
  const machine: TestMachine = {
    root: mkdtempSync(join(parent, 'pan-vault-hosted-')),
    requests: [],
    network: fetch,
    open: (over = {}) =>
      HostedVaultStore.open({
        root: machine.root,
        account: accountFor(token),
        env: { OVERDECK_VAULT_URL: worker.url },
        fetch: (input, init) => {
          machine.requests.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`);
          return machine.network(input, init);
        },
        ...over,
      }),
  };
  return machine;
}
