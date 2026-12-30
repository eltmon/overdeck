/**
 * One account's vault (PAN-4297 D-3): the logic of the Durable Object `Vault`, without `cloudflare:workers`
 * so that unit tests can run it over node:sqlite. Its public methods are the object's RPC methods.
 *
 * Every method first charges the request budget; a method that writes then takes a machine place.
 */
import { HOSTED_HEADER_REF } from '../../../src/lib/vault/store/hosted-wire.ts';
import type { Entitlement } from '../../account/src/contract.ts';
import type { Env, VaultDeps } from './env.ts';
import { logFailure } from './log.ts';
import type { MachinePlaces } from './machines.ts';
import { MachineStore } from './machines.ts';
import { VaultMeta } from './meta.ts';
import type { CommitResult, ReserveResult } from './objects.ts';
import { ObjectStore } from './objects.ts';
import type { RefBatchPart, RefBatchResult, RefsPage } from './refs.ts';
import { RefStore } from './refs.ts';
import { BLOCK_UNITS, REQUEST_UNITS, UPLOAD_DEPOSIT_UNITS, WRITE_UNITS, budgetBase, dataUnits, takeUnits } from './request-budget.ts';
import { VAULT_SCHEMA } from './schema.ts';

/** The part of `DurableObjectStorage` a vault uses. */
export interface VaultStorage {
  sql: { exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): { toArray(): T[] } };
  transactionSync<T>(closure: () => T): T;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
}

/** Who asks, from the verified device token. */
export interface VaultCaller {
  userId: string;
  /** The machine: its environment id, or `device:<deviceId>` when the token has none (D-9). */
  holder: string;
  deviceId: string;
  entitlement: Entitlement;
}

/** The request budget is used up. */
export interface BudgetRefusal {
  status: 'request_budget';
  retryAfterS: number;
}

/** Why a write is refused before anything looks at it. */
export type WriteRefusal = BudgetRefusal | { status: 'machine_limit'; max: number };

export interface VaultState {
  status: 'ok';
  exists: boolean;
  vaultId: string | null;
  usedBytes: number;
  machines: MachinePlaces;
}

const KEYWRAP_SLOT = 'keywrap/v1';
/** How long the alarm waits after a failure. */
const ALARM_RETRY_MS = 60_000;

export class VaultHost {
  private readonly meta: VaultMeta;
  private readonly refs: RefStore;
  private readonly objects: ObjectStore;
  private readonly machines: MachineStore;
  /** Units that are stored as spent and not used yet. Lost when the Durable Object leaves memory. */
  private prepaid = 0;

  constructor(
    private readonly storage: VaultStorage,
    private readonly deps: VaultDeps,
    bindings: Pick<Env, 'BUCKET' | 'ACCOUNT'>,
  ) {
    for (const statement of VAULT_SCHEMA) storage.sql.exec(statement);
    this.meta = new VaultMeta(storage, deps.randomUUID);
    this.refs = new RefStore(storage, deps, this.meta);
    this.objects = new ObjectStore(storage, deps, this.meta, bindings.BUCKET);
    this.machines = new MachineStore(storage, bindings.ACCOUNT, deps.now);
  }

  async info(caller: VaultCaller): Promise<VaultState | BudgetRefusal> {
    const refusal = this.charge(caller, REQUEST_UNITS);
    if (refusal !== null) return refusal;
    const { vault_id, object_bytes, reserved_bytes } = this.meta.read()!;
    const header = this.storage.sql.exec('SELECT seq FROM vault_refs WHERE name = ?', HOSTED_HEADER_REF).toArray();
    return { status: 'ok', exists: header.length > 0, vaultId: vault_id, usedBytes: object_bytes + reserved_bytes, machines: this.machines.places(caller) };
  }

  async pullRefs(caller: VaultCaller, since: number, vault: string | null): Promise<({ status: 'ok' } & RefsPage) | BudgetRefusal> {
    const refusal = this.charge(caller, REQUEST_UNITS);
    if (refusal !== null) return refusal;
    const page = this.refs.pull(since, vault, this.meta.read()!.vault_id);
    const bytes = page.refs.reduce((sum, ref) => sum + ref.value.length, 0);
    return this.charge(caller, dataUnits(bytes)) ?? { status: 'ok', ...page };
  }

  async batchRefs(caller: VaultCaller, part: RefBatchPart): Promise<RefBatchResult | WriteRefusal> {
    const written = (ops: number): number => WRITE_UNITS * ops;
    const direct = part.commit && part.part === 0;
    const bytes = part.ops.reduce((sum, op) => sum + (op.value?.length ?? 0), 0);
    const units =
      REQUEST_UNITS +
      dataUnits(bytes) +
      (direct ? written(part.ops.filter((op) => op.value !== undefined).length) : written(part.ops.length)) +
      (part.commit && !direct ? written(this.refs.opsToCommit(part)) : 0);
    const refusal = await this.admitWrite(caller, units);
    if (refusal !== null) {
      this.refs.drop(part.batchId);
      return refusal;
    }
    const result = await this.refs.batch(part, caller.entitlement.storageBytesCap);
    if (result.status === 'staged') await this.armAlarm();
    return result;
  }

