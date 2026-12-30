/**
 * Routes of the vault Worker (PAN-4297 WI-1).
 *
 * Order per request: path → 404; method → 405; limit per address, token shape → 401, limit per token,
 * `ACCOUNT.verifyDevice` → 401 or 403; then the handler. Storage is not touched before the token is
 * verified, and the Durable Object is always the one of the token's own account.
 */
import {
  BATCH_PART_MAX_OPS,
  HOSTED_VAULT_BACKEND,
  KEYWRAP_MAX_BYTES,
  REF_VALUE_MAX_BYTES,
  REQUEST_MAX_BYTES,
  type HostedBatchCommitted,
  type HostedRefsPage,
  type HostedVaultInfo,
} from '../../../src/lib/vault/store/hosted-wire.ts';
import { REF_NAME_PATTERN } from '../../../src/lib/vault/store/types.ts';
import type { VerifyResult } from '../../account/src/contract.ts';
import type { Env, VaultStub } from './env.ts';
import { binary, decodeBase64, encodeBase64, json, noContent, readBody, refuse, sha256Hex } from './http.ts';
import { logFailure } from './log.ts';
import type { RefBatchPart, RefWriteOp } from './refs.ts';
import type { VaultCaller } from './vault-host.ts';

interface RouteContext {
  vault: VaultStub;
  caller: VaultCaller;
}

type Handler = (req: Request, rc: RouteContext) => Promise<Response>;

const DEVICE_BEARER_RE = /^Bearer (odd_[0-9a-f]{64})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VERSION_RE = /^[0-9a-f]{64}$/;
const SEQ_RE = /^\d{1,15}$/;

const vaultInfo: Handler = async (_req, { vault, caller }) => {
  const state = await vault.info(caller);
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
    if (bytes === null) return 'invalid_request';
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
  const value = await vault.readKeywrap(caller);
  return value === null ? refuse(404, 'not_found') : binary(value);
};

const writeKeywrap: Handler = async (req, { vault, caller }) => {
  const value = await readBody(req, KEYWRAP_MAX_BYTES);
  if (value === null) return refuse(413, 'keywrap_too_large');
  if (value.length === 0) return refuse(400, 'invalid_request');
  await vault.writeKeywrap(caller, value);
  return noContent();
};

const deleteKeywrap: Handler = async (_req, { vault, caller }) => {
  await vault.writeKeywrap(caller, null);
  return noContent();
};

const ROUTES: Record<string, Record<string, Handler>> = {
  '/v1/vault': { GET: vaultInfo },
  '/v1/refs': { GET: pullRefs },
  '/v1/refs/batch': { POST: batchRefs },
  '/v1/keywrap': { GET: readKeywrap, PUT: writeKeywrap, DELETE: deleteKeywrap },
};

/** Who the request's device token belongs to, or the refusal. */
async function authenticate(req: Request, env: Env): Promise<{ userId: string; caller: VaultCaller } | Response> {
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
  return { userId, caller: { holder: environmentId || `device:${deviceId}`, deviceId, entitlement } };
}

function rateLimited(): Response {
  return refuse(429, 'rate_limited', { 'Retry-After': '60' });
}

function unauthorized(error: 'invalid_token' | 'device_revoked' | 'account_deleted'): Response {
  return refuse(401, error, { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
}

export async function handle(req: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(req.url);
  const configured = Boolean(env.VAULTS && env.BUCKET && env.ACCOUNT);
  const methods = pathname === '/healthz' ? { GET: null } : ROUTES[pathname];
  if (methods === undefined) return refuse(404, 'not_found');
  if (!Object.hasOwn(methods, req.method)) return refuse(405, 'method_not_allowed', { Allow: Object.keys(methods).join(', ') });
  const handler = (methods as Record<string, Handler | null>)[req.method]!;
  if (handler === null) return json({ ok: true, configured });
  if (!configured) return refuse(503, 'not_configured');
  try {
    const who = await authenticate(req, env);
    if (who instanceof Response) return who;
    return await handler(req, { vault: env.VAULTS.get(env.VAULTS.idFromName(who.userId)), caller: who.caller });
  } catch (error) {
    logFailure(`${req.method} ${pathname}`, error);
    return refuse(500, 'internal_error');
  }
}
