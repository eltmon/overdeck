/**
 * The OAuth 2.1 authorization server behind `/mcp` (PAN-4945 D-4..D-9).
 *
 * Every operation the OAuth routes call lives here: client registration,
 * the authorize request and its approval (D-6), the code exchange (D-7),
 * refresh rotation with reuse detection (D-8) and revocation (D-9).
 * The routes stay thin; this module imports nothing from `src/dashboard/`.
 *
 * Approvals and authorization codes live only in memory, so a dashboard
 * restart cancels every sign-in in progress; the client starts again. Clients
 * and sign-ins (families) live in `mcp-oauth.json` (`./oauth-store.js`), and
 * each family's access token is an ordinary `kind: 'token'` record carrying
 * `oauthClientId`, `oauthFamilyId` and `expiresAt`. Refresh and every
 * family revocation run through one serialized queue, so two refreshes of the
 * same sign-in never interleave.
 *
 * An approval left pending until it expires calls `deps.onApprovalExpired`
 * from a per-approval timer (PAN-6236 FR-7); the default instance writes an
 * activity entry naming the client and the approval code. A restart drops
 * in-flight approvals with their timers, so it records no expiry.
 *
 * PAN-6240 D-16: with `mcp.public.relay.shared_auto_approve` set, a sign-in is approved at
 * that level without a person (a review machine) only when the client was registered through
 * the shared address's gateway and the authorize request itself arrived over gateway ingress.
 * Every other sign-in waits for the operator.
 *
 * `createMcpOAuthService(deps)` takes the clock and the random source so tests
 * can move time; `mcpOAuthService` is the default instance. A store or
 * registry failure becomes a 500 `server_error` and one `console.error` line
 * that names the file, never a token.
 */
import { createHash, randomBytes as cryptoRandomBytes, timingSafeEqual } from 'node:crypto';

import { mcpClientLabel } from '@overdeck/contracts';

import type { SharedAutoApproveLevel } from '../config-yaml/mcp-config.js';

import {
  ACCESS_TOKEN_PREFIX,
  createAccessToken,
  listAccessTokens,
  readActiveAccessTokenRecord,
  revokeAccessToken,
  revokeAccessTokensMatching,
} from '../access-tokens.js';
import { emitActivityEntry } from '../activity-logger.js';
import {
  ACCESS_TOKEN_TTL_MS,
  APPROVAL_TTL_MS,
  CLIENT_ID_PREFIX,
  CODE_TTL_MS,
  formatApprovalCode,
  isOAuthLevel,
  LEVEL_SCOPES,
  oauthErrorBody,
  pkceS256Matches,
  redirectUriMatches,
  redirectWith,
  REFRESH_TOKEN_PREFIX,
  REFRESH_TOKEN_TTL_MS,
  validateAuthorizeParams,
  validateRegistration,
  type OAuthLevel,
} from './oauth-flow.js';
import { MAX_PRIOR_REFRESH_HASHES, mutateMcpOAuthData, readMcpOAuthData, type OAuthClientRecord, type OAuthFamilyRecord } from './oauth-store.js';
import { publicMcpSharedAutoApprove, type PublicIngress } from './public-mcp.js';

export interface McpOAuthServiceDeps {
  now(): number;
  randomBytes(size: number): Buffer;
  /** PAN-6236 FR-7 (c): an approval reached its expiry still pending. */
  onApprovalExpired(approval: PendingApprovalView): void;
  /** PAN-6240 D-16: the standing-approval level for gateway sign-ins, or null; default `publicMcpSharedAutoApprove`. */
  sharedAutoApprove(): SharedAutoApproveLevel | null;
  /** PAN-6731 D-6: a sign-in was granted or ended; the production instance writes an Activity row. */
  onSignInChange(event: SignInChange): void;
}

export type SignInEndReason = 'operator' | 'client' | 'code-reuse' | 'refresh-reuse' | 'access-token-revoked';
export type SignInChange =
  | { kind: 'granted'; via: 'authorization-code' | 'headless'; clientId: string; clientName: string; level: OAuthLevel }
  | { kind: 'ended'; reason: SignInEndReason; clientId: string; clientName: string | null };

type ErrorBody = { error: string; error_description?: string };

export type TokenResult =
  | { ok: true; body: { access_token: string; token_type: 'Bearer'; expires_in: number; refresh_token: string; scope: OAuthLevel } }
  | { ok: false; status: 400 | 401 | 500; body: ErrorBody };
