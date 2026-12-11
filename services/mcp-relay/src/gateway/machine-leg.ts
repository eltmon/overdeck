// PAN-6243 WI-14 (FR-3, FR-12, NFR-12, G-7, G-22): the second half of a
// gateway sign-in. The browser sees the chosen machine's own authorize page,
// proxied under /m/<host label>/ on the gateway origin, so the page's relative
// status poll reaches the gateway's status proxy. The gateway builds the
// machine's authorize query from the flow alone (the browser's query is
// ignored), never copies set-cookie, and checks on every proxied request that
// the machine is still shared and owned by the signed-in account. When the
// owner approves, the page goes to /oauth/machine-callback, which turns the
// machine code into a single-use gateway code for the client.

import { RELAY_HOST_SUFFIX } from '../../../../packages/contracts/src/mcp-relay.ts';
import {
  CLEAR_FLOW_COOKIE,
  type Flow,
  type GatewayHandler,
  type GatewayRequest,
  readCapped,
  readFlowCookie,
  redirectWith,
  sendJson,
  sendRedirect,
} from './context.ts';
import { TEXT, errorPage, flowFrom } from './sign-in.ts';

const MACHINE_PATH_RE = /^\/m\/([a-z][a-z2-7]{11})\/oauth\/mcp\/authorize(\/status)?$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_PAGE_BYTES = 256 * 1024;
const MAX_STATUS_BYTES = 16_384;
const PAGE_HEADERS = ['content-type', 'content-security-policy', 'cache-control', 'referrer-policy', 'x-frame-options'] as const;
const MACHINE_ERRORS = new Set(['access_denied', 'invalid_request', 'unsupported_response_type', 'server_error']);
const NOT_REACHABLE = 'That machine is not reachable through mcp.overdeck.ai right now.';

/** The host label in a /m/<host label>/oauth/mcp/authorize[/status] path, or null. */
export function machinePathLabel(path: string): string | null {
  return MACHINE_PATH_RE.exec(path)?.[1] ?? null;
}

/** True while the flow's machine is still shared and owned by the flow's account (G-22). */
function machineStillShared(r: GatewayRequest, flow: Flow): boolean {
  if (flow.hostLabel === null || flow.identity === null) return false;
  const tunnel = r.deps.tunnels.tunnelFor(flow.hostLabel + RELAY_HOST_SUFFIX);
  return tunnel !== null && tunnel.shared !== null && tunnel.userId === flow.identity.userId;
}

function noteFlow(r: GatewayRequest, flow: Flow): void {
  if (flow.identity !== null) r.note({ accountId: flow.identity.userId });
  if (flow.hostLabel !== null) r.note({ hostname: flow.hostLabel + RELAY_HOST_SUFFIX });
}

export const machinePage: GatewayHandler = async (r) => {
  const { deps } = r;
  const label = machinePathLabel(r.path);
  const flow = flowFrom(r, r.url.searchParams.get('flow'));
  if (flow === null || label === null || flow.hostLabel !== label || flow.machineClientId === null || flow.identity === null) {
    return errorPage(r, 400, TEXT.expired, 'expired');
  }
  noteFlow(r, flow);
  if (!machineStillShared(r, flow)) return errorPage(r, 503, NOT_REACHABLE, 'not_shared');

  // G-7: the machine's query comes from the flow; every browser parameter except `flow` is ignored.
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: flow.machineClientId,
    redirect_uri: `${deps.origin}/oauth/machine-callback`,
    code_challenge: flow.codeChallenge,
    code_challenge_method: 'S256',
    state: flow.id,
  });
  if (flow.levels !== '') query.set('scope', flow.levels);
  const result = await deps.machine(label + RELAY_HOST_SUFFIX, r.client, {
    method: 'GET',
    path: `/oauth/mcp/authorize?${query.toString()}`,
    headers: { accept: 'text/html' },
  });
  if (!result.ok) return errorPage(r, 502, TEXT.didNotAnswer, result.reason);
  try {
    const contentType = String(result.headers['content-type'] ?? '');
    if ((result.status === 200 || result.status === 400) && /^text\/html\b/i.test(contentType)) {
      const body = await readCapped(result.body, MAX_PAGE_BYTES);
      if (!Buffer.isBuffer(body)) return errorPage(r, 502, TEXT.didNotAnswer, 'bad_page');
      const headers: Record<string, string> = { 'content-length': String(body.length) };
      for (const name of PAGE_HEADERS) {
        const value = result.headers[name];
        if (typeof value === 'string') headers[name] = value;
      }
      r.note({ outcome: result.status === 200 ? 'ok' : 'machine_400' });
      r.res.writeHead(result.status, headers);
      r.res.end(body);
      r.note({ bytesOut: body.length });
      return;
    }
    const location = result.headers.location;
    if (result.status === 302 && typeof location === 'string' && location.startsWith(`${deps.origin}/oauth/machine-callback?`)) {
      r.note({ outcome: 'ok' });
      return sendRedirect(r, 302, location);
    }
    return errorPage(r, 502, TEXT.didNotAnswer, 'bad_page');
  } finally {
    result.release();
  }
};