  async readKeywrap(caller: VaultCaller): Promise<{ status: 'ok'; value: Uint8Array | null } | BudgetRefusal> {
    const refusal = this.charge(caller, REQUEST_UNITS);
    if (refusal !== null) return refusal;
    const [row] = this.storage.sql.exec<{ value: ArrayBuffer }>('SELECT value FROM vault_slots WHERE name = ?', KEYWRAP_SLOT).toArray();
    return { status: 'ok', value: row ? new Uint8Array(row.value) : null };
  }

  /** Replaces the keywrap, or deletes it when `value` is null. The last write wins. */
  async writeKeywrap(caller: VaultCaller, value: Uint8Array | null): Promise<{ status: 'ok' } | WriteRefusal> {
    const refusal = await this.admitWrite(caller, REQUEST_UNITS + WRITE_UNITS);
    if (refusal !== null) return refusal;
    this.storage.transactionSync(() => {
      if (value === null) {
        this.storage.sql.exec('DELETE FROM vault_slots WHERE name = ?', KEYWRAP_SLOT);
        return;
      }
      this.storage.sql.exec('INSERT INTO vault_slots (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value', KEYWRAP_SLOT, value);
      this.meta.markWritten();
    });
    return { status: 'ok' };
  }

  async findObject(caller: VaultCaller, objectId: string): Promise<{ status: 'ok'; object: { key: string; size: number } | null } | BudgetRefusal> {
    return this.charge(caller, REQUEST_UNITS) ?? { status: 'ok', object: this.objects.find(objectId) };
  }

  /** The first step of an upload. An object that is there already needs neither a place nor room. */
  async reserveObject(caller: VaultCaller, objectId: string, size: number): Promise<ReserveResult | { status: 'exists' } | WriteRefusal> {
    const refusal = this.charge(caller, REQUEST_UNITS);
    if (refusal !== null) return refusal;
    if (this.objects.find(objectId) !== null) return { status: 'exists' };
    const full = await this.machines.claim(caller);
    if (full !== null) return { status: 'machine_limit', max: full.max };
    const result = this.storage.transactionSync(() => this.objects.reserve(objectId, size, caller.entitlement));
    if (result.status !== 'reserved') return result;
    const unpaid = this.charge(caller, UPLOAD_DEPOSIT_UNITS);
    if (unpaid !== null) {
      this.abandonUpload(result.uploadId);
      return unpaid;
    }
    await this.armAlarm();
    return result;
  }

  /** The last step of an upload: `size` is what R2 reports. */
  async commitObject(uploadId: string, size: number): Promise<CommitResult> {
    return this.storage.transactionSync(() => {
      const result = this.objects.commit(uploadId, size);
      if (result === 'committed') this.refundDeposit();
      return result;
    });
  }

  async abandonObject(uploadId: string): Promise<void> {
    this.abandonUpload(uploadId);
  }

  async alarm(): Promise<void> {
    let notBefore = 0;
    try {
      this.refs.dropExpired();
      await this.objects.expire();
    } catch (error) {
      // Not thrown: Cloudflare gives up an alarm after six failures.
      logFailure('alarm', error);
      notBefore = this.deps.now() + ALARM_RETRY_MS;
    }
    await this.armAlarm(notBefore);
  }

  private abandonUpload(uploadId: string): void {
    this.storage.transactionSync(() => this.objects.abandon(uploadId));
  }

  /** Sets the object's one alarm to the earliest thing that is due, unless it wakes before that anyway. */
  private async armAlarm(notBefore = 0): Promise<void> {
    const due = [this.refs.nextExpiry(), this.objects.nextExpiry()].filter((at) => at !== null);
    if (due.length === 0) return;
    const at = Math.max(Math.min(...due), notBefore);
    const current = await this.storage.getAlarm();
    if (current === null || at < current) await this.storage.setAlarm(at);
  }

  private async admitWrite(caller: VaultCaller, units: number): Promise<WriteRefusal | null> {
    const refusal = this.charge(caller, units);
    if (refusal !== null) return refusal;
    const full = await this.machines.claim(caller);
    return full === null ? null : { status: 'machine_limit', max: full.max };
  }

  /**
   * Charges the request budget. It stores a block as spent before the work and uses it up from memory. A
   * count that was stored afterwards would never charge a client that pauses until the object has left memory.
   */
  private charge(caller: VaultCaller, units: number): BudgetRefusal | null {
    const meta = this.meta.open(caller.userId);
    if (units > this.prepaid) {
      const block = Math.max(BLOCK_UNITS, units - this.prepaid);
      const base = budgetBase(caller.entitlement.vaultMaxMachines);
      const state = { spent: meta.budget_spent, at: meta.budget_at, base: meta.budget_base || base };
      const taken = takeUnits(state, base, meta.objects, this.deps.now(), block);
      if (!taken.ok) return { status: 'request_budget', retryAfterS: taken.retryAfterS };
      this.meta.saveBudget(taken.state);
      this.prepaid += block;
    }
    this.prepaid -= units;
    return null;
  }

  /** In the stored count and not in memory, which a long upload outlives. */
  private refundDeposit(): void {
    const meta = this.meta.read()!;
    this.meta.saveBudget({ spent: Math.max(0, meta.budget_spent - UPLOAD_DEPOSIT_UNITS), at: meta.budget_at, base: meta.budget_base });
  }
}
