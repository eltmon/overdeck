/**
 * HTTP client for the overdeck.ai account service: base URL resolution, the RFC 8628 device
 * flow, the PKCE authorization-code exchange (PAN-4960), `/v1/me`, device revocation
 * (PRD PAN-4330 W-3, D-2, D-3, D-5) and the MCP relay hostname and ticket routes (PAN-5490 W-8).
 *
 * Every poll wait and device-code retry wait is a `setTimeout` promise so fake timers in tests
 * drive them; nothing here waits on real wall-clock time. No error message or thrown value ever
 * includes the device token, device code, authorization code or PKCE verifier: `describeError`
 * redacts them, fetch's cause included. This module imports only Node built-ins so the
 * standalone `pan account` CLI can load it without the dashboard or Effect runtime layers.
 */

export const DEFAULT_ACCOUNT_BASE_URL = 'https://account.overdeck.ai';

const PLATFORM_ARCH_RE = /^(linux|darwin|win32)-(x64|arm64)$/;
const LOCAL_HTTP_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Waits between device-code attempts after a thrown (network) error: 3 attempts in all. */
const DEVICE_CODE_RETRY_DELAYS_MS = [1_000, 2_000];

export class AccountClientError extends Error {}

export interface ClientOptions {
  fetch?: typeof fetch;
}

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
}

export type PollOutcome =
  | {
      ok: true;
      accessToken: string;
      deviceId: string;
      label: string;
      /** The machine the user picked on overdeck.ai (PAN-5800); absent when none was picked. */
      target?: { environmentId: string; label: string };
    }
  | { ok: false; reason: 'access_denied' | 'expired_token' | 'unreachable' | 'failed'; detail: string };

export type AccountPlan = 'free' | 'tester' | 'anywhere';

/** The service's `entitlement`; every field but `plan` is optional, because an older or newer service may leave it out. */
export interface Entitlement {
  plan: AccountPlan;
  storageBytesCap?: number;
  /** Directory machines; null = unlimited. */
  maxDevices?: number | null;
  relay?: boolean;
  inbox?: boolean;
  /** Only on a free plan after a paid one ended. All ms since epoch. */
  lapse?: { lapsedAt: number; graceEndsAt: number; deletesAt: number } | null;
}

/** A service older than PAN-4294 has no `relay` field; there only testers had the relay. */
export function relayIncluded(entitlement: Entitlement): boolean {
  return entitlement.relay ?? entitlement.plan === 'tester';
}

export interface Me {
  userId: string;
  githubId: number;
  githubLogin: string;
  deviceId: string;
  entitlement: Entitlement;
  access: { status: 'active' | 'grant_expired'; expiresAt: number | null };
}

export type MeResult =
  | { ok: true; me: Me }
  | { ok: false; kind: 'unauthorized'; error: string }
  | { ok: false; kind: 'unreachable'; detail: string };

export type CodeExchangeOutcome =
  | { ok: true; accessToken: string; deviceId: string; label: string }
  | { ok: false; reason: 'access_denied' | 'refused' | 'unreachable'; detail: string };

export type RevokeResult = { ok: true; status: 204 | 401 | 404 } | { ok: false; detail: string };

/** A refused or failed MCP relay call (PAN-5490 FR-12). `relay_addon_required` carries the service's message. */
export type McpRelayFailure =
  | { ok: false; kind: 'relay_addon_required'; message: string }
  | { ok: false; kind: 'unauthorized'; error: string }
  | { ok: false; kind: 'refused'; status: number; error: string; message: string | null }
  | { ok: false; kind: 'unreachable'; detail: string };

export type McpHostnameResult = { ok: true; hostname: string } | McpRelayFailure;
export type McpReleaseResult = { ok: true } | McpRelayFailure;
export type McpRelayTicketResult = { ok: true; ticket: string; hostname: string; expiresAt: number } | McpRelayFailure;
export type McpRelayEabResult = { ok: true; keyId: string; hmacKey: string } | McpRelayFailure;

/** D-2: flag > OVERDECK_ACCOUNT_URL > default; https only, http only for loopback hosts, no path/query/fragment. */
export function resolveBaseUrl(flag: string | undefined, env: NodeJS.ProcessEnv): string {
  const raw = flag ?? env.OVERDECK_ACCOUNT_URL ?? DEFAULT_ACCOUNT_BASE_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AccountClientError(`Invalid account service URL: ${raw}`);
  }
  const schemeOk = url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HTTP_HOSTS.has(url.hostname));
  const pathOk = url.pathname === '/' || url.pathname === '';
  const bareOk = url.search === '' && url.hash === '';
  if (!schemeOk || !pathOk || !bareOk) {
    throw new AccountClientError(`Invalid account service URL: ${raw}`);
  }
  return url.origin;
}

