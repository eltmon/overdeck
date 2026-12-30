/**
 * One account's vault (PAN-4297 D-3): the logic of the Durable Object `Vault`, without `cloudflare:workers`
 * so that unit tests can run it over node:sqlite. Its public methods are the object's RPC methods.
 */
import { HOSTED_HEADER_REF } from '../../../src/lib/vault/store/hosted-wire.ts';
import type { Entitlement } from '../../account/src/contract.ts';
import type { VaultDeps } from './env.ts';
import type { RefBatchPart, RefBatchResult, RefsPage } from './refs.ts';
import { RefStore } from './refs.ts';
import { VAULT_SCHEMA } from './schema.ts';

/** The part of `DurableObjectStorage` a vault uses. */
export interface VaultStorage {
  sql: { exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): { toArray(): T[] } };
  transactionSync<T>(closure: () => T): T;
  setAlarm(at: number): Promise<void>;
}

/** Who asks, from the verified device token. */
export interface VaultCaller {
  /** The machine: its environment id, or `device:<deviceId>` when the token has none (D-9). */
  holder: string;
  deviceId: string;
  entitlement: Entitlement;
}

export interface VaultState {
  exists: boolean;
  vaultId: string | null;
  usedBytes: number;
  machines: { used: number; max: number | null; mayWrite: boolean };
}

const KEYWRAP_SLOT = 'keywrap/v1';

export class VaultHost {
  private readonly refs: RefStore;

  constructor(
    private readonly storage: VaultStorage,
    private readonly deps: VaultDeps,
  ) {
    for (const statement of VAULT_SCHEMA) storage.sql.exec(statement);
    this.refs = new RefStore(storage, deps, () => this.ensureVault());
  }

  async info(caller: VaultCaller): Promise<VaultState> {
    const meta = this.meta();
    const header = this.storage.sql.exec('SELECT seq FROM vault_refs WHERE name = ?', HOSTED_HEADER_REF).toArray();
    return { exists: header.length > 0, vaultId: meta?.vault_id ?? null, usedBytes: meta?.object_bytes ?? 0, machines: this.machines(caller) };
  }

  async pullRefs(_caller: VaultCaller, since: number, vault: string | null): Promise<RefsPage> {
    return this.refs.pull(since, vault, this.meta()?.vault_id ?? null);
  }

  async batchRefs(caller: VaultCaller, part: RefBatchPart): Promise<RefBatchResult> {
    return this.refs.batch(part, caller.entitlement.storageBytesCap);
  }

  async readKeywrap(_caller: VaultCaller): Promise<Uint8Array | null> {
    const [row] = this.storage.sql.exec<{ value: ArrayBuffer }>('SELECT value FROM vault_slots WHERE name = ?', KEYWRAP_SLOT).toArray();
    return row ? new Uint8Array(row.value) : null;
  }

  /** Replaces the keywrap, or deletes it when `value` is null. The last write wins. */
  async writeKeywrap(_caller: VaultCaller, value: Uint8Array | null): Promise<void> {
    this.storage.transactionSync(() => {
      if (value === null) {
        this.storage.sql.exec('DELETE FROM vault_slots WHERE name = ?', KEYWRAP_SLOT);
        return;
      }
      this.ensureVault();
      this.storage.sql.exec('INSERT INTO vault_slots (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value', KEYWRAP_SLOT, value);
    });
  }

  async alarm(): Promise<void> {
    await this.refs.expireParts();
  }

  private meta(): { vault_id: string; object_bytes: number } | null {
    return this.storage.sql.exec<{ vault_id: string; object_bytes: number }>('SELECT vault_id, object_bytes FROM vault_meta').toArray()[0] ?? null;
  }

  private ensureVault(): void {
    if (this.meta() === null) this.storage.sql.exec('INSERT INTO vault_meta (id, vault_id) VALUES (1, ?)', this.deps.randomUUID());
  }

  /** The places of saving machines. After a downgrade the oldest ones count (D-9). */
  private machines(caller: VaultCaller): VaultState['machines'] {
    const max = caller.entitlement.vaultMaxMachines;
    const holders = this.storage.sql.exec<{ holder: string }>('SELECT holder FROM vault_machines ORDER BY since, holder').toArray().map((row) => row.holder);
    const mayWrite = max === null || holders.length < max || holders.slice(0, max).includes(caller.holder);
    return { used: holders.length, max, mayWrite };
  }
}