export type RegisterResult = { ok: true; body: Record<string, unknown> } | { ok: false; status: 400 | 500; body: ErrorBody };
export type AuthorizeOutcome =
  | { kind: 'page'; requestId: string; approvalCode: string; clientName: string; redirectHost: string; sharedAddress: boolean }
  | { kind: 'error-page'; message: string }
  | { kind: 'redirect'; location: string };
export type ApprovalStatus = { status: 'pending' } | { status: 'approved' | 'denied'; redirect: string } | { status: 'expired' };
export interface PendingApprovalView {
  id: string;
  clientId: string;
  clientName: string;
  redirectHost: string;
  requestedLevel: OAuthLevel;
  createdAt: string;
  expiresAt: string;
  /** PAN-6240 D-8: the client registered through the shared address mcp.overdeck.ai. */
  sharedAddress: boolean;
  /** PAN-6231: how the sign-in reached the dashboard (`null` = a local request), and the caller's IP. */
  ingress: PublicIngress | null;
  clientIp: string;
  /** PAN-6283: the route proved the caller is on this machine (isTrustedLocalCaller); false when unknown. */
  fromThisMachine: boolean;
}
export interface SignInView {
  familyId: string;
  clientId: string;
  clientName: string;
  level: OAuthLevel;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  accessExpiresAt: string | null;
  refreshExpiresAt: string;
  headless: boolean;
  /** PAN-6240 D-8: the client registered through the shared address mcp.overdeck.ai. */
  sharedAddress: boolean;
}
export type IssueResult =
  | { ok: true; body: { clientId: string; familyId: string; level: OAuthLevel; access_token: string; refresh_token: string; expires_in: number } }
  | { ok: false; status: 400 | 500; error: string };
export type DecideResult = { ok: true; status: 'approved' | 'denied' } | { ok: false; status: 400 | 403 | 404 | 409; error: string };

export interface McpOAuthService {
  /** PAN-6240 D-8: `ingress: 'gateway'` binds the client and its tokens to gateway ingress. */
  registerClient(body: unknown, opts?: { ingress?: 'gateway' }): Promise<RegisterResult>;
  /**
   * `ingress`: how the authorize request reached the dashboard (`publicIngressOf`), null for a
   * local request. `clientIp`: the caller's IP (`publicClientIp`), shown on the approval card.
   * `fromThisMachine`: PAN-6283, true only when the route proved the caller is on this machine.
   */
  authorize(params: URLSearchParams, opts?: { ingress?: PublicIngress | null; clientIp?: string; fromThisMachine?: boolean }): Promise<AuthorizeOutcome>;
  approvalStatus(requestId: string): ApprovalStatus;
  listApprovals(): PendingApprovalView[];
  /**
   * Decide a pending sign-in. PAN-6231: `opts.code` is the code the operator read off the client's
   * page and typed on the card; an operator approval mints a token only when it matches the code
   * issued to the client. `opts.auto` is the internal gateway auto-approval, which carries no code.
   */
  decideApproval(id: string, decision: unknown, level: unknown, opts?: { code?: unknown; auto?: boolean }): DecideResult;
  exchangeCode(form: URLSearchParams): Promise<TokenResult>;
  /** D-8: rotate both tokens; a retired refresh token ends the sign-in. */
  refresh(form: URLSearchParams): Promise<TokenResult>;
  /** D-9: end the sign-in of an `odk_` or `odr_` token. Never throws. */
  revokeToken(token: string): Promise<void>;
  /** D-9: false when no active sign-in has that id. */
  revokeFamily(familyId: string): Promise<boolean>;
  /** D-12: a headless client plus an approved sign-in at once, for callers that cannot open a browser. */
  issueHeadless(name: unknown, level: unknown): Promise<IssueResult>;
  /** D-12: active sign-ins (not revoked, refresh not expired), joined with their current access token. */
  listSignIns(): Promise<SignInView[]>;
}

const MAX_CLIENTS = 50;
const MAX_PENDING_APPROVALS = 20;
const APPROVAL_GRACE_MS = 60_000;
const CODE_REUSE_WINDOW_MS = 10 * 60_000;
const MAX_TOKEN_NAME = 200;
const TOO_MANY_CLIENTS = 'too many registered clients; revoke unused sign-ins';
const INVALID_LINK = 'This sign-in link is not valid. Start the sign-in again from your app.';
const UNAVAILABLE = 'Overdeck could not read its sign-in records. Try again later.';