/** D-3: null unless `${platform}-${arch}` matches the service's PLATFORM_RE. */
export function platformString(platform: string = process.platform, arch: string = process.arch): string | null {
  const value = `${platform}-${arch}`;
  return PLATFORM_ARCH_RE.test(value) ? value : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Node's fetch reports every network failure as `fetch failed` and puts the reason in `cause`. */
function describeCause(cause: unknown): string | null {
  if (typeof cause !== 'object' || cause === null) return null;
  const { code, message } = cause as { code?: unknown; message?: unknown };
  const parts = [typeof code === 'string' ? code : '', typeof message === 'string' ? message : ''].filter((part) => part !== '');
  return parts.length > 0 ? parts.join(': ') : null;
}

/** `secrets` are the request's sensitive values; each is replaced in the whole result, cause included. */
export function describeError(error: unknown, secrets: readonly string[] = []): string {
  let text = String(error);
  if (error instanceof Error) {
    const cause = describeCause(error.cause);
    text = cause === null ? error.message : `${error.message} (${cause})`;
  }
  for (const secret of secrets) {
    if (secret !== '') text = text.replaceAll(secret, '[redacted]');
  }
  return text;
}

/** POSTs a form. A redirect is an error: a 307/308 must never re-send the body (which may carry a token) elsewhere. */
async function postForm(baseUrl: string, path: string, body: URLSearchParams, doFetch: typeof fetch): Promise<Response> {
  return doFetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    redirect: 'error',
  });
}

/**
 * POST /oauth/device/code. `clientName` (the bot) and `targetName` (the machine) are display
 * claims for the activate page (PAN-5069 FR-9), trimmed and cut to 64 characters, and sent only
 * when non-empty; an account service that predates them ignores the extra fields.
 * `pickMachine` asks overdeck.ai to show a machine picker after GitHub (PAN-5800); a service
 * without the picker ignores it.
 */
export async function requestDeviceCode(
  baseUrl: string,
  input: { platform: string; environmentId: string; clientName?: string; targetName?: string; pickMachine?: boolean },
  opts: ClientOptions = {},
): Promise<DeviceCode> {
  const doFetch = opts.fetch ?? fetch;
  const form = new URLSearchParams({ platform: input.platform, environment_id: input.environmentId });
  const clientName = input.clientName?.trim().slice(0, 64);
  const targetName = input.targetName?.trim().slice(0, 64);
  if (clientName) form.set('client_name', clientName);
  if (targetName) form.set('target_name', targetName);
  if (input.pickMachine === true) form.set('pick_machine', '1');
  let res: Response | undefined;
  for (let attempt = 0; ; attempt += 1) {
    try {
      res = await postForm(baseUrl, '/oauth/device/code', form, doFetch);
      break;
    } catch (error) {
      const delayMs = DEVICE_CODE_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined) throw new AccountClientError(`Cannot reach ${baseUrl}: ${describeError(error)}`);
      await sleep(delayMs);
    }
  }
  if (!res.ok) {
    throw new AccountClientError(`Cannot start sign-in at ${baseUrl}: HTTP ${res.status}`);
  }
  const body = (await res.json()) as {
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete: string;
    expires_in: number;
    interval: number;
  };
  return {
    deviceCode: body.device_code,
    userCode: body.user_code,
    verificationUri: body.verification_uri,
    verificationUriComplete: body.verification_uri_complete,
    expiresIn: body.expires_in,
    interval: body.interval,
  };
}

