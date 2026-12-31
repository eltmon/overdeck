/**
 * Session Vault backend on overdeck.ai, `overdeck://vault` (PAN-4297 WI-5).
 *
 * Refs are read from a local mirror (hosted-mirror.ts), which `refresh` and every write bring up to date;
 * objects and the keywrap are always asked for. A commit is sent once: when its answer is lost, the caller
 * gets VaultOfflineError and finds out at the next pull whether it landed.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readAccount, type AccountRecord } from '../../account/store.js';
import { vaultDir } from '../config.js';
import { HEADER_REF_NAME } from '../format.js';
import { HostedVaultClient } from './hosted-client.js';
import { HostedMirror, refVersion } from './hosted-mirror.js';
import { HOSTED_VAULT_BACKEND, OBJECT_MAX_BYTES, REF_VALUE_MAX_BYTES, type HostedBatchRequest, type HostedRefOp } from './hosted-wire.js';
import { refusal } from './refusals.js';
import {
  KEYWRAP_OBJECT_NAME,
  VaultOfflineError,
  VaultRefusedError,
  assertDistinctRefNames,
  assertNotSlotName,
  assertObjectId,
  assertRefName,
  assertSlotName,
  type CasResult,
  type RefOp,
  type VaultRef,
  type VaultStore,
} from './types.js';

const HOSTED_SCHEME = 'overdeck://';
const PART_MAX_OPS = 500;
/** Of JSON: the values in base64 and what is around them. */
const PART_MAX_CHARS = 4 * 1024 * 1024;
const PARALLEL_OBJECTS = 4;
const VERSION_PATTERN = /^[0-9a-f]{64}$/;

/** Whether `backend` is the vault on overdeck.ai. Throws for any other `overdeck://` address. */
export function isHostedBackend(backend: string): boolean {
  if (!backend.startsWith(HOSTED_SCHEME)) return false;
  if (backend !== HOSTED_VAULT_BACKEND) throw new Error(`The only vault address on overdeck.ai is ${HOSTED_VAULT_BACKEND}.`);
  return true;
}

/** `${OVERDECK_HOME}/vault/hosted`. */
export function hostedVaultDir(): string {
  return join(vaultDir(), 'hosted');
}

/** Whether this computer has a usable mirror, of whichever account. */
export async function hostedMirrorExists(): Promise<boolean> {
  return (await new HostedMirror(hostedVaultDir()).readState()) !== null;
}

/** For tests; production uses the defaults. */
export interface HostedStoreOptions {
  root?: string;
  account?: AccountRecord | null;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}

