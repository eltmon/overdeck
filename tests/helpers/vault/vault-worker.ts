/**
 * The bundled vault Worker on real workerd, for vault integration tests (PAN-4297 WI-1).
 *
 * `startVaultWorker` bundles `services/vault` with `wrangler deploy --dry-run` and runs it in Miniflare
 * with an R2 bucket and an account stub that accepts `tokenFor(n)` for each configured user. A test
 * changes what the account service answers with `setUser`.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Entitlement } from '../../../services/account/src/contract.ts';

const execFileAsync = promisify(execFile);
const SERVICE_DIR = resolve(import.meta.dirname, '../../../services/vault');

// miniflare and wrangler are devDependencies of the services/vault workspace, not of the root.
const serviceRequire = createRequire(join(SERVICE_DIR, 'package.json'));
type MiniflareModule = typeof import('../../../services/vault/node_modules/miniflare');
type Miniflare = InstanceType<MiniflareModule['Miniflare']>;

export const FREE_ENTITLEMENT: Entitlement = {
  plan: 'free',
  storageBytesCap: 1024 ** 3,
  maxDevices: 3,
  relay: false,
  inbox: false,
  vaultMaxMachines: 2,
  lapse: null,
};

/** What the account stub knows about the holder of one device token. */
export interface VaultTestUser {
  userId: string;
  githubId: number;
  deviceId: string;
  environmentId: string;
  entitlement: Entitlement;
}

/** The device token of test user `n`. */
export const tokenFor = (n: number): string => 'odd_' + n.toString(16).padStart(64, '0');

export interface VaultWorker {
  readonly mf: Miniflare;
  /** `http://127.0.0.1:<port>` without a trailing slash. */
  readonly url: string;
  /** Creates the user of `tokenFor(n)` or changes the given fields; returns the token. */
  setUser(n: number, change?: Partial<VaultTestUser>): Promise<string>;
  /** Removes a device as the account page does: its token stops working and its machine place frees. */
  removeDevice(deviceId: string): Promise<void>;
  /** Asks the vault, as the account service's deletion job does, to delete an account's data: 200 or 503 with the error. */
  deleteAccount(userId: string): Promise<{ status: number; body: string }>;
  dispose(): Promise<void>;
}

const ACCOUNT_STUB = `
import { WorkerEntrypoint } from 'cloudflare:workers';
let users = {};
export class AccountRpc extends WorkerEntrypoint {
  async verifyDevice(token) {
    const user = users[token];
    return user ? { ok: true, githubLogin: 'user-' + user.githubId, ...user } : { ok: false, error: 'invalid_token' };
  }
  async deviceStatus(deviceId) {
    return Object.values(users).some((user) => user.deviceId === deviceId) ? { active: true } : { active: false, reason: 'device_revoked' };
  }
  async vaultEntitlement(userId) {
    const user = Object.values(users).find((candidate) => candidate.userId === userId);
    return user ? { ok: true, entitlement: user.entitlement } : { ok: false, error: 'account_deleted' };
  }
}
export default {
  async fetch(req, env) {
    if (new URL(req.url).pathname === '/delete') {
      try {
        return Response.json(await env.VAULT.deleteAccountData(await req.text()));
      } catch (error) {
        return new Response(error.message, { status: 503 });
      }
    }
    users = await req.json();
    return new Response(null, { status: 204 });
  },
};
`;

export async function startVaultWorker(): Promise<VaultWorker> {
  const dir = await mkdtemp(join(tmpdir(), 'overdeck-vault-worker-'));
  try {
    await execFileAsync(join(SERVICE_DIR, 'node_modules/wrangler/bin/wrangler.js'), ['deploy', '--dry-run', '--outdir', dir], {
      cwd: SERVICE_DIR,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
      maxBuffer: 16 * 1024 * 1024,
    });
    const bundle = await readFile(join(dir, 'index.js'), 'utf8');
    const { Miniflare } = serviceRequire('miniflare') as MiniflareModule;
    const mf = new Miniflare({
      workers: [
        {
          config: {
            name: 'overdeck-vault',
            compatibilityDate: '2026-09-01',
            manifest: { mainModule: 'index.js', modules: { 'index.js': { type: 'esm', contents: bundle } } },
            env: {
              VAULTS: { type: 'durable-object', worker: 'overdeck-vault', exportName: 'Vault' },
              BUCKET: { type: 'r2', name: 'overdeck-vault' },
              ACCOUNT: { type: 'worker', worker: 'account-stub', exportName: 'AccountRpc' },
            },
            exports: { Vault: { type: 'durable-object', storage: 'sqlite' } },
          },
        },
        {
          config: {
            name: 'account-stub',
            compatibilityDate: '2026-09-01',
            manifest: { mainModule: 'stub.js', modules: { 'stub.js': { type: 'esm', contents: ACCOUNT_STUB } } },
            env: { VAULT: { type: 'worker', worker: 'overdeck-vault', exportName: 'VaultRpc' } },
          },
        },
      ],
    });
    const url = String(await mf.ready).replace(/\/$/, '');
    const users: Record<string, VaultTestUser> = {};
    const publish = async () => {
      const stub = await mf.getWorker('account-stub');
      await stub.fetch('http://stub/', { method: 'POST', body: JSON.stringify(users) });
    };
    return {
      mf,
      url,
      async setUser(n, change = {}) {
        const token = tokenFor(n);
        users[token] = {
          ...(users[token] ?? { userId: `u-${n}`, githubId: n, deviceId: `d-${n}`, environmentId: `env-${n}`, entitlement: FREE_ENTITLEMENT }),
          ...change,
        };
        await publish();
        return token;
      },
      async removeDevice(deviceId) {
        for (const [token, user] of Object.entries(users)) if (user.deviceId === deviceId) delete users[token];
        await publish();
      },
      async deleteAccount(userId) {
        const res = await (await mf.getWorker('account-stub')).fetch('http://stub/delete', { method: 'POST', body: userId });
        return { status: res.status, body: await res.text() };
      },
      async dispose() {
        try {
          await mf.dispose();
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
