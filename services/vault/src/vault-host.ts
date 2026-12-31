/**
 * One account's vault (PAN-4297 D-3): the logic of the Durable Object `Vault`, without `cloudflare:workers`
 * so that unit tests can run it over node:sqlite. Its public methods are the object's RPC methods.
 *
 * Every method first charges the request budget; a method that writes then takes a machine place. While the
 * vault is being deleted they all answer `closed`.
 */
import { HOSTED_HEADER_REF } from '../../../src/lib/vault/store/hosted-wire.ts';
import type { Entitlement, VaultEntitlementResult } from '../../account/src/contract.ts';
import type { Env, VaultDeps } from './env.ts';
import { LAPSE_RETRY_MS, decideLapse } from './lapse.ts';
import { logFailure } from './log.ts';
import type { MachinePlaces } from './machines.ts';
import { MachineStore } from './machines.ts';
import { VaultMeta } from './meta.ts';
import type { CommitResult, ReserveResult } from './objects.ts';
import { ObjectStore } from './objects.ts';
import type { RefBatchPart, RefBatchResult, RefsPage } from './refs.ts';
import { RefStore, refAllowance } from './refs.ts';
import { BLOCK_UNITS, REQUEST_UNITS, UPLOAD_DEPOSIT_UNITS, WRITE_UNITS, budgetBase, dataUnits, maxRefs, takeUnits } from './request-budget.ts';
import { VAULT_SCHEMA } from './schema.ts';
import { CLOSED_MARK_MS, wipeObjects } from './wipe.ts';

/** The part of `DurableObjectStorage` a vault uses. */
export interface VaultStorage {
  sql: { exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): { toArray(): T[] } };
  transactionSync<T>(closure: () => T): T;
  deleteAll(): Promise<void>;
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

/** The request budget is used up, or the vault is being deleted. */
export type Refusal = { status: 'request_budget'; retryAfterS: number } | { status: 'closed' };

