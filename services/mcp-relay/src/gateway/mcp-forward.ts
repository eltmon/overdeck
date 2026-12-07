// PAN-6243 WI-17 (FR-1, FR-5, FR-11, NFR-4, G-21): POST /mcp at the shared
// address. In order: the token seal, then the machine's tunnel (open, shared,
// same account), then the per-hostname rate limit, then the body size, then one
// machine fetch with the wrapped machine token. Only allow-listed headers pass
// in either direction, and the response (SSE included) streams through without
// buffering. The gateway never reads or logs a body; it only counts bytes. An
// offline or unshared machine is 503 with Retry-After, never 401, so the
// assistant keeps its sign-in.

import { Transform, type TransformCallback } from 'node:stream';
import { RELAY_HOST_SUFFIX } from '../../../../packages/contracts/src/mcp-relay.ts';
import { type GatewayHandler, type GatewayRequest, bearerOf, sendJson, sendText } from './context.ts';
import { unwrapToken } from './seal.ts';

export const MAX_MCP_BODY_BYTES = 1_048_576;
const REQUEST_HEADERS = ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id', 'content-length'] as const;
const RESPONSE_HEADERS = ['content-type', 'mcp-session-id', 'cache-control', 'retry-after'] as const;

export const OFFLINE_TEXT = {
  no_tunnel: 'The Overdeck machine for this sign-in is offline. Try again when it is online.',
  not_shared:
    'The Overdeck machine for this sign-in is not reachable through mcp.overdeck.ai. Turn on Reachable through mcp.overdeck.ai in Settings → Anywhere on that machine.',
  wrong_account: 'The Overdeck machine for this sign-in belongs to another overdeck.ai account.',
} as const;

function challenge(origin: string, invalid: boolean): string {
  const base = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;
  return invalid ? `${base}, error="invalid_token"` : base;
}

function unauthorized(r: GatewayRequest, invalid: boolean, outcome: string): void {
  r.note({ outcome });
  const headers = { 'www-authenticate': challenge(r.deps.origin, invalid) };
  if (invalid) sendJson(r, 401, { error: 'invalid_token' }, headers);
  else sendText(r, 401, '', headers);
}

function offline(r: GatewayRequest, cause: keyof typeof OFFLINE_TEXT, outcome: string = cause): void {
  r.note({ outcome });
  sendJson(r, 503, { jsonrpc: '2.0', id: null, error: { code: -32000, message: OFFLINE_TEXT[cause] } }, { 'retry-after': '30' });
}

function tooLarge(r: GatewayRequest): void {
  r.note({ outcome: 'too_large' });
  sendJson(r, 413, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'The request body is too large.' } });
}

/** Counts request bytes into the log line and errors once they pass the cap. */
class CappedCounter extends Transform {
  overflowed = false;
  private seen = 0;
  private readonly onBytes: (n: number) => void;
  constructor(onBytes: (n: number) => void) {
    super();
    this.onBytes = onBytes;
  }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    this.seen += chunk.length;
    this.onBytes(chunk.length);
    if (this.seen > MAX_MCP_BODY_BYTES) {
      this.overflowed = true;
      done(new Error('request body too large'));
      return;
    }
    done(null, chunk);
  }
}

export const mcpForward: GatewayHandler = async (r) => {
  const { deps, req, res } = r;
  if (req.method !== 'POST') {
    r.note({ outcome: 'method_not_allowed' });
    return sendText(r, 405, 'method not allowed', { allow: 'POST' });
  }

  const bearer = bearerOf(req);
  if (bearer === null) return unauthorized(r, false, 'bad_token');
  const unwrapped = unwrapToken(deps.key, 'access', bearer);
  if (unwrapped === null) return unauthorized(r, true, 'bad_token');
  const { claims, machineToken } = unwrapped;
  const hostname = claims.label + RELAY_HOST_SUFFIX;
  r.note({ hostname, accountId: claims.uid });

  const tunnel = deps.tunnels.tunnelFor(hostname);
  if (tunnel === null) return offline(r, 'no_tunnel');
  if (tunnel.shared === null) return offline(r, 'not_shared');
  if (tunnel.userId !== claims.uid) return offline(r, 'wrong_account');

  const hit = deps.limits.hit('mcp', hostname);
  if (!hit.allowed) {
    r.note({ outcome: 'rate_limited' });
    return sendJson(r, 429, { error: 'rate_limited' }, { 'retry-after': String(hit.retryAfterSeconds) });
  }

  const declared = req.headers['content-length'];
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > MAX_MCP_BODY_BYTES)) return tooLarge(r);

  const headers: Record<string, string> = { authorization: `Bearer ${machineToken}` };
  for (const name of REQUEST_HEADERS) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  const counter = new CappedCounter((n) => r.note({ bytesIn: n }));
  let responded = false;
  counter.on('error', () => {
    // An overflow after the machine answered cannot become a 413: drop the client connection.
    if (responded) req.socket.destroy();
  });
  req.pipe(counter);

  const result = await deps.machine(hostname, r.client, { method: 'POST', path: '/mcp', headers, body: counter });
  if (!result.ok) {
    req.unpipe(counter);
    if (counter.overflowed) return tooLarge(r);
    if (result.reason === 'busy') {
      r.note({ outcome: 'busy' });
      return sendJson(r, 429, { error: 'rate_limited' }, { 'retry-after': '1' });
    }
    return offline(r, 'no_tunnel', result.reason);
  }
  responded = true;

  if (result.status === 401) {
    result.body.resume();
    result.release();
    return unauthorized(r, true, 'machine_401');
  }

  const out: Record<string, string> = {};
  for (const name of RESPONSE_HEADERS) {
    const value = result.headers[name];
    if (typeof value === 'string') out[name] = value;
  }
  r.note({ outcome: 'ok' });
  res.writeHead(result.status, out);
  // SSE: send the headers now, so the client sees the stream open before the first event.
  res.flushHeaders();
  await new Promise<void>((resolve) => {
    const done = () => {
      result.release();
      resolve();
    };
    res.once('close', done);
    res.once('finish', done);
    result.body.on('data', (chunk: Buffer) => r.note({ bytesOut: chunk.length }));
    result.body.once('error', () => res.destroy());
    result.body.pipe(res);
  });
};
