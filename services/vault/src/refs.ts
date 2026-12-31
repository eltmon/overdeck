/**
 * The refs of one vault (PAN-4297 D-6, D-7): batches that change all their refs or none, and pulls of
 * what changed since a sequence number. Refs are never deleted, so a pull misses nothing.
 *
 * Every check and write of a batch happens in one `transactionSync` without an `await`, so parallel
 * requests cannot come between them. The version hashes are computed before it.
 */
import { BATCH_MAX_OPS, BATCH_TTL_MS, PULL_PAGE_MAX_BYTES, PULL_PAGE_MAX_REFS } from '../../../src/lib/vault/store/hosted-wire.ts';
import type { VaultDeps } from './env.ts';
import { sha256Hex } from './http.ts';
import type { VaultMeta } from './meta.ts';
import type { VaultStorage } from './vault-host.ts';

const REF_ALLOWANCE_MIN_BYTES = 64 * 1024 * 1024;
const REF_ALLOWANCE_SHARE = 64;
const HEADER_REF = 'h/header';
/** What a key rotation leaves of each ref that it moves to a new name: an encrypted note of about 100 bytes. */
const MARKER_MAX_BYTES = 256;

export interface RefWriteOp {
  name: string;
  /** null = the ref must not exist. */
  expected: string | null;
  /** Without it the op only checks. */
  value?: Uint8Array;
}

export interface RefBatchPart {
  batchId: string;
  part: number;
  ops: RefWriteOp[];
  commit: boolean;
}

export type RefBatchResult =
  | { status: 'staged' }
  | { status: 'committed'; prevSeq: number; seq: number }
  | { status: 'closed' }
  | { status: 'conflict' | 'duplicate' | 'expired' | 'too_many_ops' | 'ref_limit' };

/** What a plan allows. */
export interface RefLimits {
  bytes: number;
  /** Live refs. */
  refs: number;
}

export interface RefsPage {
  vaultId: string | null;
  reset: boolean;
  refs: Array<{ name: string; seq: number; value: Uint8Array }>;
  more: boolean;
}

/** An op with the version its value gets. */
interface HashedOp extends RefWriteOp {
  version: string | null;
}

/** What decides whether a batch stays within the limits. */
interface BatchSums {
  /** Bytes that the refs grow by. */
  growth: number;
  /** New refs. */
  created: number;
  /** Refs that get a value as small as a marker, without the header. */
  marked: number;
  /** Whether the header gets another value, as in a key rotation. */
  rotates: boolean;
}

interface BatchRow {
  parts: number;
  ops: number;
  created_at: number;
  [column: string]: SqlStorageValue;
}

/** Bytes of refs a plan may hold: refs do not count as storage, so that a full vault can still rotate its key (D-5). */
export function refAllowance(capBytes: number): number {
  return Math.max(REF_ALLOWANCE_MIN_BYTES, Math.floor(capBytes / REF_ALLOWANCE_SHARE));
}

export class RefStore {
  constructor(
    private readonly storage: VaultStorage,
    private readonly deps: VaultDeps,
    private readonly meta: VaultMeta,
  ) {}

  async batch(input: RefBatchPart, limits: RefLimits): Promise<RefBatchResult> {
    if (new Set(input.ops.map((op) => op.name)).size !== input.ops.length) {
      this.drop(input.batchId);
      return { status: 'duplicate' };
    }
    const ops: HashedOp[] = [];
    for (const op of input.ops) ops.push({ ...op, version: op.value === undefined ? null : await sha256Hex(op.value) });

    const direct = input.commit && input.part === 0;
    const result = this.storage.transactionSync((): RefBatchResult => {
      if (this.meta.isClosed()) return { status: 'closed' };
      if (direct) return this.commitDirect(ops, limits);
      const refusal = this.stage(input, ops, limits.bytes);
      if (refusal !== null) return { status: refusal };
      return input.commit ? this.commitStaged(input.batchId, limits) : { status: 'staged' };
    });
    if (!direct && result.status !== 'staged') this.drop(input.batchId);
    return result;
  }

  /** The number of ops that a part commits, with those staged before it. */
  opsToCommit(input: RefBatchPart): number {
    const staged = this.first<{ ops: number }>(`SELECT ops FROM vault_ref_parts WHERE batch_id = ? AND name = ''`, input.batchId)?.ops ?? 0;
    return input.ops.length + (input.part === 0 ? 0 : staged);
  }

  drop(batchId: string): void {
    this.storage.sql.exec('DELETE FROM vault_ref_parts WHERE batch_id = ?', batchId);
  }

