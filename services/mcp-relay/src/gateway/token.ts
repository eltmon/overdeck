// PAN-6243 WI-16 (FR-2, FR-3, NFR-4, G-4, G-5, G-11, G-12, G-13): the token
// and revocation endpoints. The gateway holds no access of its own: a code
// exchange forwards the client's own PKCE verifier to the machine, and every
// token the gateway answers wraps the machine's token in a sealed value
// (seal.ts). An offline or no-longer-shared machine is 503
// temporarily_unavailable, never an auth failure.

import { RELAY_HOST_SUFFIX } from '../../../../packages/contracts/src/mcp-relay.ts';
import {
  type GatewayIdentity,
  type GatewayRequest,
  type GatewayHandler,
  type MachineResult,
  oauthError,
  readBody,
  readCapped,
  sendJson,
} from './context.ts';
import { type TokenClaims, clientIdHash, unwrapToken, verifyClient, wrapToken } from './seal.ts';

const MAX_FORM_BYTES = 16_384;
const MAX_MACHINE_JSON_BYTES = 16_384;
const MACHINE_TOKEN_RE = /^[A-Za-z0-9_-]{1,512}$/;
const ID_TOKEN_TTL_SECONDS = 3_600;
const NO_STORE = { 'cache-control': 'no-store', pragma: 'no-cache' };
const MACHINE_OAUTH_ERRORS = new Set([
  'invalid_request',
  'invalid_client',
  'invalid_grant',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_scope',
  'temporarily_unavailable',
  'server_error',
]);

function answer(r: GatewayRequest, status: number, body: unknown, outcome: string): void {
  r.note({ outcome });
  sendJson(r, status, body, NO_STORE);
}

