/** Test doubles for the vault Worker (PAN-4297): Durable Object storage over node:sqlite and an account stub. */
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { DeviceStatusResult, Entitlement, VaultEntitlementResult, VerifyResult } from '../../../../services/account/src/contract.ts';
import type { AccountBinding, Env, VaultDeps } from '../../../../services/vault/src/env.ts';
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
    async deleteAll() {
      for (const { name } of db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all()) db.exec(`DROP TABLE ${name as string}`);
      storage.alarmAt = null;
    },
    async getAlarm() {
      return storage.alarmAt;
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

/** An R2 bucket in memory. `calls` counts every use; `beforePut` lets a test hold an upload. */
export interface FakeBucket {
  readonly bucket: R2Bucket;
  readonly objects: Map<string, Uint8Array>;
  readonly calls: string[];
  beforePut: (key: string) => Promise<void>;
}

export function fakeBucket(): FakeBucket {
  const objects = new Map<string, Uint8Array>();
  const calls: string[] = [];
  const fake: FakeBucket = {
    objects,
    calls,
    beforePut: async () => {},
    bucket: {
      async put(key: string, body: ReadableStream) {
        calls.push(`put ${key}`);
        await fake.beforePut(key);
        const value = new Uint8Array(await new Response(body as BodyInit).arrayBuffer());
        objects.set(key, value);
        return { key, size: value.length };
      },
      async get(key: string) {
        calls.push(`get ${key}`);
        const value = objects.get(key);
        return value ? { key, size: value.length, body: new Response(value as BodyInit).body } : null;
      },
      async list({ prefix = '', limit = 1000 }: R2ListOptions) {
        calls.push(`list ${prefix}`);
        const keys: string[] = [];
        for (const key of objects.keys()) {
          if (keys.length === limit) break;
          if (key.startsWith(prefix)) keys.push(key);
        }
        return { objects: keys.map((key) => ({ key, size: objects.get(key)!.length })) };
      },
      async delete(keys: string | string[]) {
        for (const key of [keys].flat()) {
          calls.push(`delete ${key}`);
          objects.delete(key);
        }
      },
    } as unknown as R2Bucket,
  };
  return fake;
}

/** An account service that knows no devices. */
export const noAccount: AccountBinding = {
  verifyDevice: async () => ({ ok: false, error: 'invalid_token' }),
  deviceStatus: async () => ({ active: false, reason: 'unknown_device' }),
  vaultEntitlement: async () => ({ ok: false, error: 'account_deleted' }),
};

/** One vault without the Worker in front of it. */
export function testHost() {
  const storage = fakeStorage();
  const deps = testClock();
  const files = fakeBucket();
  return { storage, deps, files, host: new VaultHost(storage, deps, { BUCKET: files.bucket, ACCOUNT: noAccount }) };
}

export const callerOf = (over: Partial<VaultCaller> = {}): VaultCaller => ({ userId: 'u-1', holder: 'env-1', deviceId: 'd-1', entitlement: FREE, ...over });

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
  const files = fakeBucket();
  /** Devices that were removed on the account page. */
  const removed = new Set<string>();
  const env: Env = {
    ACCOUNT: {
      async verifyDevice(token: string): Promise<VerifyResult> {
        verified.push(token);
        const user = users.get(token);
        return user ? { ok: true, githubId: 1, githubLogin: 'someone', ...user } : { ok: false, error: 'invalid_token' };
      },
      async deviceStatus(deviceId: string): Promise<DeviceStatusResult> {
        return removed.has(deviceId) ? { active: false, reason: 'device_revoked' } : { active: true };
      },
      async vaultEntitlement(userId: string): Promise<VaultEntitlementResult> {
        const user = [...users.values()].find((candidate) => candidate.userId === userId);
        return user ? { ok: true, entitlement: user.entitlement } : { ok: false, error: 'account_deleted' };
      },
    },
    VAULTS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: (id: DurableObjectId) => {
        const name = String(id);
        opened.push(name);
        let host = hosts.get(name);
        if (!host) {
          const storage = storages.get(name) ?? fakeStorage();
          storages.set(name, storage);
          host = new VaultHost(storage, deps, { BUCKET: files.bucket, ACCOUNT: env.ACCOUNT });
          hosts.set(name, host);
        }
        return host;
      },
    },
    BUCKET: files.bucket,
  };
  const addUser = (n: number, over: Partial<TestUser> = {}): string => {
    users.set(tokenFor(n), { userId: `u-${n}`, deviceId: `d-${n}`, environmentId: `env-${n}`, entitlement: FREE, ...over });
    return tokenFor(n);
  };
  const request = (method: string, path: string, token: string | null, body?: unknown, headers: Record<string, string> = {}): Promise<Response> => {
    const raw = body === undefined ? undefined : body instanceof Uint8Array ? body : bytes(JSON.stringify(body));
    const all = { ...(token === null ? {} : { Authorization: `Bearer ${token}` }), ...(raw ? { 'Content-Length': String(raw.length) } : {}), ...headers };
    return handle(new Request(BASE + path, { method, headers: all, body: raw as BodyInit }), env);
  };
  /** Every Durable Object loses its memory, as after some seconds without a request. */
  const sleep = (): void => hosts.clear();
  const alarm = (userId: string): Promise<void> => {
    storages.get(userId)!.alarmAt = null;
    return hosts.get(userId)!.alarm();
  };
  /** What the account service's deletion job calls. */
  const deleteAccount = (userId: string): Promise<{ deleted: true }> => env.VAULTS.get(env.VAULTS.idFromName(userId)).deleteAccountData(userId);
  /** Rows per table, without the empty ones. */
  const rows = (userId: string): Record<string, number> => {
    const { db } = storages.get(userId)!;
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map((row) => row['name'] as string);
    return Object.fromEntries(tables.map((name) => [name, db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get()!['n'] as number]).filter(([, n]) => n !== 0));
  };
  return { deps, env, users, storages, files, removed, verified, opened, addUser, request, sleep, alarm, deleteAccount, rows };
}
