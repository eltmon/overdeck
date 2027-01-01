/**
 * Route table, request pipeline and JSON helpers for the share service (PRD PAN-658 "HTTP API").
 *
 * Order per request: match path → 404; match method → 405 with Allow; config gate → 503 for
 * everything but /healthz; 16 KiB body guard → 413; handler.
 * Every response is built by json() or withSecurityHeaders() (http.ts), so each one carries
 * `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
 */
import type { CreateRoomResponse, RoomSnapshot, ShareScope } from '../../../packages/contracts/src/sharing.ts';
import { verifyDeviceIdentity, verifyIdentity } from './account.ts';
import { newHostToken, newShortCode, normalizeShortCode, sha256Hex } from './codes.ts';
import type { Deps, Env, RoomInitBody, RoomStatusBody } from './env.ts';
import { HDR_HOST_TOKEN_HASH, HDR_IDENTITY, INTERNAL, missingWebConfig, parseConfig, parseTurnConfig, parseWebConfig } from './env.ts';
import { json, withSecurityHeaders, type Handler, type RequestContext } from './http.ts';
import { endedPage, invitePage } from './pages.ts';
import { readWebSession, webCallback, webSession, webSignIn, webSignOut } from './web-auth.ts';

export const MAX_BODY_BYTES = 16 * 1024;

export { json, withSecurityHeaders } from './http.ts';
export type { Handler, RequestContext } from './http.ts';

interface Route {
  method: string;
  pattern: string;
  handler: Handler;
}

/** GET /healthz: liveness, whether PUBLIC_BASE_URL is set, and whether TURN and web join are available; reveals no value. */
function healthz(env: Env): Response {
  return json({ ok: true, configured: parseConfig(env).ok, turn: parseTurnConfig(env) !== null, web: parseWebConfig(env) !== null });
}

/** The room's Durable Object stub; one object per short code. */
function roomStub(env: Env, shortCode: string): DurableObjectStub {
  return env.ROOMS.get(env.ROOMS.idFromName(shortCode));
}

function roomFetch(env: Env, shortCode: string, path: string, init?: RequestInit): Promise<Response> {
  return roomStub(env, shortCode).fetch('https://room' + path, init);
}

/** Fresh codes tried after the first one collides with an existing room. */
export const CODE_RETRIES = 3;
export const MAX_CONVERSATION_ID_CHARS = 200;
/** C0 and C1 control characters, plus DEL. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/** A timelapse target id names a project or a workspace (PAN-6708); the Worker checks the prefix itself. */
const TIMELAPSE_TARGET_PREFIXES = ['project:', 'workspace:'];

/** 1 to MAX_CONVERSATION_ID_CHARS characters, none of them a control character. */
function isScopeId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= MAX_CONVERSATION_ID_CHARS && !CONTROL_CHARS.test(value);
}

/**
 * A new scope object built from known keys only, or null when the request's scope is invalid. The
 * scope stays opaque to the Worker: a conversation name or a timelapse target id (PAN-6708).
 */
function parseScope(body: unknown): ShareScope | null {
  if (typeof body !== 'object' || body === null) return null;
  const scope = (body as { scope?: unknown }).scope;
  if (typeof scope !== 'object' || scope === null) return null;
  const { kind, conversationId, targetId } = scope as { kind?: unknown; conversationId?: unknown; targetId?: unknown };
  if (kind === 'conversation') return isScopeId(conversationId) ? { kind, conversationId } : null;
  if (kind === 'timelapse') {
    if (!isScopeId(targetId)) return null;
    const prefix = TIMELAPSE_TARGET_PREFIXES.find((p) => targetId.startsWith(p));
    return prefix && targetId.length > prefix.length ? { kind, targetId } : null;
  }
  return null;
}

/** POST /v1/rooms: a device-authenticated host creates a room for one conversation or one timelapse. */
const createRoom: Handler = async (req, rc) => {
  const verified = await verifyIdentity(rc.env, req.headers.get('Authorization'));
  if (!verified.ok) return json({ error: verified.error }, verified.status);
  const dataOwner = verified.identity;

  if (rc.env.ROOM_CREATE_LIMIT) {
    const { success } = await rc.env.ROOM_CREATE_LIMIT.limit({ key: String(dataOwner.githubId) });
    if (!success) return json({ error: 'rate_limited' }, 429, { 'Retry-After': '60' });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: 'invalid_request' }, 400);
  }
  const scope = parseScope(body);
  if (!scope) return json({ error: 'invalid_request' }, 400);

  const hostToken = newHostToken(rc.deps);
  const hostTokenHash = await sha256Hex(hostToken);
  for (let attempt = 0; attempt <= CODE_RETRIES; attempt++) {
    const shortCode = newShortCode(rc.deps);
    const init: RoomInitBody = { shortCode, scope, dataOwner, hostTokenHash, createdAt: rc.deps.now(), relay: verified.relay };
    const res = await roomFetch(rc.env, shortCode, INTERNAL.init, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(init),
    });
    if (res.status === 409) continue;
    if (res.status !== 201) return json({ error: 'room_unavailable' }, 503);
    const snapshot = (await res.json()) as RoomSnapshot;
    const response: CreateRoomResponse = {
      shortCode,
      hostToken,
      joinUrl: `${rc.config.publicBaseUrl}/s/${shortCode}`,
      snapshot,
    };
    return json(response, 201);
  }
  return json({ error: 'code_space_exhausted' }, 503);
};

