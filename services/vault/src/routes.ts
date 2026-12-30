/**
 * Routes of the vault Worker (PAN-4297 WI-1).
 *
 * An object body never passes through the Durable Object: it streams between the client and R2.
 *
 * Order per request: path → 404; method → 405; limit per address, token shape → 401, limit per token,
 * `ACCOUNT.verifyDevice` → 401 or 403; then the handler. Storage is not touched before the token is
 * verified, and the Durable Object is always the one of the token's own account.
 */
import {
  BATCH_PART_MAX_OPS,
  HOSTED_OBJECT_PATH,
  HOSTED_VAULT_BACKEND,
  KEYWRAP_MAX_BYTES,
  OBJECT_MAX_BYTES,
  REF_VALUE_MAX_BYTES,
  REQUEST_MAX_BYTES,
  type HostedBatchCommitted,
  type HostedMachineRefusal,
  type HostedQuotaRefusal,
  type HostedRefsPage,
  type HostedVaultInfo,
} from '../../../src/lib/vault/store/hosted-wire.ts';
import { OBJECT_ID_PATTERN, REF_NAME_PATTERN } from '../../../src/lib/vault/store/types.ts';
import type { VerifyResult } from '../../account/src/contract.ts';
import type { Env, VaultStub } from './env.ts';
import { binary, decodeBase64, encodeBase64, json, noContent, readBody, refuse, sha256Hex } from './http.ts';
import { logFailure } from './log.ts';
import type { RefBatchPart, RefWriteOp } from './refs.ts';
import type { VaultCaller, WriteRefusal } from './vault-host.ts';

interface RouteContext {
  env: Env;
  vault: VaultStub;
  caller: VaultCaller;
  /** The last segment of an object route. */
  objectId: string;
}

type Handler = (req: Request, rc: RouteContext) => Promise<Response>;

const DEVICE_BEARER_RE = /^Bearer (odd_[0-9a-f]{64})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VERSION_RE = /^[0-9a-f]{64}$/;
const SEQ_RE = /^\d{1,15}$/;

function limited(refusal: WriteRefusal): Response {
  if (refusal.status === 'closed') return refuse(503, 'vault_closed', { 'Retry-After': '60' });
  if (refusal.status === 'request_budget') return refuse(429, 'request_budget', { 'Retry-After': String(refusal.retryAfterS) });
  return json({ error: 'machine_limit', max: refusal.max } satisfies HostedMachineRefusal, 403);
}

const vaultInfo: Handler = async (_req, { vault, caller }) => {
  const state = await vault.info(caller);
  if (state.status !== 'ok') return limited(state);
  return json({
    exists: state.exists,
    vaultRef: state.exists ? HOSTED_VAULT_BACKEND : null,
    vaultId: state.vaultId,
    usedBytes: state.usedBytes,
    capBytes: caller.entitlement.storageBytesCap,
    machines: state.machines,
    lapse: caller.entitlement.lapse,
  } satisfies HostedVaultInfo);
};

const pullRefs: Handler = async (req, { vault, caller }) => {
  const query = new URL(req.url).searchParams;
  const since = query.get('since') ?? '0';
  if (!SEQ_RE.test(since)) return refuse(400, 'invalid_request');
  const page = await vault.pullRefs(caller, Number(since), query.get('vault'));
  if (page.status !== 'ok') return limited(page);
  return json({
    vaultId: page.vaultId,
    reset: page.reset,
    refs: page.refs.map((ref) => ({ name: ref.name, seq: ref.seq, value: encodeBase64(ref.value) })),
    more: page.more,
  } satisfies HostedRefsPage);
};