function parseRetryAfter(value: string | null): number | null {
  if (value === null) return null;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

/**
 * Adds `current_token` to a /oauth/token body: the token this client holds, or '' when it holds none. The
 * field is always sent, so the service can tell this client from one that predates it.
 */
function withCurrentToken(body: URLSearchParams, currentToken: string | null | undefined): URLSearchParams {
  body.set('current_token', currentToken ?? '');
  return body;
}

/**
 * D-5: POST /oauth/token in a loop, waiting one `interval` before the first poll. `currentToken` is the token
 * this client already holds: sent as proof, it makes the service rotate this device's token in place instead
 * of adding a separate device.
 */
export async function pollForToken(
  baseUrl: string,
  code: DeviceCode,
  opts: ClientOptions & { onWait?: (seconds: number) => void; currentToken?: string | null } = {},
): Promise<PollOutcome> {
  const doFetch = opts.fetch ?? fetch;
  let interval = code.interval;
  let waitSeconds = interval;
  let elapsedSeconds = 0;
  let consecutiveFailures = 0;

  while (true) {
    opts.onWait?.(waitSeconds);
    await sleep(waitSeconds * 1000);
    elapsedSeconds += waitSeconds;
    if (elapsedSeconds >= code.expiresIn) {
      return { ok: false, reason: 'expired_token', detail: 'The sign-in code expired.' };
    }

    let res: Response;
    try {
      res = await postForm(
        baseUrl,
        '/oauth/token',
        withCurrentToken(new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: code.deviceCode }), opts.currentToken),
        doFetch,
      );
    } catch (error) {
      consecutiveFailures += 1;
      if (consecutiveFailures >= 3) return { ok: false, reason: 'unreachable', detail: describeError(error, [code.deviceCode, opts.currentToken ?? '']) };
      waitSeconds = interval;
      continue;
    }

    if (res.status >= 500) {
      consecutiveFailures += 1;
      if (consecutiveFailures >= 3) return { ok: false, reason: 'unreachable', detail: `HTTP ${res.status}` };
      waitSeconds = interval;
      continue;
    }
    if (res.status === 429) {
      consecutiveFailures = 0;
      waitSeconds = parseRetryAfter(res.headers.get('Retry-After')) ?? interval;
      continue;
    }
    consecutiveFailures = 0;

    if (res.ok) {
      const body = (await res.json()) as {
        access_token: string;
        device_id: string;
        label: string;
        target_environment_id?: unknown;
        target_label?: unknown;
      };
      const environmentId = typeof body.target_environment_id === 'string' ? body.target_environment_id.trim() : '';
      const label =
        typeof body.target_label === 'string' && body.target_label.trim() !== '' ? body.target_label.trim() : environmentId;
      return {
        ok: true,
        accessToken: body.access_token,
        deviceId: body.device_id,
        label: body.label,
        ...(environmentId !== '' ? { target: { environmentId, label } } : {}),
      };
    }

    const body = (await res.json().catch(() => ({}))) as { error?: string; interval?: number };
    switch (body.error) {
      case 'authorization_pending':
        waitSeconds = interval;
        continue;
      case 'slow_down':
        interval = typeof body.interval === 'number' ? body.interval : interval + 5;
        waitSeconds = interval;
        continue;
      case 'access_denied':
        return { ok: false, reason: 'access_denied', detail: 'access_denied' };
      case 'expired_token':
        return { ok: false, reason: 'expired_token', detail: 'expired_token' };
      default:
        return { ok: false, reason: 'failed', detail: body.error ?? `HTTP ${res.status}` };
    }
  }
}

/**
 * POST /oauth/token with grant_type=authorization_code (PKCE loopback flow, PAN-4960).
 * `detail` never carries the code or the verifier.
 */
export async function exchangeAuthorizationCode(
  baseUrl: string,
  input: { code: string; codeVerifier: string; redirectUri: string; currentToken?: string | null },
  opts: ClientOptions = {},
): Promise<CodeExchangeOutcome> {
  const doFetch = opts.fetch ?? fetch;
  let res: Response;
  try {
    res = await postForm(
      baseUrl,
      '/oauth/token',
      withCurrentToken(
        new URLSearchParams({
          grant_type: 'authorization_code',
          code: input.code,
          code_verifier: input.codeVerifier,
          redirect_uri: input.redirectUri,
        }),
        input.currentToken,
      ),
      doFetch,
    );
  } catch (error) {
    return { ok: false, reason: 'unreachable', detail: describeError(error, [input.code, input.codeVerifier, input.currentToken ?? '']) };
  }
  if (res.status >= 500) {
    return { ok: false, reason: 'unreachable', detail: `HTTP ${res.status}` };
  }
  const body = (await res.json().catch(() => ({}))) as { access_token?: unknown; device_id?: unknown; label?: unknown; error?: unknown };
  if (res.ok && typeof body.access_token === 'string' && typeof body.device_id === 'string') {
    return { ok: true, accessToken: body.access_token, deviceId: body.device_id, label: typeof body.label === 'string' ? body.label : '' };
  }
  if (body.error === 'access_denied') {
    return { ok: false, reason: 'access_denied', detail: 'access_denied' };
  }
  return { ok: false, reason: 'refused', detail: typeof body.error === 'string' ? body.error : `HTTP ${res.status}` };
}

/** GET /v1/me */
export async function getMe(baseUrl: string, token: string, opts: ClientOptions = {}): Promise<MeResult> {
  const doFetch = opts.fetch ?? fetch;
  let res: Response;
  try {
    res = await doFetch(`${baseUrl}/v1/me`, { headers: { Authorization: `Bearer ${token}` } });
  } catch (error) {
    return { ok: false, kind: 'unreachable', detail: describeError(error, [token]) };
  }
  if (res.status === 401) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    return { ok: false, kind: 'unauthorized', error: body.error ?? 'invalid_token' };
  }
  if (!res.ok) {
    return { ok: false, kind: 'unreachable', detail: `HTTP ${res.status}` };
  }
  const me = (await res.json()) as Me;
  return { ok: true, me };
}