const HOST_BEARER_RE = /^Bearer (odh_[0-9a-f]{64})$/;

/** DELETE /v1/rooms/:code: the host token ends the room. Unknown, ended and wrong-token all answer 404. */
const deleteRoom: Handler = async (req, rc) => {
  const token = HOST_BEARER_RE.exec(req.headers.get('Authorization') ?? '')?.[1];
  if (!token) return json({ error: 'invalid_token' }, 401);
  const shortCode = normalizeShortCode(rc.params['code'] ?? '');
  if (!shortCode) return json({ error: 'not_found' }, 404);
  const res = await roomFetch(rc.env, shortCode, INTERNAL.delete, {
    method: 'POST',
    headers: { [HDR_HOST_TOKEN_HASH]: await sha256Hex(token) },
  });
  if (res.status !== 204) return json({ error: 'not_found' }, 404);
  return new Response(null, { status: 204 });
};

function isWebSocketUpgrade(req: Request): boolean {
  return (req.headers.get('Upgrade') ?? '').toLowerCase() === 'websocket';
}

/** Shared checks for both WebSocket endpoints: 426 without an upgrade, 400 for any protocol but v=1. */
function upgradeRefusal(req: Request): Response | null {
  if (!isWebSocketUpgrade(req)) return json({ error: 'upgrade_required' }, 426, { Upgrade: 'websocket' });
  if (new URL(req.url).searchParams.get('v') !== '1') return json({ error: 'unsupported_protocol' }, 400);
  return null;
}

/** Forwards an upgrade to the room; anything but 101 (unknown, ended, wrong token) is 404. */
async function forwardUpgrade(env: Env, shortCode: string, path: string, headers: Record<string, string>): Promise<Response> {
  const res = await roomFetch(env, shortCode, path, { headers: { Upgrade: 'websocket', ...headers } });
  return res.status === 101 ? res : json({ error: 'not_found' }, 404);
}

/** GET /v1/rooms/:code/host: the host server's signaling socket, authorized by the host token. */
const hostSocket: Handler = async (req, rc) => {
  const refused = upgradeRefusal(req);
  if (refused) return refused;
  const token = HOST_BEARER_RE.exec(req.headers.get('Authorization') ?? '')?.[1];
  if (!token) return json({ error: 'invalid_token' }, 401);
  const shortCode = normalizeShortCode(rc.params['code'] ?? '');
  if (!shortCode) return json({ error: 'not_found' }, 404);
  return forwardUpgrade(rc.env, shortCode, INTERNAL.host, { [HDR_HOST_TOKEN_HASH]: await sha256Hex(token) });
};

/** GET /v1/rooms/:code/join: a viewer server's signaling socket, authorized by its device token. */
const joinSocket: Handler = async (req, rc) => {
  const refused = upgradeRefusal(req);
  if (refused) return refused;
  const verified = await verifyIdentity(rc.env, req.headers.get('Authorization'));
  if (!verified.ok) return json({ error: verified.error }, verified.status);
  const shortCode = normalizeShortCode(rc.params['code'] ?? '');
  if (!shortCode) return json({ error: 'not_found' }, 404);
  return forwardUpgrade(rc.env, shortCode, INTERNAL.join, { [HDR_IDENTITY]: JSON.stringify({ ...verified.identity, deviceId: verified.deviceId }) });
};

/**
 * GET /v1/rooms/:code/web-join: the hosted viewer's signaling socket, authorized by the web session
 * cookie and a same-origin `Origin` (cross-site WebSocket hijacking defence, PAN-4481 D-5). It never
 * reads `Authorization`, so `/join` stays the only bearer path. The room sees the same identity
 * header as for `/join`, so room rules are unchanged.
 */
const webJoinSocket: Handler = async (req, rc) => {
  const refused = upgradeRefusal(req);
  if (refused) return refused;
  if (!rc.config.web) return json({ error: 'not_configured', missing: missingWebConfig(rc.env) }, 503);
  if (req.headers.get('Origin') !== rc.config.publicBaseUrl) return json({ error: 'forbidden_origin' }, 403);
  const token = await readWebSession(req, rc);
  if (!token) return json({ error: 'invalid_token' }, 401);
  const verified = await verifyDeviceIdentity(rc.env, token);
  if (!verified.ok) return json({ error: verified.error }, verified.status);
  const shortCode = normalizeShortCode(rc.params['code'] ?? '');
  if (!shortCode) return json({ error: 'not_found' }, 404);
  return forwardUpgrade(rc.env, shortCode, INTERNAL.join, { [HDR_IDENTITY]: JSON.stringify({ ...verified.identity, deviceId: verified.deviceId }) });
};