  /** Drops batches whose first part is older than an hour. */
  dropExpired(): void {
    const expired = this.storage.sql
      .exec<{ batch_id: string }>(`SELECT batch_id FROM vault_ref_parts WHERE name = '' AND created_at <= ?`, this.deps.now() - BATCH_TTL_MS)
      .toArray();
    for (const { batch_id } of expired) this.drop(batch_id);
  }

  nextExpiry(): number | null {
    const at = this.first<{ at: number | null }>(`SELECT MIN(created_at) AS at FROM vault_ref_parts WHERE name = ''`)?.at ?? null;
    return at === null ? null : at + BATCH_TTL_MS;
  }

  pull(since: number, vault: string | null, vaultId: string | null): RefsPage {
    const reset = vault !== vaultId;
    const from = reset ? 0 : since;
    // The sizes first: a page of the largest refs would not fit into the memory of a Durable Object.
    const sizes = this.storage.sql
      .exec<{ seq: number; size: number }>('SELECT seq, length(value) AS size FROM vault_refs WHERE seq > ? ORDER BY seq LIMIT ?', from, PULL_PAGE_MAX_REFS + 1)
      .toArray();
    let count = 0;
    let bytes = 0;
    for (const { size } of sizes) {
      bytes += size;
      if (count === PULL_PAGE_MAX_REFS || (count > 0 && bytes > PULL_PAGE_MAX_BYTES)) break;
      count++;
    }
    if (count === 0) return { vaultId, reset, refs: [], more: false };
    const rows = this.storage.sql
      .exec<{ seq: number; name: string; value: ArrayBuffer }>('SELECT seq, name, value FROM vault_refs WHERE seq > ? AND seq <= ? ORDER BY seq', from, sizes[count - 1]!.seq)
      .toArray();
    return { vaultId, reset, refs: rows.map((row) => ({ name: row.name, seq: row.seq, value: new Uint8Array(row.value) })), more: count < sizes.length };
  }