/** DELETE /v1/devices/:id */
export async function revokeDevice(baseUrl: string, token: string, deviceId: string, opts: ClientOptions = {}): Promise<RevokeResult> {
  const doFetch = opts.fetch ?? fetch;
  let res: Response;
  try {
    res = await doFetch(`${baseUrl}/v1/devices/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch (error) {
    return { ok: false, detail: describeError(error, [token]) };
  }
  if (res.status === 204 || res.status === 401 || res.status === 404) {
    return { ok: true, status: res.status };
  }
  return { ok: false, detail: `HTTP ${res.status}` };
}

type RelayCallResult = { ok: true; body: Record<string, unknown> } | McpRelayFailure;

const INVALID_RESPONSE: McpRelayFailure = { ok: false, kind: 'unreachable', detail: 'invalid response' };

/**
 * One MCP relay request (PAN-5490 W-8). A redirect is an error, so the token never goes elsewhere. The
 * service's `error` and `message` pass through as they are; this module does not import contracts (D-12).
 */
async function relayCall(baseUrl: string, method: 'POST' | 'DELETE', path: string, token: string, doFetch: typeof fetch): Promise<RelayCallResult> {
  let res: Response;
  try {
    res = await doFetch(`${baseUrl}${path}`, { method, headers: { Authorization: `Bearer ${token}` }, redirect: 'error' });
  } catch (error) {
    return { ok: false, kind: 'unreachable', detail: describeError(error, [token]) };
  }
  if (res.ok) {
    if (res.status === 204) return { ok: true, body: {} };
    const body: unknown = await res.json().catch(() => null);
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return INVALID_RESPONSE;
    return { ok: true, body: body as Record<string, unknown> };
  }
  const body = (await res.json().catch(() => ({}))) as { error?: unknown; message?: unknown };
  const message = typeof body.message === 'string' ? body.message : null;
  if (res.status === 401) return { ok: false, kind: 'unauthorized', error: typeof body.error === 'string' ? body.error : 'invalid_token' };
  if (body.error === 'relay_addon_required') return { ok: false, kind: 'relay_addon_required', message: message ?? 'relay_addon_required' };
  if (typeof body.error === 'string') return { ok: false, kind: 'refused', status: res.status, error: body.error, message };
  return { ok: false, kind: 'unreachable', detail: `HTTP ${res.status}` };
}

/** POST /v1/mcp-hostname: the calling device's relay hostname, allocated on first call. */
export async function claimMcpHostname(baseUrl: string, token: string, opts: ClientOptions = {}): Promise<McpHostnameResult> {
  const result = await relayCall(baseUrl, 'POST', '/v1/mcp-hostname', token, opts.fetch ?? fetch);
  if (!result.ok) return result;
  const { hostname } = result.body;
  return typeof hostname === 'string' ? { ok: true, hostname } : INVALID_RESPONSE;
}

/** DELETE /v1/mcp-hostname: releases the calling device's relay hostname. */
export async function releaseMcpHostname(baseUrl: string, token: string, opts: ClientOptions = {}): Promise<McpReleaseResult> {
  const result = await relayCall(baseUrl, 'DELETE', '/v1/mcp-hostname', token, opts.fetch ?? fetch);
  return result.ok ? { ok: true } : result;
}

/** POST /v1/mcp-relay/ticket: a 10-minute relay ticket for the device's active hostname. */
export async function getMcpRelayTicket(baseUrl: string, token: string, opts: ClientOptions = {}): Promise<McpRelayTicketResult> {
  const result = await relayCall(baseUrl, 'POST', '/v1/mcp-relay/ticket', token, opts.fetch ?? fetch);
  if (!result.ok) return result;
  const { ticket, hostname, expiresAt } = result.body;
  if (typeof ticket !== 'string' || typeof hostname !== 'string' || typeof expiresAt !== 'number') return INVALID_RESPONSE;
  return { ok: true, ticket, hostname, expiresAt };
}

/** POST /v1/mcp-relay/eab: a one-time Google Trust Services EAB key (PAN-5495). Never log the result. */
export async function getMcpRelayEab(baseUrl: string, token: string, opts: ClientOptions = {}): Promise<McpRelayEabResult> {
  const result = await relayCall(baseUrl, 'POST', '/v1/mcp-relay/eab', token, opts.fetch ?? fetch);
  if (!result.ok) return result;
  const { keyId, hmacKey } = result.body;
  if (typeof keyId !== 'string' || keyId === '' || typeof hmacKey !== 'string' || hmacKey === '') return INVALID_RESPONSE;
  return { ok: true, keyId, hmacKey };
}