/** GET /s/:code: the invite landing page. It never reveals room data. */
const landingPage: Handler = async (_req, rc) => {
  const shortCode = normalizeShortCode(rc.params['code'] ?? '');
  if (!shortCode) return endedPage();
  const res = await roomFetch(rc.env, shortCode, INTERNAL.status);
  if (res.status !== 200) return endedPage();
  const { status } = (await res.json()) as RoomStatusBody;
  if (status !== 'active') return endedPage();
  const nonce = btoa(String.fromCharCode(...rc.deps.randomBytes(16)));
  return invitePage(shortCode, nonce, rc.config.web ? { publicBaseUrl: rc.config.publicBaseUrl } : null);
};

/** GET /viewer/viewer.js: the hosted viewer bundle from the static assets (PAN-4481 FR-15). */
const viewerAsset: Handler = async (req, rc) => {
  if (!rc.env.ASSETS) return json({ error: 'not_found' }, 404);
  const res = await rc.env.ASSETS.fetch(new Request(new URL('/viewer/viewer.js', req.url)));
  if (res.status !== 200) return json({ error: 'not_found' }, 404);
  return new Response(res.body, { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } });
};

const ROUTES: Route[] = [
  { method: 'GET', pattern: '/healthz', handler: async (_req, rc) => healthz(rc.env) },
  { method: 'POST', pattern: '/v1/rooms', handler: createRoom },
  { method: 'DELETE', pattern: '/v1/rooms/:code', handler: deleteRoom },
  { method: 'GET', pattern: '/v1/rooms/:code/host', handler: hostSocket },
  { method: 'GET', pattern: '/v1/rooms/:code/join', handler: joinSocket },
  { method: 'GET', pattern: '/v1/rooms/:code/web-join', handler: webJoinSocket },
  { method: 'GET', pattern: '/s/:code', handler: landingPage },
  { method: 'GET', pattern: '/viewer/viewer.js', handler: viewerAsset },
  { method: 'GET', pattern: '/auth/signin', handler: webSignIn },
  { method: 'GET', pattern: '/auth/callback', handler: webCallback },
  { method: 'POST', pattern: '/auth/signout', handler: webSignOut },
  { method: 'GET', pattern: '/v1/web/session', handler: webSession },
];

function matchPattern(pattern: string, pathname: string): Record<string, string> | null {
  const want = pattern.split('/');
  const got = pathname.split('/');
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const w = want[i] as string;
    const g = got[i] as string;
    if (w.startsWith(':')) {
      if (g === '') return null;
      try {
        params[w.slice(1)] = decodeURIComponent(g);
      } catch {
        return null;
      }
    } else if (w !== g) {
      return null;
    }
  }
  return params;
}

function methodNotAllowed(allow: string[]): Response {
  return json({ error: 'method_not_allowed' }, 405, { Allow: allow.join(', ') });
}

export type BodyGuardResult = { ok: true; req: Request } | { ok: false; response: Response };

/**
 * Reads the request body with a running byte count and refuses anything over 16 KiB with 413.
 * Content-Length is not trusted; the stream is what counts. On success the body is handed back
 * inside a fresh Request so handlers can still call `json()`/`text()`.
 */
export async function guardBody(req: Request): Promise<BodyGuardResult> {
  if (req.body === null) return { ok: true, req };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      return { ok: false, response: json({ error: 'payload_too_large', maxBytes: MAX_BODY_BYTES }, 413) };
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, req: new Request(req.url, { method: req.method, headers: req.headers, body }) };
}

export async function handle(req: Request, env: Env, deps: Deps): Promise<Response> {
  const pathname = new URL(req.url).pathname;

  const candidates: Array<{ route: Route; params: Record<string, string> }> = [];
  for (const route of ROUTES) {
    const params = matchPattern(route.pattern, pathname);
    if (params) candidates.push({ route, params });
  }
  if (candidates.length === 0) return json({ error: 'not_found' }, 404);
  const matched = candidates.find((c) => c.route.method === req.method);
  if (!matched) return methodNotAllowed(candidates.map((c) => c.route.method));

  if (matched.route.pattern === '/healthz') return healthz(env);

  const parsed = parseConfig(env);
  if (!parsed.ok) return json({ error: 'not_configured', missing: parsed.missing }, 503);

  const guarded = await guardBody(req);
  if (!guarded.ok) return guarded.response;

  const rc: RequestContext = { env, config: parsed.config, deps, params: matched.params };
  try {
    return withSecurityHeaders(await matched.route.handler(guarded.req, rc));
  } catch (error) {
    // PAN-5701: the route pattern and the error type only: a path or message can carry a secret.
    console.error('share-service: unhandled error', matched.route.pattern, error instanceof Error ? error.name : typeof error);
    return json({ error: 'internal_error' }, 500);
  }
}