function isForm(r: GatewayRequest): boolean {
  return (r.req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase() === 'application/x-www-form-urlencoded';
}

/** The posted form, or null after answering 400 invalid_request. */
async function readForm(r: GatewayRequest): Promise<URLSearchParams | null> {
  if (!isForm(r)) {
    answer(r, 400, oauthError('invalid_request', 'the body must be application/x-www-form-urlencoded'), 'invalid_request');
    return null;
  }
  const body = await readBody(r.req, MAX_FORM_BYTES);
  if (body === 'too_large') {
    answer(r, 400, oauthError('invalid_request', 'the body is too large'), 'too_large');
    return null;
  }
  r.note({ bytesIn: body.length });
  return new URLSearchParams(body.toString('utf8'));
}

/** True when the machine's tunnel exists, declared shared, and belongs to `userId`. */
function reachable(r: GatewayRequest, hostLabel: string, userId: string): boolean {
  const tunnel = r.deps.tunnels.tunnelFor(hostLabel + RELAY_HOST_SUFFIX);
  return tunnel !== null && tunnel.shared !== null && tunnel.userId === userId;
}

function unavailable(r: GatewayRequest, outcome: string): void {
  answer(r, 503, oauthError('temporarily_unavailable', 'the Overdeck machine for this sign-in is not reachable; try again later'), outcome);
}

async function machineJson(result: Extract<MachineResult, { ok: true }>): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readCapped(result.body, MAX_MACHINE_JSON_BYTES);
    if (!Buffer.isBuffer(raw)) return null;
    const parsed: unknown = JSON.parse(raw.toString('utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  } finally {
    result.release();
  }
}

function idToken(r: GatewayRequest, clientId: string, identity: GatewayIdentity, nonce: string | null): string {
  const iat = Math.floor(r.deps.scheduler.now() / 1000);
  return r.deps.idToken.sign({
    iss: r.deps.origin,
    sub: identity.userId,
    aud: clientId,
    iat,
    exp: iat + ID_TOKEN_TTL_SECONDS,
    email: identity.email,
    email_verified: true,
    preferred_username: identity.githubLogin,
    ...(nonce !== null ? { nonce } : {}),
  });
}

/**
 * Sends the machine token request and answers the client: wrapped tokens on success, the
 * machine's own OAuth error otherwise.
 */
async function exchange(
  r: GatewayRequest,
  claims: TokenClaims,
  form: Record<string, string>,
  clientId: string,
  identity: GatewayIdentity,
  nonce: string | null,
): Promise<void> {
  const result = await r.deps.machine(claims.label + RELAY_HOST_SUFFIX, r.client, {
    method: 'POST',
    path: '/oauth/mcp/token',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: Buffer.from(new URLSearchParams(form).toString()),
  });
  if (!result.ok) return unavailable(r, result.reason);
  const status = result.status;
  const body = await machineJson(result);
  if (status !== 200) {
    if (body !== null && typeof body.error === 'string' && status >= 400 && status < 600) {
      const description = typeof body.error_description === 'string' ? body.error_description : undefined;
      // The outcome is a fixed word: the machine's error text never reaches the log line.
      const outcome = MACHINE_OAUTH_ERRORS.has(body.error) ? `machine_${body.error}` : 'machine_error';
      return answer(r, status, oauthError(body.error, description), outcome);
    }
    return answer(r, 502, oauthError('server_error'), 'machine_error');
  }
  const access = body?.access_token;
  const refresh = body?.refresh_token;
  const expiresIn = body?.expires_in;
  const level = body?.scope;
  if (
    typeof access !== 'string' ||
    !MACHINE_TOKEN_RE.test(access) ||
    typeof refresh !== 'string' ||
    !MACHINE_TOKEN_RE.test(refresh) ||
    typeof expiresIn !== 'number' ||
    typeof level !== 'string'
  ) {
    return answer(r, 502, oauthError('server_error'), 'machine_error');
  }
  answer(
    r,
    200,
    {
      access_token: wrapToken(r.deps.key, 'access', claims, access),
      token_type: 'Bearer',
      expires_in: expiresIn,
      refresh_token: wrapToken(r.deps.key, 'refresh', claims, refresh),
      scope: claims.oi === 1 ? `openid email ${level}` : level,
      ...(claims.oi === 1 ? { id_token: idToken(r, clientId, identity, nonce) } : {}),
    },
    'ok',
  );
}

async function authorizationCode(r: GatewayRequest, form: URLSearchParams): Promise<void> {
  const { deps } = r;
  const code = form.get('code');
  const clientId = form.get('client_id');
  const redirectUri = form.get('redirect_uri');
  const verifier = form.get('code_verifier');
  if (!code || !clientId || !redirectUri || !verifier) {
    return answer(r, 400, oauthError('invalid_request', 'code, client_id, redirect_uri and code_verifier are required'), 'invalid_request');
  }
  // Single use: the code is gone before any other check.
  const entry = deps.flows.takeCode(code);
  if (entry === null || entry.clientId !== clientId || entry.redirectUri !== redirectUri || verifyClient(deps.key, clientId) === null) {
    return answer(r, 400, oauthError('invalid_grant'), 'invalid_grant');
  }
  r.note({ accountId: entry.identity.userId, hostname: entry.hostLabel + RELAY_HOST_SUFFIX });
  if (!reachable(r, entry.hostLabel, entry.identity.userId)) return unavailable(r, 'not_shared');
  const claims: TokenClaims = {
    label: entry.hostLabel,
    uid: entry.identity.userId,
    em: entry.identity.email,
    lg: entry.identity.githubLogin,
    mc: entry.machineClientId,
    cid: clientIdHash(clientId),
    oi: entry.openid ? 1 : 0,
  };
  await exchange(
    r,
    claims,
    {
      grant_type: 'authorization_code',
      code: entry.machineCode,
      client_id: entry.machineClientId,
      redirect_uri: `${deps.origin}/oauth/machine-callback`,
      code_verifier: verifier,
    },
    clientId,
    entry.identity,
    entry.nonce,
  );
}

async function refreshToken(r: GatewayRequest, form: URLSearchParams): Promise<void> {
  const { deps } = r;
  const token = form.get('refresh_token');
  const clientId = form.get('client_id');
  if (!token || !clientId) return answer(r, 400, oauthError('invalid_request', 'refresh_token and client_id are required'), 'invalid_request');
  const unwrapped = unwrapToken(deps.key, 'refresh', token);
  if (unwrapped === null || unwrapped.claims.cid !== clientIdHash(clientId) || verifyClient(deps.key, clientId) === null) {
    return answer(r, 400, oauthError('invalid_grant'), 'invalid_grant');
  }
  const { claims, machineToken } = unwrapped;
  r.note({ accountId: claims.uid, hostname: claims.label + RELAY_HOST_SUFFIX });
  if (!reachable(r, claims.label, claims.uid)) return unavailable(r, 'not_shared');
  await exchange(
    r,
    claims,
    { grant_type: 'refresh_token', refresh_token: machineToken, client_id: claims.mc },
    clientId,
    { userId: claims.uid, email: claims.em, githubLogin: claims.lg },
    null,
  );
}

export const token: GatewayHandler = async (r) => {
  const form = await readForm(r);
  if (form === null) return;
  const grantType = form.get('grant_type');
  if (grantType === 'authorization_code') return authorizationCode(r, form);
  if (grantType === 'refresh_token') return refreshToken(r, form);
  answer(r, 400, oauthError('unsupported_grant_type'), 'unsupported_grant_type');
};

export const revoke: GatewayHandler = async (r) => {
  const form = await readForm(r);
  if (form === null) return;
  const value = form.get('token') ?? '';
  const unwrapped = value.startsWith('odgr_') ? unwrapToken(r.deps.key, 'refresh', value) : unwrapToken(r.deps.key, 'access', value);
  // RFC 7009 §2.2: an unknown or unverifiable token is still 200.
  if (unwrapped === null) return answer(r, 200, {}, 'unknown_token');
  const { claims, machineToken } = unwrapped;
  r.note({ accountId: claims.uid, hostname: claims.label + RELAY_HOST_SUFFIX });
  // FR-11: forward only to a tunnel that declared shared and belongs to the token's account.
  if (!reachable(r, claims.label, claims.uid)) return unavailable(r, 'not_shared');
  const result = await r.deps.machine(claims.label + RELAY_HOST_SUFFIX, r.client, {
    method: 'POST',
    path: '/oauth/mcp/revoke',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: Buffer.from(new URLSearchParams({ token: machineToken }).toString()),
  });
  // G-13: RFC 7009 §2.2.1 lets the client retry a revocation the server could not complete.
  if (!result.ok) return unavailable(r, result.reason);
  result.body.resume();
  result.release();
  answer(r, 200, {}, 'ok');
};