interface Approval {
  id: string;
  approvalCode: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  requestedLevel: OAuthLevel;
  sharedAddress: boolean;
  /** PAN-6231: how the sign-in reached the dashboard (`null` = a local request), and the caller's IP. */
  ingress: PublicIngress | null;
  clientIp: string;
  /** PAN-6283: the route proved the caller is on this machine (isTrustedLocalCaller); false when unknown. */
  fromThisMachine: boolean;
  createdAt: number;
  expiresAt: number;
  status: 'pending' | 'approved' | 'denied';
  code?: string;
  /** Fires at expiry to record an approval nobody decided; cleared by a decision or eviction. */
  timer?: ReturnType<typeof setTimeout>;
}

interface AuthorizationCode {
  value: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  level: OAuthLevel;
  expiresAt: number;
  used: boolean;
  /** The family the first exchange produced, once it exists. */
  familyId?: string;
  /** Set when the code was presented again while its first exchange was still minting. */
  reused?: boolean;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Constant-time comparison of a stored hex digest with a presented digest. */
function hashEquals(storedHex: string, presented: Buffer): boolean {
  const stored = Buffer.from(storedHex, 'hex');
  return stored.length === presented.length && timingSafeEqual(stored, presented);
}

/**
 * PAN-6231: whether the operator-typed code matches the approval code shown on the client's page.
 * Both are reduced to their letters and digits (so spaces, dashes and case do not matter), then
 * compared constant-time over their SHA-256 digests. A non-string or empty input never matches.
 */
function approvalCodeMatches(expected: string, provided: unknown): boolean {
  if (typeof provided !== 'string') return false;
  const normalize = (value: string) => value.replace(/[^a-z0-9]/gi, '').toUpperCase();
  const want = normalize(expected);
  const got = normalize(provided);
  if (want.length === 0 || got.length === 0) return false;
  return timingSafeEqual(Buffer.from(sha256Hex(want), 'hex'), Buffer.from(sha256Hex(got), 'hex'));
}

function failure(status: 400 | 401 | 500, error: string, description?: string): { ok: false; status: 400 | 401 | 500; body: ErrorBody } {
  return { ok: false, status, body: oauthErrorBody(error, description) };
}

function logFailure(error: unknown): void {
  console.error(`[mcp-oauth] ${(error as Error).message}`);
}

export function createMcpOAuthService(deps: Partial<McpOAuthServiceDeps> = {}): McpOAuthService {
  const now = deps.now ?? Date.now;
  const randomBytes = deps.randomBytes ?? cryptoRandomBytes;
  const onApprovalExpired = deps.onApprovalExpired ?? (() => undefined);
  const sharedAutoApprove = deps.sharedAutoApprove ?? publicMcpSharedAutoApprove;
  const onSignInChange = deps.onSignInChange ?? (() => undefined);
  const approvals = new Map<string, Approval>();
  const codes = new Map<string, AuthorizationCode>();
  let queue: Promise<unknown> = Promise.resolve();

  /** Run refresh and family revocations one at a time (D-8). */
  function serialized<T>(work: () => Promise<T>): Promise<T> {
    const run = queue.then(work);
    queue = run.catch(() => undefined);
    return run;
  }

  function cleanup(at: number): void {
    for (const [id, approval] of approvals) if (at > approval.expiresAt + APPROVAL_GRACE_MS) approvals.delete(id);
    for (const [value, code] of codes) if (at > code.expiresAt + CODE_REUSE_WINDOW_MS) codes.delete(value);
  }

  /** End a family: mark it revoked and revoke every access token it holds (D-9). True when it was active. Call inside `serialized`. */
  async function endFamily(familyId: string, reason: SignInEndReason): Promise<boolean> {
    const at = now();
    let found: { clientId: string; clientName: string | null } | undefined;
    const ended = await mutateMcpOAuthData(at, (data) => {
      const index = data.families.findIndex((family) => family.familyId === familyId && family.revokedAt === undefined);
      if (index === -1) return { data, result: false, write: false };
      const families = data.families.slice();
      const family = families[index]!;
      families[index] = { ...family, revokedAt: iso(at) };
      found = { clientId: family.clientId, clientName: data.clients.find((c) => c.clientId === family.clientId)?.name ?? null };
      return { data: { ...data, families }, result: Date.parse(family.refreshExpiresAt) > at };
    });
    await revokeAccessTokensMatching((record) => record.oauthFamilyId === familyId);
    if (found) {
      try {
        onSignInChange({ kind: 'ended', reason, clientId: found.clientId, clientName: found.clientName });
      } catch (error) {
        logFailure(error);
      }
    }
    return ended;
  }

  /** Mint a family's access token (D-7.5). */
  async function mintAccessToken(client: OAuthClientRecord, familyId: string, level: OAuthLevel, at: number): Promise<{ token: string; id: string }> {
    const { token, record } = await createAccessToken({
      name: `${client.name} (OAuth)`.slice(0, MAX_TOKEN_NAME),
      kind: 'token',
      scopes: [...LEVEL_SCOPES[level]],
      oauthClientId: client.clientId,
      oauthFamilyId: familyId,
      expiresAt: iso(at + ACCESS_TOKEN_TTL_MS),
      ...(client.ingress === 'gateway' ? { publicIngress: 'gateway' as const } : {}),
    });
    return { token, id: record.id };
  }

  function newRefreshToken(): { token: string; hash: string } {
    const token = `${REFRESH_TOKEN_PREFIX}${randomBytes(32).toString('hex')}`;
    return { token, hash: sha256Hex(token) };
  }

  /** Mint a new family for `client` at `level`: access token, refresh token and the family record (D-7.5). */
  async function mintFamily(client: OAuthClientRecord, level: OAuthLevel, at: number): Promise<TokenResult & { familyId?: string }> {
    const familyId = randomBytes(16).toString('hex');
    let access: { token: string; id: string };
    try {
      access = await mintAccessToken(client, familyId, level, at);
    } catch (error) {
      logFailure(error);
      return failure(500, 'server_error');
    }
    const refresh = newRefreshToken();
    try {
      await mutateMcpOAuthData(at, (data) => ({
        data: {
          clients: data.clients.map((c) => (c.clientId === client.clientId ? { ...c, lastUsedAt: iso(at) } : c)),
          families: [
            ...data.families,
            {
              familyId,
              clientId: client.clientId,
              level,
              scopes: [...LEVEL_SCOPES[level]],
              refreshHash: refresh.hash,
              priorRefreshHashes: [],
              refreshExpiresAt: iso(at + REFRESH_TOKEN_TTL_MS),
              accessTokenId: access.id,
              createdAt: iso(at),
            },
          ],
        },
        result: undefined,
      }));
    } catch (error) {
      logFailure(error);
      await revokeAccessToken(access.id).catch(logFailure);
      return failure(500, 'server_error');
    }
    return {
      ok: true,
      familyId,
      body: { access_token: access.token, token_type: 'Bearer', expires_in: ACCESS_TOKEN_TTL_MS / 1000, refresh_token: refresh.token, scope: level },
    };
  }

  /** Store a new client under the D-4 cap: evict the oldest client with no family, or false when every client has one. */
  function addClient(at: number, fields: Pick<OAuthClientRecord, 'name' | 'redirectUris' | 'headless' | 'ingress'>): Promise<OAuthClientRecord | null> {
    const client: OAuthClientRecord = { clientId: `${CLIENT_ID_PREFIX}${randomBytes(16).toString('hex')}`, ...fields, createdAt: iso(at), lastUsedAt: null };
    return mutateMcpOAuthData(at, (data) => {
      let clients = data.clients;
      if (clients.length >= MAX_CLIENTS) {
        const withFamily = new Set(data.families.map((family) => family.clientId));
        const evict = clients.filter((c) => !withFamily.has(c.clientId)).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
        if (!evict) return { data, result: null, write: false };
        clients = clients.filter((c) => c.clientId !== evict.clientId);
      }
      return { data: { ...data, clients: [...clients, client] }, result: client };
    });
  }

  async function registerClient(body: unknown, opts: { ingress?: 'gateway' } = {}): Promise<RegisterResult> {
    const checked = validateRegistration(body);
    if (!checked.ok) return { ok: false, status: 400, body: oauthErrorBody(checked.error, checked.description) };
    const at = now();
    let client: OAuthClientRecord | null;
    try {
      client = await addClient(at, {
        name: checked.name,
        redirectUris: checked.redirectUris,
        ...(opts.ingress === 'gateway' ? { ingress: 'gateway' as const } : {}),
      });
    } catch (error) {
      logFailure(error);
      return { ok: false, status: 500, body: oauthErrorBody('server_error') };
    }
    if (!client) return { ok: false, status: 400, body: oauthErrorBody('invalid_client_metadata', TOO_MANY_CLIENTS) };
    return {
      ok: true,
      body: {
        client_id: client.clientId,
        client_id_issued_at: Math.floor(at / 1000),
        client_name: client.name,
        redirect_uris: client.redirectUris,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      },
    };
  }

  async function authorize(params: URLSearchParams, opts: { ingress?: PublicIngress | null; clientIp?: string; fromThisMachine?: boolean } = {}): Promise<AuthorizeOutcome> {
    const at = now();
    cleanup(at);
    const clientId = params.get('client_id');
    const redirectUri = params.get('redirect_uri');
    let client: OAuthClientRecord | undefined;
    try {
      client = (await readMcpOAuthData(at)).clients.find((c) => c.clientId === clientId && !c.headless);
    } catch (error) {
      logFailure(error);
      return { kind: 'error-page', message: UNAVAILABLE };
    }
    // D-5 step 1: never redirect to a URI that was not registered for this client.
    if (!client || redirectUri === null || !redirectUriMatches(client.redirectUris, redirectUri)) {
      return { kind: 'error-page', message: INVALID_LINK };
    }
    const checked = validateAuthorizeParams(params);
    if (!checked.ok) {
      const state = params.get('state');
      const echo = state !== null && state.length <= 500 ? state : undefined;
      return { kind: 'redirect', location: redirectWith(redirectUri, { error: checked.error, error_description: checked.description, state: echo }) };
    }
    const pending = [...approvals.values()].filter((approval) => approval.status === 'pending');
    if (pending.length >= MAX_PENDING_APPROVALS) {
      clearTimeout(pending[0]!.timer);
      approvals.delete(pending[0]!.id);
    }
    const approval: Approval = {
      id: randomBytes(16).toString('hex'),
      approvalCode: formatApprovalCode(randomBytes(8)),
      clientId: client.clientId,
      clientName: client.name,
      redirectUri,
      codeChallenge: checked.codeChallenge,
      ...(checked.state !== undefined ? { state: checked.state } : {}),
      requestedLevel: checked.requestedLevel,
      sharedAddress: client.ingress === 'gateway',
      ingress: opts.ingress ?? null,
      clientIp: opts.clientIp && opts.clientIp.length > 0 ? opts.clientIp : 'unknown',
      fromThisMachine: opts.fromThisMachine === true && (opts.ingress ?? null) === null,
      createdAt: at,
      expiresAt: at + APPROVAL_TTL_MS,
      status: 'pending',
    };
    approvals.set(approval.id, approval);
    const timer = setTimeout(() => {
      const current = approvals.get(approval.id);
      if (current?.status === 'pending') onApprovalExpired(viewOf(current));
    }, Math.max(0, approval.expiresAt - now())); // From the stored expiry: the store read above may have taken a while.
    timer.unref?.();
    approval.timer = timer;
    // PAN-6240 D-16: a review machine approves gateway sign-ins at its standing level, and only
    // when this request came through the gateway: a gateway client's sign-in started at the
    // machine's own address, over Funnel or locally always waits for the operator.
    const autoLevel = client.ingress === 'gateway' && opts.ingress === 'gateway' ? sharedAutoApprove() : null;
    if (autoLevel !== null && decideApproval(approval.id, 'approve', autoLevel, { auto: true }).ok) {
      emitActivityEntry({
        source: 'dashboard',
        level: 'warn',
        audience: 'feed',
        message: `MCP sign-in approved automatically through the shared address (level ${autoLevel})`,
      });
    }
    return {
      kind: 'page',
      requestId: approval.id,
      approvalCode: approval.approvalCode,
      clientName: client.name,
      redirectHost: new URL(redirectUri).host,
      sharedAddress: approval.sharedAddress,
    };
  }

  function approvalStatus(requestId: string): ApprovalStatus {
    const at = now();
    cleanup(at);
    const approval = approvals.get(requestId);
    if (!approval) return { status: 'expired' };
    if (approval.status === 'pending') return at < approval.expiresAt ? { status: 'pending' } : { status: 'expired' };
    if (approval.status === 'denied') {
      return { status: 'denied', redirect: redirectWith(approval.redirectUri, { error: 'access_denied', state: approval.state }) };
    }
    const code = approval.code !== undefined ? codes.get(approval.code) : undefined;
    if (!code || code.used || at >= code.expiresAt) return { status: 'expired' };
    return { status: 'approved', redirect: redirectWith(approval.redirectUri, { code: code.value, state: approval.state }) };
  }

  function viewOf(approval: Approval): PendingApprovalView {
    return {
      id: approval.id,
      clientId: approval.clientId,
      clientName: approval.clientName,
      redirectHost: new URL(approval.redirectUri).host,
      requestedLevel: approval.requestedLevel,
      createdAt: iso(approval.createdAt),
      expiresAt: iso(approval.expiresAt),
      sharedAddress: approval.sharedAddress,
      ingress: approval.ingress,
      clientIp: approval.clientIp,
      fromThisMachine: approval.fromThisMachine,
    };
  }

  function listApprovals(): PendingApprovalView[] {
    const at = now();
    cleanup(at);
    return [...approvals.values()]
      .filter((approval) => approval.status === 'pending' && at < approval.expiresAt)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(viewOf);
  }

  function decideApproval(id: string, decision: unknown, level: unknown, opts: { code?: unknown; auto?: boolean } = {}): DecideResult {
    const at = now();
    cleanup(at);
    const approval = approvals.get(id);
    if (!approval || (approval.status === 'pending' && at >= approval.expiresAt)) return { ok: false, status: 404, error: 'unknown or expired sign-in request' };
    if (approval.status !== 'pending') return { ok: false, status: 409, error: `this sign-in request was already ${approval.status}` };
    if (decision === 'deny') {
      clearTimeout(approval.timer);
      approval.status = 'denied';
      return { ok: true, status: 'denied' };
    }
    if (decision !== 'approve') return { ok: false, status: 400, error: 'decision must be approve or deny' };
    if (!isOAuthLevel(level)) return { ok: false, status: 400, error: 'approve needs a level: read, message, operate or approve' };
    // PAN-6231: an operator approval proves they saw the client's own page by echoing the code it
    // shows. The internal gateway auto-approval (`opts.auto`) carries no code and skips this.
    if (!opts.auto && !approvalCodeMatches(approval.approvalCode, opts.code)) {
      return { ok: false, status: 403, error: 'the code does not match the one shown on the sign-in page' };
    }
    const value = randomBytes(32).toString('base64url');
    codes.set(value, {
      value,
      clientId: approval.clientId,
      redirectUri: approval.redirectUri,
      codeChallenge: approval.codeChallenge,
      level,
      expiresAt: at + CODE_TTL_MS,
      used: false,
    });
    clearTimeout(approval.timer);
    approval.status = 'approved';
    approval.code = value;
    return { ok: true, status: 'approved' };
  }

  async function exchangeCode(form: URLSearchParams): Promise<TokenResult> {
    const value = form.get('code');
    const clientId = form.get('client_id');
    const redirectUri = form.get('redirect_uri');
    const verifier = form.get('code_verifier');
    if (!value || !clientId || !redirectUri || !verifier) {
      return failure(400, 'invalid_request', 'code, client_id, redirect_uri and code_verifier are required');
    }
    const at = now();
    cleanup(at);
    const code = codes.get(value);
    if (!code) return failure(400, 'invalid_grant');
    // D-7.2: a code presented twice ends the sign-in it produced. Checked before
    // expiry, because used codes are kept past expiry only to catch this.
    if (code.used) {
      const familyId = code.familyId;
      if (familyId !== undefined) await serialized(() => endFamily(familyId, 'code-reuse')).catch(logFailure);
      else code.reused = true;
      return failure(400, 'invalid_grant');
    }
    if (at >= code.expiresAt) return failure(400, 'invalid_grant');
    // D-7.3: consume the code before the remaining checks, so a failed attempt also uses it up.
    code.used = true;
    if (clientId !== code.clientId || redirectUri !== code.redirectUri || !pkceS256Matches(verifier, code.codeChallenge)) {
      return failure(400, 'invalid_grant');
    }
    let client: OAuthClientRecord | undefined;
    try {
      client = (await readMcpOAuthData(at)).clients.find((c) => c.clientId === code.clientId);
    } catch (error) {
      logFailure(error);
      return failure(500, 'server_error');
    }
    if (!client) return failure(400, 'invalid_grant');
    const minted = await mintFamily(client, code.level, at);
    if (!minted.ok) return minted;
    code.familyId = minted.familyId;
    if (code.reused) {
      // The code was presented again while this exchange was minting: treat it as a reuse.
      await serialized(() => endFamily(minted.familyId!, 'code-reuse')).catch(logFailure);
      return failure(400, 'invalid_grant');
    }
    try {
      onSignInChange({ kind: 'granted', via: 'authorization-code', clientId: client.clientId, clientName: client.name, level: code.level });
    } catch (error) {
      logFailure(error);
    }
    return { ok: true, body: minted.body };
  }

  /** The family whose current refresh hash is `hash`, else the one that retired it. */
  function findByRefreshHash(families: readonly OAuthFamilyRecord[], hash: Buffer): { family: OAuthFamilyRecord; retired: boolean } | null {
    const current = families.find((family) => hashEquals(family.refreshHash, hash));
    if (current) return { family: current, retired: false };
    const prior = families.find((family) => family.priorRefreshHashes.some((old) => hashEquals(old, hash)));
    return prior ? { family: prior, retired: true } : null;
  }

  async function rotate(presented: string, clientId: string): Promise<TokenResult> {
    const at = now();
    const data = await readMcpOAuthData(at);
    const found = findByRefreshHash(data.families, Buffer.from(sha256Hex(presented), 'hex'));
    if (!found) return failure(400, 'invalid_grant');
    const { family } = found;
    // D-8.2: a retired refresh token shows theft, so the whole sign-in ends.
    if (found.retired) {
      await endFamily(family.familyId, 'refresh-reuse');
      return failure(400, 'invalid_grant');
    }
    if (family.revokedAt !== undefined || Date.parse(family.refreshExpiresAt) <= at || clientId !== family.clientId) {
      return failure(400, 'invalid_grant');
    }
    // D-8.6: rotation never revokes the current access token, so a revoked one
    // was revoked from outside (Settings, `pan token revoke`). A pruned one was not.
    const current = (await listAccessTokens()).find((record) => record.id === family.accessTokenId);
    if (current?.revokedAt !== undefined) {
      await endFamily(family.familyId, 'access-token-revoked');
      return failure(400, 'invalid_grant');
    }
    const client = data.clients.find((c) => c.clientId === family.clientId);
    if (!client) return failure(400, 'invalid_grant');
    const access = await mintAccessToken(client, family.familyId, family.level, at);
    const next = newRefreshToken();
    try {
      await mutateMcpOAuthData(at, (latest) => ({
        data: {
          clients: latest.clients.map((c) => (c.clientId === client.clientId ? { ...c, lastUsedAt: iso(at) } : c)),
          families: latest.families.map((f) => (f.familyId !== family.familyId ? f : {
            ...f,
            refreshHash: next.hash,
            priorRefreshHashes: [f.refreshHash, ...f.priorRefreshHashes].slice(0, MAX_PRIOR_REFRESH_HASHES),
            accessTokenId: access.id,
          })),
        },
        result: undefined,
      }));
    } catch (error) {
      await revokeAccessToken(access.id).catch(logFailure);
      throw error;
    }
    await revokeAccessTokensMatching((record) => record.oauthFamilyId === family.familyId && record.id !== access.id);
    return { ok: true, body: { access_token: access.token, token_type: 'Bearer', expires_in: ACCESS_TOKEN_TTL_MS / 1000, refresh_token: next.token, scope: family.level } };
  }

  async function refresh(form: URLSearchParams): Promise<TokenResult> {
    const presented = form.get('refresh_token');
    const clientId = form.get('client_id');
    if (!presented || !clientId) return failure(400, 'invalid_request', 'refresh_token and client_id are required');
    return serialized(() => rotate(presented, clientId)).catch((error: unknown) => {
      logFailure(error);
      return failure(500, 'server_error');
    });
  }

  async function revokeToken(token: string): Promise<void> {
    await serialized(async () => {
      let familyId: string | undefined;
      if (token.startsWith(ACCESS_TOKEN_PREFIX)) {
        // Ignores expiresAt, so an expired access token can still end its sign-in.
        familyId = (await readActiveAccessTokenRecord(token))?.oauthFamilyId;
      } else if (token.startsWith(REFRESH_TOKEN_PREFIX)) {
        familyId = findByRefreshHash((await readMcpOAuthData(now())).families, Buffer.from(sha256Hex(token), 'hex'))?.family.familyId;
      }
      if (familyId !== undefined) await endFamily(familyId, 'client');
    }).catch(logFailure);
  }

  function revokeFamily(familyId: string): Promise<boolean> {
    return serialized(() => endFamily(familyId, 'operator'));
  }

  async function issueHeadless(name: unknown, level: unknown): Promise<IssueResult> {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (trimmed === '' || trimmed.length > 100) return { ok: false, status: 400, error: 'name must be 1 to 100 characters' };
    if (!isOAuthLevel(level)) return { ok: false, status: 400, error: 'level must be read, message, operate or approve' };
    const at = now();
    let client: OAuthClientRecord | null;
    try {
      client = await addClient(at, { name: trimmed, redirectUris: [], headless: true });
    } catch (error) {
      logFailure(error);
      return { ok: false, status: 500, error: 'server_error' };
    }
    if (!client) return { ok: false, status: 400, error: TOO_MANY_CLIENTS };
    const minted = await mintFamily(client, level, at);
    if (!minted.ok) return { ok: false, status: 500, error: 'server_error' };
    const { access_token, refresh_token, expires_in } = minted.body;
    try {
      onSignInChange({ kind: 'granted', via: 'headless', clientId: client.clientId, clientName: client.name, level });
    } catch (error) {
      logFailure(error);
    }
    return { ok: true, body: { clientId: client.clientId, familyId: minted.familyId!, level, access_token, refresh_token, expires_in } };
  }

  async function listSignIns(): Promise<SignInView[]> {
    const at = now();
    const [data, records] = await Promise.all([readMcpOAuthData(at), listAccessTokens()]);
    const tokens = new Map(records.map((record) => [record.id, record]));
    const clients = new Map(data.clients.map((client) => [client.clientId, client]));
    return data.families
      .filter((family) => family.revokedAt === undefined && Date.parse(family.refreshExpiresAt) > at)
      .map((family) => {
        const client = clients.get(family.clientId);
        const token = tokens.get(family.accessTokenId);
        return {
          familyId: family.familyId,
          clientId: family.clientId,
          clientName: client?.name ?? family.clientId,
          level: family.level,
          scopes: [...family.scopes],
          createdAt: family.createdAt,
          lastUsedAt: token?.lastUsedAt ?? null,
          accessExpiresAt: token?.expiresAt ?? null,
          refreshExpiresAt: family.refreshExpiresAt,
          headless: client?.headless === true,
          sharedAddress: client?.ingress === 'gateway',
        };
      });
  }

  return { registerClient, authorize, approvalStatus, listApprovals, decideApproval, exchangeCode, refresh, revokeToken, revokeFamily, issueHeadless, listSignIns };
}

/** PAN-6236 FR-7 (c): the activity entry for a sign-in that expired before anyone approved it. */
export function emitApprovalExpiredEntry(approval: PendingApprovalView): void {
  emitActivityEntry({
    source: 'dashboard',
    level: 'warn',
    audience: 'diagnostic',
    // PAN-6231: the activity log never carries the code; the operator only sees it on the client's page.
    message: `MCP sign-in from ${mcpClientLabel(approval.clientName)} expired unapproved`,
    details: JSON.stringify({ clientId: approval.clientId, redirectHost: approval.redirectHost }),
  });
}

const SIGN_IN_ENDED: Record<SignInEndReason, { level: 'info' | 'warn'; message: (label: string) => string }> = {
  operator: { level: 'info', message: (label) => `MCP sign-in for ${label} revoked` },
  client: { level: 'info', message: (label) => `${label} ended its MCP sign-in` },
  'code-reuse': { level: 'warn', message: (label) => `MCP sign-in for ${label} ended: an authorization code was used twice` },
  'refresh-reuse': { level: 'warn', message: (label) => `MCP sign-in for ${label} ended: an old refresh token was used again` },
  'access-token-revoked': { level: 'info', message: (label) => `MCP sign-in for ${label} ended: its access token was revoked` },
};

/** PAN-6731 FR-4, FR-5: the activity entry for a sign-in granted or ended. Never a token, code, refresh hash or family id. */
export function emitSignInChangeEntry(event: SignInChange): void {
  const label = event.clientName === null ? event.clientId : mcpClientLabel(event.clientName);
  if (event.kind === 'granted') {
    emitActivityEntry({
      source: 'dashboard',
      level: 'info',
      audience: 'feed',
      message: event.via === 'authorization-code'
        ? `MCP sign-in granted to ${label} (level ${event.level})`
        : `MCP sign-in issued for ${label} (level ${event.level})`,
      details: JSON.stringify({ clientId: event.clientId, level: event.level }),
    });
    return;
  }
  const { level, message } = SIGN_IN_ENDED[event.reason];
  emitActivityEntry({
    source: 'dashboard',
    level,
    audience: 'feed',
    message: message(label),
    details: JSON.stringify({ clientId: event.clientId, reason: event.reason }),
  });
}

export const mcpOAuthService: McpOAuthService = createMcpOAuthService({ onApprovalExpired: emitApprovalExpiredEntry, onSignInChange: emitSignInChangeEntry });