/** Why a write is refused before anything looks at it. */
export type WriteRefusal = Refusal | { status: 'machine_limit'; max: number };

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
  private hasSchema = false;

  constructor(
    private readonly storage: VaultStorage,
    private readonly deps: VaultDeps,
    private readonly bindings: Pick<Env, 'BUCKET' | 'ACCOUNT'>,
  ) {
    this.meta = new VaultMeta(storage, deps.randomUUID);
    this.refs = new RefStore(storage, deps, this.meta);
    this.objects = new ObjectStore(storage, deps, this.meta, bindings.BUCKET);
    this.machines = new MachineStore(storage, this.meta, bindings.ACCOUNT, deps.now);
  }

  async info(caller: VaultCaller): Promise<VaultState | Refusal> {
    const refusal = this.charge(caller, REQUEST_UNITS);
    if (refusal !== null) return refusal;
    const { vault_id, object_bytes, reserved_bytes } = this.meta.read()!;
    const header = this.storage.sql.exec('SELECT seq FROM vault_refs WHERE name = ?', HOSTED_HEADER_REF).toArray();
    return { status: 'ok', exists: header.length > 0, vaultId: vault_id, usedBytes: object_bytes + reserved_bytes, machines: this.machines.places(caller) };
  }

  async pullRefs(caller: VaultCaller, since: number, vault: string | null): Promise<({ status: 'ok' } & RefsPage) | Refusal> {
    const refusal = this.charge(caller, REQUEST_UNITS);
    if (refusal !== null) return refusal;
    const page = this.refs.pull(since, vault, this.meta.read()!.vault_id);
    const bytes = page.refs.reduce((sum, ref) => sum + ref.value.length, 0);
    return this.charge(caller, dataUnits(bytes)) ?? { status: 'ok', ...page };
  }

  async batchRefs(caller: VaultCaller, part: RefBatchPart): Promise<RefBatchResult | WriteRefusal> {
    this.ready();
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
    const { storageBytesCap, vaultMaxMachines } = caller.entitlement;
    const result = await this.refs.batch(part, { bytes: refAllowance(storageBytesCap), refs: maxRefs(vaultMaxMachines) });
    if (result.status === 'staged') await this.armAlarm();
    return result;
  }

  async readKeywrap(caller: VaultCaller): Promise<{ status: 'ok'; value: Uint8Array | null } | Refusal> {
    const refusal = this.charge(caller, REQUEST_UNITS);
    if (refusal !== null) return refusal;
    const [row] = this.storage.sql.exec<{ value: ArrayBuffer }>('SELECT value FROM vault_slots WHERE name = ?', KEYWRAP_SLOT).toArray();
    return { status: 'ok', value: row ? new Uint8Array(row.value) : null };
  }

  /** Replaces the keywrap, or deletes it when `value` is null. The last write wins. */
  async writeKeywrap(caller: VaultCaller, value: Uint8Array | null): Promise<{ status: 'ok' } | WriteRefusal> {
    const refusal = await this.admitWrite(caller, REQUEST_UNITS + WRITE_UNITS);
    if (refusal !== null) return refusal;
    return this.storage.transactionSync(() => {
      if (this.meta.isClosed()) return { status: 'closed' };
      if (value === null) {
        this.storage.sql.exec('DELETE FROM vault_slots WHERE name = ?', KEYWRAP_SLOT);
        return { status: 'ok' };
      }
      this.storage.sql.exec('INSERT INTO vault_slots (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value', KEYWRAP_SLOT, value);
      this.meta.markWritten();
      return { status: 'ok' };
    });
  }

  async findObject(caller: VaultCaller, objectId: string): Promise<{ status: 'ok'; object: { key: string; size: number } | null } | Refusal> {
    return this.charge(caller, REQUEST_UNITS) ?? { status: 'ok', object: this.objects.find(objectId) };
  }

  /** The first step of an upload. An object that is there already needs neither a place nor room. */
  async reserveObject(caller: VaultCaller, objectId: string, size: number): Promise<ReserveResult | { status: 'exists' } | WriteRefusal> {
    const refusal = this.charge(caller, REQUEST_UNITS);
    if (refusal !== null) return refusal;
    if (this.objects.find(objectId) !== null) return { status: 'exists' };
    const noPlace = await this.claimPlace(caller);
    if (noPlace !== null) return noPlace;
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
    this.ready();
    const result = this.storage.transactionSync(() => {
      const committed = this.objects.commit(uploadId, size);
      if (committed === 'committed') this.refundDeposit();
      return committed;
    });
    // For the lapse check that the first object above the free cap starts.
    if (result === 'committed') await this.armAlarm();
    return result;
  }

  async abandonObject(uploadId: string): Promise<void> {
    this.ready();
    this.abandonUpload(uploadId);
  }

  /**
   * Deletes the vault of a deleted account. It throws until nothing is left, because the account service
   * asks a holder that throws again; the alarm goes on in the meantime.
   */
  async deleteAccountData(userId: string): Promise<{ deleted: true }> {
    this.ready();
    if (this.meta.open(userId).emptied_at !== null) return { deleted: true };
    this.meta.close('account');
    let empty: boolean;
    try {
      empty = await this.wipe();
    } finally {
      await this.armAlarm();
    }
    if (!empty) throw new Error('vault deletion in progress');
    return { deleted: true };
  }

  async alarm(): Promise<void> {
    this.ready();
    let notBefore = 0;
    try {
      if (await this.removeMark()) return;
      if (!this.meta.isClosed()) {
        this.refs.dropExpired();
        await this.objects.expire();
        await this.checkLapse();
      }
      // Asked again: the lapse check may have closed the vault just now.
      if (this.meta.read()?.closing && this.meta.read()?.emptied_at === null) await this.wipe();
    } catch (error) {
      // Not thrown: Cloudflare gives up an alarm after six failures.
      logFailure('alarm', error);
      notBefore = this.deps.now() + ALARM_RETRY_MS;
    }
    await this.armAlarm(notBefore);
  }

  /** The tables, which a deleted account's vault no longer has. */
  private ready(): void {
    if (this.hasSchema) return;
    for (const statement of VAULT_SCHEMA) this.storage.sql.exec(statement);
    this.hasSchema = true;
  }

  /** One step of the deletion: a part of the objects, or after the last one all rows. Returns whether it is done. */
  private async wipe(): Promise<boolean> {
    if (!(await wipeObjects(this.bindings.BUCKET, `${this.meta.read()!.user_id}/`))) return false;
    this.storage.transactionSync(() => {
      for (const table of ['vault_refs', 'vault_ref_parts', 'vault_slots', 'vault_objects', 'vault_uploads', 'vault_machines']) {
        this.storage.sql.exec(`DELETE FROM ${table}`);
      }
      this.meta.finishClosing(this.deps.now());
    });
    return true;
  }

  /** Removes the last trace of a deleted account's vault, and what an upload may have stored after the deletion. */
  private async removeMark(): Promise<boolean> {
    const meta = this.meta.read();
    if (meta === null || meta.emptied_at === null || meta.emptied_at + CLOSED_MARK_MS > this.deps.now()) return false;
    if (!(await wipeObjects(this.bindings.BUCKET, `${meta.user_id}/`))) return false;
    await this.storage.deleteAll();
    this.hasSchema = false;
    this.prepaid = 0;
    return true;
  }

  private async checkLapse(): Promise<void> {
    const meta = this.meta.read();
    if (meta === null || meta.check_at === null || meta.check_at > this.deps.now()) return;
    let answer: VaultEntitlementResult;
    try {
      answer = await this.bindings.ACCOUNT.vaultEntitlement(meta.user_id);
    } catch (error) {
      logFailure('lapse check', error);
      this.meta.setCheck(this.deps.now() + LAPSE_RETRY_MS);
      return;
    }
    // Read again: objects may have come, or the account may have been deleted, while it asked.
    const decision = decideLapse(answer, this.meta.read()!.object_bytes, this.deps.now());
    if (decision === 'delete') this.meta.close('lapse');
    else this.meta.setCheck(decision.checkAt);
  }

  private abandonUpload(uploadId: string): void {
    this.storage.transactionSync(() => this.objects.abandon(uploadId));
  }

  /** Sets the object's one alarm to the earliest thing that is due, unless it wakes before that anyway. */
  private async armAlarm(notBefore = 0): Promise<void> {
    const meta = this.meta.read();
    const due = (
      meta?.closing ? [meta.emptied_at === null ? this.deps.now() : meta.emptied_at + CLOSED_MARK_MS] : [this.refs.nextExpiry(), this.objects.nextExpiry(), meta?.check_at ?? null]
    ).filter((at) => at !== null);
    if (due.length === 0) return;
    const at = Math.max(Math.min(...due), notBefore);
    const current = await this.storage.getAlarm();
    if (current === null || at < current) await this.storage.setAlarm(at);
  }

  private async admitWrite(caller: VaultCaller, units: number): Promise<WriteRefusal | null> {
    const refusal = this.charge(caller, units);
    if (refusal !== null) return refusal;
    return this.claimPlace(caller);
  }

  private async claimPlace(caller: VaultCaller): Promise<WriteRefusal | null> {
    const full = await this.machines.claim(caller);
    if (this.meta.isClosed()) return { status: 'closed' };
    return full === null ? null : { status: 'machine_limit', max: full.max };
  }

  /**
   * Charges the request budget. It stores a block as spent before the work and uses it up from memory. A
   * count that was stored afterwards would never charge a client that pauses until the object has left memory.
   */
  private charge(caller: VaultCaller, units: number): Refusal | null {
    this.ready();
    const meta = this.meta.open(caller.userId);
    if (meta.closing !== null) return { status: 'closed' };
    if (units > this.prepaid) {
      const block = Math.max(BLOCK_UNITS, units - this.prepaid);
      const base = budgetBase(caller.entitlement.vaultMaxMachines);
      const state = { spent: meta.budget_spent, at: meta.budget_at, base: meta.budget_base || base };
      const taken = takeUnits(state, base, meta.objects, meta.refs, this.deps.now(), block);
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