/** Runs `fn` for every item, `PARALLEL_OBJECTS` at a time; the first failure stops the rest. */
async function forEachParallel<T>(items: readonly T[], fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  const work = async (): Promise<void> => {
    while (next < items.length && !failed) {
      try {
        await fn(items[next++]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_OBJECTS }, work));
}

/** The requests of one batch; the last one commits. */
function batchParts(ops: ReadonlyArray<RefOp>): HostedBatchRequest[] {
  const batchId = randomUUID();
  const parts: HostedRefOp[][] = [[]];
  let chars = 0;
  for (const { name, expectedVersion, value } of ops) {
    const op: HostedRefOp = { name, expected: expectedVersion, ...(value === undefined ? {} : { value: Buffer.from(value).toString('base64') }) };
    const size = JSON.stringify(op).length;
    const last = parts.at(-1)!;
    if (last.length > 0 && (last.length === PART_MAX_OPS || chars + size > PART_MAX_CHARS)) {
      parts.push([op]);
      chars = size;
    } else {
      last.push(op);
      chars += size;
    }
  }
  return parts.map((part, index) => ({ batchId, part: index, ops: part, commit: index === parts.length - 1 }));
}

export class HostedVaultStore implements VaultStore {
  private constructor(
    private readonly mirror: HostedMirror,
    private readonly client: HostedVaultClient,
    private readonly githubId: number | null,
    private readonly signedIn: boolean,
  ) {}

  /** Asks the service only when there is no mirror yet, because the dashboard opens the vault for every status request. */
  static async open(options: HostedStoreOptions = {}): Promise<HostedVaultStore> {
    const account = options.account === undefined ? await readAccount() : options.account;
    const client = new HostedVaultClient(account, options.env, options.fetch);
    const store = new HostedVaultStore(new HostedMirror(options.root ?? hostedVaultDir()), client, account?.githubId ?? null, account !== null);
    if ((await store.mirrorState()) === null) await store.mirror.lock(() => store.pull());
    return store;
  }

  readRef(name: string): Promise<VaultRef | null> {
    return this.mirror.readRef(name);
  }

  listRefs(prefix: string): Promise<Array<{ name: string; version: string }>> {
    return this.mirror.listRefs(prefix);
  }

  async refresh(): Promise<void> {
    await this.mirror.lock(async () => {
      const hadHeader = (await this.readRef(HEADER_REF_NAME)) !== null;
      await this.pull();
      if (hadHeader && (await this.readRef(HEADER_REF_NAME)) === null) throw refusal({ code: 'vault-gone' });
    });
  }

  casRef(name: string, expectedVersion: string | null, value: Uint8Array): Promise<CasResult> {
    return this.casRefs([{ name, expectedVersion, value }]);
  }

  async casRefs(ops: ReadonlyArray<RefOp>): Promise<CasResult> {
    assertDistinctRefNames(ops);
    for (const { name, value } of ops) {
      assertRefName(name);
      if (value !== undefined && value.length > REF_VALUE_MAX_BYTES) throw refusal({ code: 'object-too-large', maxBytes: REF_VALUE_MAX_BYTES });
    }
    // No ref can have such a version, and the service takes it for a broken request.
    if (ops.some(({ expectedVersion }) => expectedVersion !== null && !VERSION_PATTERN.test(expectedVersion))) return 'conflict';

    const parts = batchParts(ops);
    // Without the lock: they change nothing and can take minutes.
    for (const part of parts.slice(0, -1)) await this.client.sendBatch(part);
    return this.mirror.lock(() => this.commit(parts.at(-1)!, ops));
  }

  async putObjects(objects: ReadonlyArray<{ id: string; bytes: Uint8Array }>): Promise<void> {
    for (const { id, bytes } of objects) {
      assertNotSlotName(id);
      assertObjectId(id);
      if (bytes.length > OBJECT_MAX_BYTES) throw refusal({ code: 'object-too-large', maxBytes: OBJECT_MAX_BYTES });
    }
    await forEachParallel(objects, async ({ id, bytes }) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        if ((await this.client.putObject(id, bytes)) === 'stored') return;
      }
      throw new VaultOfflineError('An upload to vault.overdeck.ai took too long');
    });
  }

  async getObject(id: string): Promise<Uint8Array | null> {
    assertObjectId(id);
    return id === KEYWRAP_OBJECT_NAME ? this.client.getKeywrap() : this.client.getObject(id);
  }

  async hasObjects(ids: readonly string[]): Promise<Set<string>> {
    for (const id of ids) assertObjectId(id);
    const present = new Set<string>();
    await forEachParallel(ids, async (id) => {
      if (id === KEYWRAP_OBJECT_NAME ? (await this.client.getKeywrap()) !== null : await this.client.hasObject(id)) present.add(id);
    });
    return present;
  }

  async discardUnpublished(): Promise<void> {
    // An object is stored at once.
  }

  async putSlot(name: string, bytes: Uint8Array | null): Promise<void> {
    assertSlotName(name);
    await this.client.setKeywrap(bytes);
  }

  /** The state of the mirror, or null when it is unusable or of another account. */
  private async mirrorState() {
    const state = await this.mirror.readState();
    return state !== null && this.signedIn && state.githubId !== this.githubId ? null : state;
  }

  /** Under the lock: brings the mirror up to date, from zero when it has no state or the vault is another one. */
  private async pull(fromZero = false): Promise<void> {
    const state = fromZero ? null : await this.mirrorState();
    let { vaultId, seq } = state ?? { vaultId: null, seq: 0 };
    let isNew = state === null;
    if (isNew) await this.mirror.startNext();
    for (;;) {
      await this.mirror.keepLock();
      const page = await this.client.pull(seq, vaultId);
      if (page.reset) {
        isNew = true;
        seq = 0;
        await this.mirror.startNext();
      }
      const refs = page.refs.map(({ name, value }) => ({ name, value: Buffer.from(value, 'base64') }));
      await (isNew ? this.mirror.writeNext(refs) : this.mirror.writeRefs(refs));
      vaultId = page.vaultId;
      seq = page.refs.at(-1)?.seq ?? seq;
      if (!page.more) break;
    }
    const next = { githubId: this.githubId, vaultId, seq };
    if (isNew) await this.mirror.finishNext(next);
    else if (seq !== state!.seq) await this.mirror.writeState(next);
  }

  /** Under the lock, so that no pull of this computer comes between the commit and its entry in the mirror. */
  private async commit(part: HostedBatchRequest, ops: ReadonlyArray<RefOp>): Promise<CasResult> {
    const result = await this.client.sendBatch(part);
    if (result === 'conflict') {
      await this.pull();
      if (await this.explainsConflict(ops)) return 'conflict';
      // The mirror holds what the service refused, so it is wrong, and without this the ref could never be written again.
      await this.pull(true);
      return 'conflict';
    }
    if (result === null) throw new Error('vault.overdeck.ai did not commit the last part of a batch');
    const state = await this.mirrorState();
    // Without a state the refs that are there can be of another account, so they get nothing.
    if (state !== null) {
      // Before the pull: one that fails later may already have brought a newer value of the same ref.
      await this.mirror.writeRefs(ops.flatMap(({ name, value }) => (value === undefined ? [] : [{ name, value }])));
      if (state.vaultId !== null && state.seq === result.prevSeq) {
        await this.mirror.writeState({ ...state, seq: result.seq });
        return 'ok';
      }
    }
    // Others wrote too, or this write made the vault. The commit is known to have landed, so a failure
    // here must not make the caller write it again; the next refresh pulls the rest.
    await this.pull().catch((error: unknown) => {
      if (!(error instanceof VaultOfflineError || error instanceof VaultRefusedError)) throw error;
    });
    return 'ok';
  }

  /** Whether the mirror now shows another version than the batch expected. */
  private async explainsConflict(ops: ReadonlyArray<RefOp>): Promise<boolean> {
    for (const { name, expectedVersion } of ops) {
      if (((await this.readRef(name))?.version ?? null) !== expectedVersion) return true;
    }
    return false;
  }
}
