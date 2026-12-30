/** Test doubles for the vault Worker (PAN-4297): Durable Object storage over node:sqlite and an account stub. */
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Entitlement, VerifyResult } from '../../../../services/account/src/contract.ts';
import type { Env, VaultDeps } from '../../../../services/vault/src/env.ts';
import { handle } from '../../../../services/vault/src/routes.ts';
import { VaultHost, type VaultCaller, type VaultStorage } from '../../../../services/vault/src/vault-host.ts';

export const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);
export const BASE = 'https://vault.test';
export const MIB = 1024 * 1024;

export const FREE: Entitlement = { plan: 'free', storageBytesCap: 1024 * MIB, maxDevices: 3, relay: false, inbox: false, vaultMaxMachines: 2, lapse: null };

export const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
export const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
export const b64 = (value: Uint8Array | string): string => Buffer.from(value).toString('base64');
export const tokenFor = (n: number): string => `odd_${n.toString(16).padStart(64, '0')}`;

export interface FakeStorage extends VaultStorage {
  readonly db: DatabaseSync;
  alarmAt: number | null;
}

export function fakeStorage(): FakeStorage {
  const db = new DatabaseSync(':memory:');
  const storage: FakeStorage = {
    db,
    alarmAt: null,
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const rows = db.prepare(query).all(...(bindings as Array<string | number | null | Uint8Array>));
        return { toArray: () => rows as never[] };
      },
    },
    transactionSync(closure) {
      db.exec('SAVEPOINT t');
      try {
        const value = closure();
        db.exec('RELEASE t');
        return value;
      } catch (error) {
        db.exec('ROLLBACK TO t');
        db.exec('RELEASE t');
        throw error;
      }
    },
    async setAlarm(at) {
      storage.alarmAt = at;
    },
  };
  return storage;
}

export interface TestClock extends VaultDeps {
  advance(ms: number): void;
}

export function testClock(): TestClock {
  let now = NOW;
  let ids = 0;
  return {
    now: () => now,
    randomUUID: () => `00000000-0000-4000-8000-${(++ids).toString(16).padStart(12, '0')}`,
    advance: (ms) => {
      now += ms;
    },
  };
}

export const callerOf = (over: Partial<VaultCaller> = {}): VaultCaller => ({ holder: 'env-1', deviceId: 'd-1', entitlement: FREE, ...over });

export interface TestUser {
  userId: string;
  deviceId: string;
  environmentId: string;
  entitlement: Entitlement;
}

/** The whole Worker without workerd: real routes and hosts, one storage per account. */
export function testWorker() {
  const deps = testClock();
  const users = new Map<string, TestUser>();
  const storages = new Map<string, FakeStorage>();
  const hosts = new Map<string, VaultHost>();
  const verified: string[] = [];
  /** Names of the Durable Objects that were asked for. */
  const opened: string[] = [];
  const env: Env = {
    ACCOUNT: {
      async verifyDevice(token: string): Promise<VerifyResult> {
        verified.push(token);
        const user = users.get(token);
        return user ? { ok: true, githubId: 1, githubLogin: 'someone', ...user } : { ok: false, error: 'invalid_token' };
      },
    },
    VAULTS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: (id: DurableObjectId) => {
        const name = String(id);
        opened.push(name);
        let host = hosts.get(name);
        if (!host) {
          const storage = fakeStorage();
          storages.set(name, storage);
          host = new VaultHost(storage, deps);
          hosts.set(name, host);
        }
        return host;
      },
    },
    BUCKET: new Proxy({}, {
      get() {
        throw new Error('R2 was read');
      },
    }) as R2Bucket,
  };
  const addUser = (n: number, over: Partial<TestUser> = {}): string => {
    users.set(tokenFor(n), { userId: `u-${n}`, deviceId: `d-${n}`, environmentId: `env-${n}`, entitlement: FREE, ...over });
    return tokenFor(n);
  };
  const request = (method: string, path: string, token: string | null, body?: unknown): Promise<Response> => {
    const raw = body === undefined ? undefined : body instanceof Uint8Array ? (body as BodyInit) : JSON.stringify(body);
    return handle(new Request(BASE + path, { method, headers: token === null ? {} : { Authorization: `Bearer ${token}` }, body: raw }), env);
  };
  return { deps, env, users, storages, verified, opened, addUser, request };
}
