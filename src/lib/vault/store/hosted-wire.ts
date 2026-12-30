/**
 * The wire between `overdeck://vault` and the vault Worker (PAN-4297): every route shape, error code and
 * limit. `services/vault` imports this file by relative path, so it stays a leaf without imports.
 *
 * Refs and the keywrap reach the service encrypted. A ref version is the SHA-256 hex of the ref value,
 * and both sides compute it. Values are base64 in JSON.
 */

const KIB = 1024;
const MIB = 1024 * KIB;

/** The only backend string on overdeck.ai: one vault per account. */
export const HOSTED_VAULT_BACKEND = 'overdeck://vault';
/** `HEADER_REF_NAME` of `format.ts`: a vault exists once this ref does. */
export const HOSTED_HEADER_REF = 'h/header';

export const REF_VALUE_MAX_BYTES = 1.5 * MIB;
export const REQUEST_MAX_BYTES = 6 * MIB;
export const BATCH_PART_MAX_OPS = 1_000;
export const BATCH_MAX_OPS = 100_000;
/** Parts that were not committed this long after the first one are dropped. */
export const BATCH_TTL_MS = 60 * 60 * 1000;
export const PULL_PAGE_MAX_REFS = 1_000;
export const PULL_PAGE_MAX_BYTES = 4 * MIB;
export const KEYWRAP_MAX_BYTES = 8 * KIB;

/** `GET /v1/vault`. */
export interface HostedVaultInfo {
  exists: boolean;
  /** `overdeck://vault` when the vault exists, else null. */
  vaultRef: string | null;
  /** Random; a new one after the vault was emptied. Null before the first write. */
  vaultId: string | null;
  usedBytes: number;
  capBytes: number;
  /** Computers that save to the vault; `max` null = no limit. `mayWrite` is about the asking one. */
  machines: { used: number; max: number | null; mayWrite: boolean };
  /** Ms since epoch; only while an ended plan has left data above the free cap at risk. */
  lapse: { lapsedAt: number; graceEndsAt: number; deletesAt: number } | null;
}

export interface HostedRef {
  name: string;
  seq: number;
  /** Base64. */
  value: string;
}

/**
 * `GET /v1/refs?since=<seq>&vault=<vaultId>`: refs in `seq` order. With `reset` the server ignored
 * `since`, because `vault` is not the current vault: the reader drops what it has. While `more` is
 * true, ask again with the last `seq` and the returned `vaultId`.
 */
export interface HostedRefsPage {
  vaultId: string | null;
  reset: boolean;
  refs: HostedRef[];
  more: boolean;
}

export interface HostedRefOp {
  name: string;
  /** The version the ref must have; null = it must not exist. */
  expected: string | null;
  /** Base64. Without it the op only checks the version. */
  value?: string;
}

/**
 * `POST /v1/refs/batch`. A large batch goes in several requests with one `batchId` and `part` 0, 1, 2…;
 * nothing changes until the one with `commit: true`, which changes all refs together. Answers 202 for a
 * staged part, 200 `HostedBatchCommitted`, or 412 when a version is wrong; then nothing was written. 409
 * `batch_expired` means that not all earlier parts are there. Every refusal drops the parts.
 */
export interface HostedBatchRequest {
  /** A UUID. */
  batchId: string;
  part: number;
  ops: HostedRefOp[];
  commit: boolean;
}

export interface HostedBatchCommitted {
  /** The newest sequence number before the batch. A reader that was at it is now at `seq`. */
  prevSeq: number;
  seq: number;
}

/** The `error` field of every answer that is not 2xx. */
export type HostedErrorCode =
  | 'invalid_token'
  | 'device_revoked'
  | 'account_deleted'
  | 'grant_expired'
  | 'account_unavailable'
  | 'rate_limited'
  | 'not_found'
  | 'method_not_allowed'
  | 'invalid_request'
  | 'request_too_large'
  | 'ref_too_large'
  | 'keywrap_too_large'
  | 'conflict'
  | 'batch_expired'
  | 'ref_limit'
  | 'not_configured'
  | 'internal_error';
