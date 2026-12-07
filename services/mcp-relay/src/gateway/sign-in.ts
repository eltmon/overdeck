// PAN-6243 WI-13 (FR-2, FR-3, FR-12, FR-13, NFR-12): the first half of a
// gateway sign-in. GET /oauth/authorize checks the client and starts a flow
// bound to the browser by the flow cookie; the account callback (or the
// reviewer sign-in) attaches an overdeck.ai identity; the picker lists that
// account's shared machines; POST /oauth/pick registers a machine client at
// the chosen machine and sends the browser to the proxied authorize page
// (machine-leg.ts). Every error after the redirect check goes back to the
// client with `iss` (RFC 9207).

import { createHash, timingSafeEqual } from 'node:crypto';
import { relayLabelOf } from '../../../../packages/contracts/src/mcp-relay.ts';
import {
  CLEAR_FLOW_COOKIE,
  type Flow,
  type GatewayHandler,
  type GatewayRequest,
  flowCookie,
  isSameOrigin,
  readBody,
  readCapped,
  readFlowCookie,
  redirectWith,
  sendHtml,
  sendRedirect,
  sendText,
} from './context.ts';
import { s256 } from './identity.ts';
import { renderErrorPage, renderLandingPage, renderPickerPage, renderReviewLoginPage } from './pages.ts';
import { redirectUriMatches } from './redirect-uris.ts';
import { verifyClient } from './seal.ts';

export const TEXT = {
  notRegistered: 'This app is not registered with mcp.overdeck.ai. Start again from your app.',
  badReturn: 'The return address does not match this app.',
  tooMany: 'Too many sign-ins are in progress. Try again in a few minutes.',
  expired: 'This sign-in expired or was replaced. Start again from your app.',
  accountFailed: 'overdeck.ai sign-in did not complete. Start again from your app.',
  notThisPage: 'This request did not come from mcp.overdeck.ai. Start again from your app.',
  tooManyAttempts: 'Too many attempts. Try again later.',
  wrongLogin: 'Wrong username or password.',
  noLonger: 'That machine is no longer reachable through mcp.overdeck.ai.',
  didNotAnswer: 'That machine did not answer. Check that it is online, then try again.',
} as const;

const PKCE_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const LEVEL_WORDS = ['read', 'message', 'operate', 'approve'] as const;
const MAX_STATE_CHARS = 500;
const MAX_FORM_BYTES = 4_096;
const MAX_MACHINE_JSON_BYTES = 16_384;

export function errorPage(r: GatewayRequest, status: number, message: string, outcome: string, headers: Record<string, string> = {}): void {
  const nonce = r.deps.randomHex(16);
  r.note({ outcome });
  sendHtml(r, status, renderErrorPage({ nonce, message }), nonce, headers);
}

/** The flow named by `flowId` when the browser's cookie names the same flow and its nonce matches. */
export function flowFrom(r: GatewayRequest, flowId: string | null): Flow | null {
  const cookie = readFlowCookie(r.req);
  if (cookie === null || flowId === null || cookie.flowId !== flowId) return null;
  return r.deps.flows.get(cookie.flowId, cookie.nonce);
}

function isForm(r: GatewayRequest): boolean {
  const type = r.req.headers['content-type'] ?? '';
  return type.split(';')[0]!.trim().toLowerCase() === 'application/x-www-form-urlencoded';
}

/** The posted form, or null after answering the request (wrong type or too large). */
async function readForm(r: GatewayRequest): Promise<URLSearchParams | null> {
  if (!isForm(r)) {
    errorPage(r, 400, TEXT.expired, 'bad_form');
    return null;
  }
  const body = await readBody(r.req, MAX_FORM_BYTES);
  if (body === 'too_large') {
    errorPage(r, 400, TEXT.expired, 'too_large');
    return null;
  }
  r.note({ bytesIn: body.length });
  return new URLSearchParams(body.toString('utf8'));
}

function sharedMachines(r: GatewayRequest, userId: string): Array<{ hostname: string; label: string; hostLabel: string }> {
  const out: Array<{ hostname: string; label: string; hostLabel: string }> = [];
  for (const tunnel of r.deps.tunnels.sharedTunnelsFor(userId)) {
    const hostLabel = relayLabelOf(tunnel.hostname);
    if (hostLabel !== null) out.push({ ...tunnel, hostLabel });
  }
  return out;
}

