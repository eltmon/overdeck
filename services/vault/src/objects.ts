/**
 * The object table of one vault (PAN-4297 D-3 to D-5). An upload reserves its bytes here, the Worker
 * streams the body to R2 under a key that only this upload uses, and then commits the size R2 reports.
 * The first commit of an object id wins. The Durable Object decides both steps, so parallel uploads
 * cannot pass the cap together.
 */
import { OBJECT_MIN_CHARGE_BYTES, UPLOAD_TTL_MS } from '../../../src/lib/vault/store/hosted-wire.ts';
import { FREE_STORAGE_CAP_BYTES, quotaDecision, type Entitlement } from '../../account/src/contract.ts';
import type { VaultDeps } from './env.ts';
import { LAPSE_CHECK_MS } from './lapse.ts';
import type { VaultMeta } from './meta.ts';
import type { VaultStorage } from './vault-host.ts';

const EXPIRE_BATCH = 1_000;

export interface Upload {
  uploadId: string;
  /** Where the Worker stores the body in R2. */
  key: string;
}

export type ReserveResult = ({ status: 'reserved' } & Upload) | { status: 'quota_exceeded'; capBytes: number; usedBytes: number };

/** `exists`: another upload of the same object was first. After anything but `committed` the Worker deletes its key. */
export type CommitResult = 'committed' | 'exists' | 'expired';

interface UploadRow {
  upload_id: string;
  object_id: string;
  bytes: number;
  created_at: number;
  [column: string]: SqlStorageValue;
}

const chargedBytes = (size: number): number => Math.max(size, OBJECT_MIN_CHARGE_BYTES);

export class ObjectStore {
  constructor(
    private readonly storage: VaultStorage,
    private readonly deps: VaultDeps,
    private readonly meta: VaultMeta,
    private readonly bucket: R2Bucket,
  ) {}

  find(objectId: string): { key: string; size: number } | null {
    const [row] = this.storage.sql.exec<{ upload_id: string; size: number }>('SELECT upload_id, size FROM vault_objects WHERE object_id = ?', objectId).toArray();
    return row ? { key: this.key(objectId, row.upload_id), size: row.size } : null;
  }

  reserve(objectId: string, size: number, entitlement: Entitlement): ReserveResult {
    const { object_bytes, reserved_bytes } = this.meta.read()!;
    const bytes = chargedBytes(size);
    const decision = quotaDecision(entitlement, object_bytes + reserved_bytes, bytes);
    if (!decision.allowed) return { status: 'quota_exceeded', capBytes: decision.capBytes, usedBytes: decision.usedBytes };
    const uploadId = this.deps.randomUUID();
    this.storage.sql.exec('INSERT INTO vault_uploads (upload_id, object_id, bytes, created_at) VALUES (?, ?, ?, ?)', uploadId, objectId, bytes, this.deps.now());
    this.meta.add({ reserved_bytes: bytes });
    return { status: 'reserved', uploadId, key: this.key(objectId, uploadId) };
  }

  commit(uploadId: string, size: number): CommitResult {
    const upload = this.upload(uploadId);
    // By time and not only by row: the alarm may be deleting the key at this moment.
    if (this.meta.isClosed() || upload === null || upload.created_at <= this.deps.now() - UPLOAD_TTL_MS || chargedBytes(size) > upload.bytes) return 'expired';
    this.release(upload);
    if (this.find(upload.object_id) !== null) return 'exists';
    this.storage.sql.exec('INSERT INTO vault_objects (object_id, upload_id, size) VALUES (?, ?, ?)', upload.object_id, uploadId, size);
    this.meta.add({ objects: 1, object_bytes: chargedBytes(size) });
    this.meta.markWritten();
    const { object_bytes, check_at } = this.meta.read()!;
    if (check_at === null && object_bytes > FREE_STORAGE_CAP_BYTES) this.meta.setCheck(this.deps.now() + LAPSE_CHECK_MS);
    return 'committed';
  }

  /** Gives back the bytes of an upload whose key the Worker has deleted. */
  abandon(uploadId: string): void {
    const upload = this.upload(uploadId);
    if (upload !== null) this.release(upload);
  }

  /** Deletes the keys of uploads that are over their time, and only then gives their bytes back. */
  async expire(): Promise<void> {
    const expired = this.storage.sql
      .exec<UploadRow>('SELECT * FROM vault_uploads WHERE created_at <= ? LIMIT ?', this.deps.now() - UPLOAD_TTL_MS, EXPIRE_BATCH)
      .toArray();
    if (expired.length === 0) return;
    await this.bucket.delete(expired.map((row) => this.key(row.object_id, row.upload_id)));
    this.storage.transactionSync(() => {
      // Read again: the Worker may have abandoned one of them in the meantime.
      for (const { upload_id } of expired) this.abandon(upload_id);
    });
  }

  nextExpiry(): number | null {
    const at = this.storage.sql.exec<{ at: number | null }>('SELECT MIN(created_at) AS at FROM vault_uploads').toArray()[0]?.at ?? null;
    return at === null ? null : at + UPLOAD_TTL_MS;
  }

  private upload(uploadId: string): UploadRow | null {
    return this.storage.sql.exec<UploadRow>('SELECT * FROM vault_uploads WHERE upload_id = ?', uploadId).toArray()[0] ?? null;
  }

  private release(upload: UploadRow): void {
    this.storage.sql.exec('DELETE FROM vault_uploads WHERE upload_id = ?', upload.upload_id);
    this.meta.add({ reserved_bytes: -upload.bytes });
  }

  private key(objectId: string, uploadId: string): string {
    return `${this.meta.read()!.user_id}/${objectId}/${uploadId}`;
  }
}