/** The batch part of a request body, or why it is refused. */
function parseBatch(body: Uint8Array): RefBatchPart | 'invalid_request' | 'ref_too_large' {
  let input: Partial<Record<keyof RefBatchPart, unknown>> | null;
  try {
    input = JSON.parse(new TextDecoder().decode(body)) as typeof input;
  } catch {
    return 'invalid_request';
  }
  if (typeof input !== 'object' || input === null) return 'invalid_request';
  const { batchId, part, ops, commit } = input;
  if (typeof batchId !== 'string' || !UUID_RE.test(batchId) || typeof commit !== 'boolean') return 'invalid_request';
  if (typeof part !== 'number' || !Number.isSafeInteger(part) || part < 0) return 'invalid_request';
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > BATCH_PART_MAX_OPS) return 'invalid_request';
  const parsed: RefWriteOp[] = [];
  for (const op of ops as Array<Record<string, unknown> | null>) {
    if (typeof op !== 'object' || op === null) return 'invalid_request';
    const { name, expected, value } = op;
    if (typeof name !== 'string' || !REF_NAME_PATTERN.test(name)) return 'invalid_request';
    if (expected !== null && (typeof expected !== 'string' || !VERSION_RE.test(expected))) return 'invalid_request';
    if (value === undefined) {
      parsed.push({ name, expected });
      continue;
    }
    const bytes = typeof value === 'string' ? decodeBase64(value) : null;
    // Encrypted bytes are never empty, and SQLite may store an empty value as NULL, which means "only check".
    if (bytes === null || bytes.length === 0) return 'invalid_request';
    if (bytes.length > REF_VALUE_MAX_BYTES) return 'ref_too_large';
    parsed.push({ name, expected, value: bytes });
  }
  return { batchId, part, ops: parsed, commit };
}

const batchRefs: Handler = async (req, { vault, caller }) => {
  const body = await readBody(req, REQUEST_MAX_BYTES);
  if (body === null) return refuse(413, 'request_too_large');
  const part = parseBatch(body);
  if (typeof part === 'string') return refuse(part === 'ref_too_large' ? 413 : 400, part);
  const result = await vault.batchRefs(caller, part);
  switch (result.status) {
    case 'closed':
    case 'request_budget':
    case 'machine_limit':
      return limited(result);
    case 'staged':
      return json({}, 202);
    case 'committed':
      return json({ prevSeq: result.prevSeq, seq: result.seq } satisfies HostedBatchCommitted);
    case 'conflict':
      return refuse(412, 'conflict');
    case 'expired':
      return refuse(409, 'batch_expired');
    case 'ref_limit':
      return refuse(507, 'ref_limit');
    default:
      return refuse(400, 'invalid_request');
  }
};

const readKeywrap: Handler = async (_req, { vault, caller }) => {
  const result = await vault.readKeywrap(caller);
  if (result.status !== 'ok') return limited(result);
  return result.value === null ? refuse(404, 'not_found') : binary(result.value);
};

const writeKeywrap: Handler = async (req, { vault, caller }) => {
  const value = await readBody(req, KEYWRAP_MAX_BYTES);
  if (value === null) return refuse(413, 'keywrap_too_large');
  if (value.length === 0) return refuse(400, 'invalid_request');
  const result = await vault.writeKeywrap(caller, value);
  return result.status === 'ok' ? noContent() : limited(result);
};

const deleteKeywrap: Handler = async (_req, { vault, caller }) => {
  const result = await vault.writeKeywrap(caller, null);
  return result.status === 'ok' ? noContent() : limited(result);
};

/** GET and HEAD. */
const readObject: Handler = async (req, { env, vault, caller, objectId }) => {
  const found = await vault.findObject(caller, objectId);
  if (found.status !== 'ok') return limited(found);
  if (found.object === null) return refuse(404, 'not_found');
  const { key, size } = found.object;
  if (req.method === 'HEAD') return binary(null, size);
  const stored = await env.BUCKET.get(key);
  if (stored === null) throw new Error('a committed object is not in R2');
  return binary(stored.body, size);
};