export const machineStatus: GatewayHandler = async (r) => {
  const { deps } = r;
  const expired = () => {
    r.note({ outcome: 'expired' });
    sendJson(r, 404, { status: 'expired' });
  };
  const cookie = readFlowCookie(r.req);
  const flow = cookie === null ? null : deps.flows.get(cookie.flowId, cookie.nonce);
  const label = machinePathLabel(r.path);
  const requestId = r.url.searchParams.get('request') ?? '';
  if (flow === null || label === null || flow.hostLabel !== label || !REQUEST_ID_RE.test(requestId)) return expired();
  noteFlow(r, flow);
  const pending = (outcome: string) => {
    r.note({ outcome });
    sendJson(r, 200, { status: 'pending' });
  };
  if (!machineStillShared(r, flow)) return pending('not_shared');
  const result = await deps.machine(label + RELAY_HOST_SUFFIX, r.client, {
    method: 'GET',
    path: `/oauth/mcp/authorize/status?request=${encodeURIComponent(requestId)}`,
    headers: { accept: 'application/json' },
  });
  if (!result.ok) return pending(result.reason);
  try {
    if (result.status !== 200) return pending('machine_error');
    const body = await readCapped(result.body, MAX_STATUS_BYTES);
    if (!Buffer.isBuffer(body)) return pending('machine_error');
    try {
      JSON.parse(body.toString('utf8'));
    } catch {
      return pending('machine_error');
    }
    const headers: Record<string, string> = {
      'content-type': typeof result.headers['content-type'] === 'string' ? result.headers['content-type'] : 'application/json',
      'cache-control': typeof result.headers['cache-control'] === 'string' ? result.headers['cache-control'] : 'no-store',
      'content-length': String(body.length),
    };
    r.note({ outcome: 'ok' });
    r.res.writeHead(200, headers);
    r.res.end(body);
    r.note({ bytesOut: body.length });
  } finally {
    result.release();
  }
};

export const machineCallback: GatewayHandler = async (r) => {
  const { deps } = r;
  const params = r.url.searchParams;
  const flow = flowFrom(r, params.get('state'));
  if (flow === null || flow.machineClientId === null || flow.hostLabel === null || flow.identity === null) {
    return errorPage(r, 400, TEXT.expired, 'expired');
  }
  noteFlow(r, flow);
  const back = (values: Record<string, string>, outcome: string) => {
    deps.flows.delete(flow.id);
    r.note({ outcome });
    const location = redirectWith(flow.redirectUri, { ...values, state: flow.clientState ?? undefined, iss: deps.origin });
    sendRedirect(r, 302, location, { 'set-cookie': CLEAR_FLOW_COOKIE });
  };
  const machineError = params.get('error');
  if (machineError !== null) {
    const error = MACHINE_ERRORS.has(machineError) ? machineError : 'access_denied';
    return back({ error }, error);
  }
  const machineCode = params.get('code');
  if (machineCode === null || machineCode === '' || machineCode.length > 512) return back({ error: 'server_error' }, 'bad_code');
  const code = deps.flows.putCode({
    clientId: flow.clientId,
    redirectUri: flow.redirectUri,
    hostLabel: flow.hostLabel,
    identity: flow.identity,
    machineClientId: flow.machineClientId,
    machineCode,
    openid: flow.openid,
    nonce: flow.nonce,
  });
  if (code === null) return errorPage(r, 503, TEXT.tooMany, 'too_many');
  back({ code }, 'ok');
};