export function renderPicker(r: GatewayRequest, flow: Flow, status: number, notice: string | null, outcome: string): void {
  const nonce = r.deps.randomHex(16);
  const machines = flow.identity === null ? [] : sharedMachines(r, flow.identity.userId);
  if (flow.identity !== null) r.note({ accountId: flow.identity.userId });
  r.note({ outcome });
  sendHtml(r, status, renderPickerPage({ nonce, flowId: flow.id, machines, notice }), nonce);
}

function clientRedirect(r: GatewayRequest, flow: Flow, error: string, outcome: string): void {
  r.deps.flows.delete(flow.id);
  r.note({ outcome });
  const location = redirectWith(flow.redirectUri, { error, state: flow.clientState ?? undefined, iss: r.deps.origin });
  sendRedirect(r, 302, location, { 'set-cookie': CLEAR_FLOW_COOKIE });
}

export const authorize: GatewayHandler = async (r) => {
  const { deps } = r;
  const params = r.url.searchParams;
  const clientId = params.get('client_id') ?? '';
  const client = verifyClient(deps.key, clientId);
  if (client === null) return errorPage(r, 400, TEXT.notRegistered, 'unknown_client');
  const redirectUri = params.get('redirect_uri');
  if (redirectUri === null || !redirectUriMatches(client.redirectUris, redirectUri)) {
    return errorPage(r, 400, TEXT.badReturn, 'bad_redirect');
  }

  const state = params.get('state');
  const redirectError = (error: string, description: string) => {
    r.note({ outcome: error });
    const location = redirectWith(redirectUri, {
      error,
      error_description: description,
      state: state ?? undefined,
      iss: deps.origin,
    });
    sendRedirect(r, 302, location);
  };
  if (params.get('response_type') !== 'code') return redirectError('unsupported_response_type', 'response_type must be code');
  const codeChallenge = params.get('code_challenge');
  if (codeChallenge === null || !PKCE_RE.test(codeChallenge) || params.get('code_challenge_method') !== 'S256') {
    return redirectError('invalid_request', 'an S256 code_challenge is required');
  }
  if (state !== null && state.length > MAX_STATE_CHARS) {
    return redirectError('invalid_request', `state must be at most ${MAX_STATE_CHARS} characters`);
  }
  if (params.getAll('resource').some((resource) => resource !== `${deps.origin}/mcp`)) {
    return redirectError('invalid_target', `resource must be ${deps.origin}/mcp`);
  }
  const nonce = params.get('nonce');
  if (nonce !== null && (nonce.length < 1 || nonce.length > 255)) {
    return redirectError('invalid_request', 'nonce must be 1 to 255 characters');
  }

  // G-15: unknown scope words are ignored; the machine picks the lowest level named.
  const words = (params.get('scope') ?? '').split(' ');
  const created = deps.flows.create({
    clientId,
    clientName: client.name,
    redirectUri,
    clientState: state,
    codeChallenge,
    levels: LEVEL_WORDS.filter((level) => words.includes(level)).join(' '),
    openid: words.includes('openid'),
    nonce,
    accountVerifier: deps.randomHex(32),
  });
  if (created === null) return errorPage(r, 503, TEXT.tooMany, 'too_many');

  const { flow, cookieNonce } = created;
  const pageNonce = deps.randomHex(16);
  const html = renderLandingPage({
    nonce: pageNonce,
    clientName: client.name,
    redirectHost: new URL(redirectUri).host,
    accountHref: deps.identity.startUrl(flow.id, s256(flow.accountVerifier)),
    reviewHref: deps.reviewLogin === null ? null : `/oauth/review-login?flow=${flow.id}`,
  });
  r.note({ outcome: 'ok' });
  sendHtml(r, 200, html, pageNonce, { 'set-cookie': flowCookie(flow.id, cookieNonce) });
};