const writeObject: Handler = async (req, { env, vault, caller, objectId }) => {
  const length = req.headers.get('Content-Length');
  if (length === null) return refuse(411, 'length_required');
  if (!SEQ_RE.test(length) || Number(length) === 0 || req.body === null) return refuse(400, 'invalid_request');
  if (Number(length) > OBJECT_MAX_BYTES) return refuse(413, 'object_too_large');

  const upload = await vault.reserveObject(caller, objectId, Number(length));
  if (upload.status === 'exists') return json({});
  if (upload.status === 'quota_exceeded') return json({ error: 'quota_exceeded', capBytes: upload.capBytes, usedBytes: upload.usedBytes } satisfies HostedQuotaRefusal, 507);
  if (upload.status !== 'reserved') return limited(upload);

  let size: number;
  try {
    // As a stream: a Worker has 128 MB of memory.
    // Null only for a put with a condition.
    size = (await env.BUCKET.put(upload.key, req.body))!.size;
  } catch (error) {
    // The key first. If this fails too, the alarm does both an hour later.
    await env.BUCKET.delete(upload.key);
    await vault.abandonObject(upload.uploadId);
    throw error;
  }
  const result = await vault.commitObject(upload.uploadId, size);
  if (result === 'committed') return json({}, 201);
  await env.BUCKET.delete(upload.key);
  return result === 'exists' ? json({}) : refuse(409, 'upload_expired');
};

const ROUTES: Record<string, Record<string, Handler>> = {
  '/v1/vault': { GET: vaultInfo },
  '/v1/refs': { GET: pullRefs },
  '/v1/refs/batch': { POST: batchRefs },
  '/v1/keywrap': { GET: readKeywrap, PUT: writeKeywrap, DELETE: deleteKeywrap },
  [HOSTED_OBJECT_PATH]: { GET: readObject, HEAD: readObject, PUT: writeObject },
};

/** Who the request's device token belongs to, or the refusal. */
async function authenticate(req: Request, env: Env): Promise<{ caller: VaultCaller } | Response> {
  if (env.IP_LIMIT && !(await env.IP_LIMIT.limit({ key: req.headers.get('CF-Connecting-IP') ?? 'unknown' })).success) return rateLimited();
  const token = DEVICE_BEARER_RE.exec(req.headers.get('Authorization') ?? '')?.[1];
  if (token === undefined) return unauthorized('invalid_token');
  if (env.REQUEST_LIMIT && !(await env.REQUEST_LIMIT.limit({ key: await sha256Hex(new TextEncoder().encode(token)) })).success) return rateLimited();
  let device: VerifyResult;
  try {
    device = await env.ACCOUNT.verifyDevice(token);
  } catch {
    return refuse(503, 'account_unavailable');
  }
  if (!device.ok) return device.error === 'grant_expired' ? refuse(403, 'grant_expired') : unauthorized(device.error);
  const { userId, deviceId, environmentId, entitlement } = device;
  return { caller: { userId, holder: environmentId || `device:${deviceId}`, deviceId, entitlement } };
}

function rateLimited(): Response {
  return refuse(429, 'rate_limited', { 'Retry-After': '60' });
}

function unauthorized(error: 'invalid_token' | 'device_revoked' | 'account_deleted'): Response {
  return refuse(401, error, { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
}

export async function handle(req: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(req.url);
  const isObject = pathname.startsWith(HOSTED_OBJECT_PATH);
  const route = isObject ? HOSTED_OBJECT_PATH : pathname;
  const objectId = isObject ? pathname.slice(HOSTED_OBJECT_PATH.length) : '';
  const configured = Boolean(env.VAULTS && env.BUCKET && env.ACCOUNT);
  const methods = route === '/healthz' ? { GET: null } : ROUTES[route];
  if (methods === undefined) return refuse(404, 'not_found');
  if (!Object.hasOwn(methods, req.method)) return refuse(405, 'method_not_allowed', { Allow: Object.keys(methods).join(', ') });
  const handler = (methods as Record<string, Handler | null>)[req.method]!;
  if (handler === null) return json({ ok: true, configured });
  if (!configured) return refuse(503, 'not_configured');
  try {
    const who = await authenticate(req, env);
    if (who instanceof Response) return who;
    if (isObject && !OBJECT_ID_PATTERN.test(objectId)) return refuse(400, 'invalid_request');
    return await handler(req, { env, vault: env.VAULTS.get(env.VAULTS.idFromName(who.caller.userId)), caller: who.caller, objectId });
  } catch (error) {
    logFailure(`${req.method} ${route}`, error);
    return refuse(500, 'internal_error');
  }
}