  private first<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): T | null {
    return this.storage.sql.exec<T>(query, ...bindings).toArray()[0] ?? null;
  }

  /** The newest sequence number: the largest row id, because every write moves its ref to a new one. */
  private seq(): number {
    return this.first<{ seq: number | null }>('SELECT MAX(seq) AS seq FROM vault_refs')?.seq ?? 0;
  }

  private refBytes(): number {
    return this.meta.read()!.ref_bytes;
  }

  /**
   * How many live refs a batch adds, or null when it passes a limit. A vault above its limits after a
   * downgrade may still rewrite refs. A key rotation may also add its markers: each takes the place of a
   * live ref that the same batch writes under a new name, so the number of live refs stays the same.
   */
  private addedRefs({ growth, created, marked, rotates }: BatchSums, limits: RefLimits): number | null {
    const { refs, ref_bytes } = this.meta.read()!;
    if (growth > (rotates ? marked * MARKER_MAX_BYTES : 0) && ref_bytes + growth > limits.bytes) return null;
    const added = rotates ? Math.max(0, created - marked) : created;
    return added > 0 && refs + added > limits.refs ? null : added;
  }

  private commitDirect(ops: HashedOp[], limits: RefLimits): RefBatchResult {
    const sums: BatchSums = { growth: 0, created: 0, marked: 0, rotates: false };
    for (const op of ops) {
      const current = this.first<{ version: string; size: number }>('SELECT version, length(value) AS size FROM vault_refs WHERE name = ?', op.name);
      if ((current?.version ?? null) !== op.expected) return { status: 'conflict' };
      if (op.value === undefined) continue;
      sums.growth += op.value.length - (current?.size ?? 0);
      if (op.expected === null) sums.created++;
      else if (op.name === HEADER_REF) sums.rotates = op.version !== op.expected;
      else if (op.value.length <= MARKER_MAX_BYTES) sums.marked++;
    }
    const added = this.addedRefs(sums, limits);
    if (added === null) return { status: 'ref_limit' };
    const prevSeq = this.seq();
    let seq = prevSeq;
    for (const op of ops) {
      if (op.value === undefined) continue;
      this.storage.sql.exec(
        `INSERT INTO vault_refs (seq, name, version, value) VALUES (?, ?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET seq = excluded.seq, version = excluded.version, value = excluded.value`,
        ++seq,
        op.name,
        op.version,
        op.value,
      );
    }
    if (seq > prevSeq) this.count(added, sums.growth);
    return { status: 'committed', prevSeq, seq };
  }

  /** Adds one part to its batch; returns why not when it cannot. */
  private stage(input: RefBatchPart, ops: HashedOp[], allowance: number): 'expired' | 'duplicate' | 'too_many_ops' | 'ref_limit' | null {
    const { sql } = this.storage;
    this.dropExpired();
    if (input.part === 0) {
      this.drop(input.batchId);
      sql.exec(`INSERT INTO vault_ref_parts (batch_id, name, parts, ops, bytes, created_at) VALUES (?, '', 0, 0, 0, ?)`, input.batchId, this.deps.now());
    }
    const batch = this.first<BatchRow>(`SELECT parts, ops, created_at FROM vault_ref_parts WHERE batch_id = ? AND name = ''`, input.batchId);
    // Without this check, the last part of a batch that lost its first ones would commit alone.
    if (batch === null || batch.parts !== input.part) return 'expired';
    if (batch.ops + ops.length > BATCH_MAX_OPS) return 'too_many_ops';

    const bytes = ops.reduce((sum, op) => sum + (op.value?.length ?? 0), 0);
    const staged = this.first<{ bytes: number }>(`SELECT COALESCE(SUM(bytes), 0) AS bytes FROM vault_ref_parts WHERE name = ''`)!.bytes;
    // At least what is stored, so that a key rotation, which rewrites every ref, also works after a downgrade.
    const markers = (batch.ops + ops.length) * MARKER_MAX_BYTES;
    if (staged + bytes > Math.max(allowance, this.refBytes() + markers)) return 'ref_limit';

    for (const op of ops) {
      if (this.first('SELECT 1 AS found FROM vault_ref_parts WHERE batch_id = ? AND name = ?', input.batchId, op.name) !== null) return 'duplicate';
      sql.exec('INSERT INTO vault_ref_parts (batch_id, name, expected, version, value) VALUES (?, ?, ?, ?, ?)', input.batchId, op.name, op.expected, op.version, op.value ?? null);
    }
    sql.exec(`UPDATE vault_ref_parts SET parts = parts + 1, ops = ops + ?, bytes = bytes + ? WHERE batch_id = ? AND name = ''`, ops.length, bytes, input.batchId);
    return null;
  }

  /** Commits over the staged rows with SQL alone: together they may be larger than the memory. */
  private commitStaged(batchId: string, limits: RefLimits): RefBatchResult {
    const sums = this.first<{ wrong: number; growth: number; created: number; marked: number; rotates: number; first_id: number | null }>(
      `SELECT COALESCE(SUM(r.version IS NOT p.expected), 0) AS wrong,
              COALESCE(SUM(CASE WHEN p.value IS NULL THEN 0 ELSE length(p.value) - COALESCE(length(r.value), 0) END), 0) AS growth,
              COALESCE(SUM(p.value IS NOT NULL AND p.expected IS NULL), 0) AS created,
              COALESCE(SUM(p.value IS NOT NULL AND p.expected IS NOT NULL AND p.name <> '${HEADER_REF}' AND length(p.value) <= ${MARKER_MAX_BYTES}), 0) AS marked,
              COALESCE(MAX(p.name = '${HEADER_REF}' AND p.value IS NOT NULL AND p.expected IS NOT NULL AND p.version IS NOT p.expected), 0) AS rotates,
              MIN(CASE WHEN p.value IS NULL THEN NULL ELSE p.id END) AS first_id
       FROM vault_ref_parts p LEFT JOIN vault_refs r ON r.name = p.name
       WHERE p.batch_id = ? AND p.name <> ''`,
      batchId,
    )!;
    if (sums.wrong > 0) return { status: 'conflict' };
    const added = this.addedRefs({ ...sums, rotates: sums.rotates > 0 }, limits);
    if (added === null) return { status: 'ref_limit' };
    const prevSeq = this.seq();
    if (sums.first_id === null) return { status: 'committed', prevSeq, seq: prevSeq };
    // The staged row ids rise, so they give every ref its own number; gaps between them do no harm.
    this.storage.sql.exec(
      `INSERT INTO vault_refs (seq, name, version, value)
       SELECT ? + id, name, version, value FROM vault_ref_parts WHERE batch_id = ? AND name <> '' AND value IS NOT NULL
       ON CONFLICT (name) DO UPDATE SET seq = excluded.seq, version = excluded.version, value = excluded.value`,
      prevSeq + 1 - sums.first_id,
      batchId,
    );
    this.count(added, sums.growth);
    return { status: 'committed', prevSeq, seq: this.seq() };
  }

  private count(refs: number, bytes: number): void {
    this.meta.markWritten();
    if (refs !== 0 || bytes !== 0) this.meta.add({ refs, ref_bytes: bytes });
  }
}