export const accountCallback: GatewayHandler = async (r) => {
  const params = r.url.searchParams;
  const flow = flowFrom(r, params.get('state'));
  if (flow === null) return errorPage(r, 400, TEXT.expired, 'expired');
  if (params.has('error')) return clientRedirect(r, flow, 'access_denied', 'access_denied');
  const code = params.get('code');
  if (code === null || code === '') return errorPage(r, 502, TEXT.accountFailed, 'account_failed');
  const result = await r.deps.identity.redeem(code, flow.accountVerifier);
  if (!result.ok) {
    if (result.reason === 'access_denied') return clientRedirect(r, flow, 'access_denied', 'access_denied');
    return errorPage(r, 502, TEXT.accountFailed, 'account_failed');
  }
  flow.identity = result.identity;
  renderPicker(r, flow, 200, null, 'ok');
};

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export const reviewLogin: GatewayHandler = async (r) => {
  const { deps } = r;
  const login = deps.reviewLogin;
  if (login === null) {
    r.note({ outcome: 'not_found' });
    return sendText(r, 404, 'not found');
  }
  if (r.req.method === 'GET') {
    const flow = flowFrom(r, r.url.searchParams.get('flow'));
    if (flow === null) return errorPage(r, 400, TEXT.expired, 'expired');
    const nonce = deps.randomHex(16);
    r.note({ outcome: 'ok' });
    return sendHtml(r, 200, renderReviewLoginPage({ nonce, flowId: flow.id, error: null }), nonce);
  }
  if (!isSameOrigin(r.req, deps.origin)) return errorPage(r, 403, TEXT.notThisPage, 'forbidden');
  const hit = deps.limits.hit('review_login', r.client.ip);
  if (!hit.allowed) {
    return errorPage(r, 429, TEXT.tooManyAttempts, 'rate_limited', { 'retry-after': String(hit.retryAfterSeconds) });
  }
  const form = await readForm(r);
  if (form === null) return;
  const flow = flowFrom(r, form.get('flow'));
  if (flow === null) return errorPage(r, 400, TEXT.expired, 'expired');
  const presented = Buffer.from(sha256Hex(form.get('password') ?? ''));
  const expected = Buffer.from(login.passwordSha256);
  const passwordOk = presented.length === expected.length && timingSafeEqual(presented, expected);
  if (!passwordOk || form.get('username') !== login.username) {
    const nonce = deps.randomHex(16);
    r.note({ outcome: 'bad_login' });
    return sendHtml(r, 401, renderReviewLoginPage({ nonce, flowId: flow.id, error: TEXT.wrongLogin }), nonce);
  }
  flow.identity = login.identity;
  renderPicker(r, flow, 200, null, 'ok');
};

export const pick: GatewayHandler = async (r) => {
  const { deps } = r;
  if (r.req.method === 'GET') {
    const flow = flowFrom(r, r.url.searchParams.get('flow'));
    if (flow === null || flow.identity === null) return errorPage(r, 400, TEXT.expired, 'expired');
    return renderPicker(r, flow, 200, null, 'ok');
  }
  if (!isSameOrigin(r.req, deps.origin)) return errorPage(r, 403, TEXT.notThisPage, 'forbidden');
  const form = await readForm(r);
  if (form === null) return;
  const flow = flowFrom(r, form.get('flow'));
  if (flow === null || flow.identity === null) return errorPage(r, 400, TEXT.expired, 'expired');
  const identity = flow.identity;
  r.note({ accountId: identity.userId });

  const chosen = sharedMachines(r, identity.userId).find((machine) => machine.hostLabel === form.get('machine'));
  if (chosen === undefined) return renderPicker(r, flow, 409, TEXT.noLonger, 'not_shared');
  r.note({ hostname: chosen.hostname });

  const registration = Buffer.from(
    JSON.stringify({
      client_name: `${flow.clientName.slice(0, 70)} (through mcp.overdeck.ai)`,
      redirect_uris: [`${deps.origin}/oauth/machine-callback`],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  );
  const result = await deps.machine(chosen.hostname, r.client, {
    method: 'POST',
    path: '/oauth/mcp/register',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: registration,
  });
  if (!result.ok) return renderPicker(r, flow, 503, TEXT.didNotAnswer, result.reason);
  const raw = await readCapped(result.body, MAX_MACHINE_JSON_BYTES);
  result.release();
  let body: Record<string, unknown> | null = null;
  if (Buffer.isBuffer(raw)) {
    try {
      const parsed: unknown = JSON.parse(raw.toString('utf8'));
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      body = null;
    }
  }
  if (result.status >= 400 && result.status < 500) {
    const detail = typeof body?.error_description === 'string' ? body.error_description : typeof body?.error === 'string' ? body.error : '';
    const message = detail === '' ? 'The machine refused this sign-in.' : `The machine refused this sign-in: ${detail.slice(0, 200)}`;
    return errorPage(r, 502, message, 'machine_refused');
  }
  const machineClientId = body?.client_id;
  if (result.status !== 201 || typeof machineClientId !== 'string' || machineClientId === '' || machineClientId.length > 128) {
    return renderPicker(r, flow, 503, TEXT.didNotAnswer, 'unreachable');
  }
  flow.hostLabel = chosen.hostLabel;
  flow.machineClientId = machineClientId;
  r.note({ outcome: 'ok' });
  sendRedirect(r, 303, `/m/${chosen.hostLabel}/oauth/mcp/authorize?flow=${flow.id}`);
};
