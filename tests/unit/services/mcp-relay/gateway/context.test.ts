import type http from 'node:http';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  CLEAR_FLOW_COOKIE,
  type GatewayRequest,
  type NoteFields,
  bearerOf,
  flowCookie,
  isSameOrigin,
  readBody,
  readFlowCookie,
  redirectWith,
  sendHtml,
  sendJson,
  sendRedirect,
} from '../../../../../services/mcp-relay/src/gateway/context.ts';

const FLOW = '0123456789abcdef0123456789abcdef';
const NONCE = 'fedcba9876543210fedcba9876543210';

function fakeReq(headers: http.IncomingHttpHeaders, chunks: Buffer[] = []): http.IncomingMessage {
  const stream = new PassThrough();
  for (const chunk of chunks) stream.write(chunk);
  stream.end();
  return Object.assign(stream, { headers }) as unknown as http.IncomingMessage;
}

function fakeResponse() {
  const out = { status: 0, headers: {} as Record<string, string | string[]>, body: Buffer.alloc(0), notes: [] as NoteFields[] };
  const res = {
    writeHead(status: number, headers: Record<string, string | string[]>) {
      out.status = status;
      out.headers = headers;
    },
    end(body: Buffer) {
      out.body = body;
    },
  };
  const r = { res, note: (fields: NoteFields) => out.notes.push(fields) } as unknown as GatewayRequest;
  return { r, out };
}

describe('gateway context helpers (PAN-6243 WI-4)', () => {
  it('readBody refuses a declared oversized body without reading it', async () => {
    const req = fakeReq({ 'content-length': '101' }, [Buffer.alloc(101)]);
    await expect(readBody(req, 100)).resolves.toBe('too_large');
  });

  it('readBody refuses an undeclared body once it passes maxBytes', async () => {
    const req = fakeReq({}, [Buffer.alloc(60), Buffer.alloc(60)]);
    await expect(readBody(req, 100)).resolves.toBe('too_large');
  });

  it('readBody returns a body within the limit', async () => {
    const req = fakeReq({ 'content-length': '5' }, [Buffer.from('hello')]);
    await expect(readBody(req, 100)).resolves.toEqual(Buffer.from('hello'));
  });

  it('readFlowCookie reads a well-formed cookie and rejects malformed ones', () => {
    expect(readFlowCookie(fakeReq({ cookie: `a=b; __Host-odg_flow=${FLOW}.${NONCE}; c=d` }))).toEqual({ flowId: FLOW, nonce: NONCE });
    for (const cookie of [
      `__Host-odg_flow=${FLOW}`,
      `__Host-odg_flow=${FLOW}.`,
      `__Host-odg_flow=.${NONCE}`,
      `__Host-odg_flow=${FLOW.toUpperCase()}.${NONCE}`,
      `__Host-odg_flow=${FLOW}.${NONCE}0`,
      `__Host-odg_flow=${FLOW.slice(1)}z.${NONCE}`,
      'other=1',
    ]) {
      expect(readFlowCookie(fakeReq({ cookie })), cookie).toBeNull();
    }
    expect(readFlowCookie(fakeReq({}))).toBeNull();
  });

  it('isSameOrigin is false without an origin header and true only for an exact match', () => {
    expect(isSameOrigin(fakeReq({}), 'https://mcp.overdeck.ai')).toBe(false);
    expect(isSameOrigin(fakeReq({ origin: 'https://mcp.overdeck.ai.evil.test' }), 'https://mcp.overdeck.ai')).toBe(false);
    expect(isSameOrigin(fakeReq({ origin: 'https://mcp.overdeck.ai' }), 'https://mcp.overdeck.ai')).toBe(true);
  });

  it('sendHtml sets the CSP with the page nonce and the framing headers', () => {
    const { r, out } = fakeResponse();
    sendHtml(r, 200, '<p>hi</p>', 'abc123');
    expect(out.status).toBe(200);
    expect(out.headers['content-security-policy']).toBe(
      "default-src 'none'; style-src 'nonce-abc123'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    expect(out.headers['x-frame-options']).toBe('DENY');
    // A browser keeps the real Origin on the page's own form POST only when the policy is not no-referrer.
    expect(out.headers['referrer-policy']).toBe('same-origin');
    expect(out.headers['cache-control']).toBe('no-store');
    expect(out.notes).toEqual([{ bytesOut: 9 }]);
  });

  it('sendJson and sendRedirect set no-store', () => {
    const json = fakeResponse();
    sendJson(json.r, 400, { error: 'invalid_request' });
    expect(json.out.headers).toMatchObject({ 'content-type': 'application/json', 'cache-control': 'no-store' });
    expect(JSON.parse(json.out.body.toString())).toEqual({ error: 'invalid_request' });
    const redirect = fakeResponse();
    sendRedirect(redirect.r, 303, '/next', { 'set-cookie': CLEAR_FLOW_COOKIE });
    expect(redirect.out).toMatchObject({ status: 303, headers: { location: '/next', 'cache-control': 'no-store', 'set-cookie': CLEAR_FLOW_COOKIE } });
  });

  it('redirectWith keeps an existing query and skips undefined values', () => {
    expect(redirectWith('https://client.example/cb?keep=1', { code: 'c', state: undefined, iss: 'https://mcp.overdeck.ai' })).toBe(
      'https://client.example/cb?keep=1&code=c&iss=https%3A%2F%2Fmcp.overdeck.ai',
    );
  });

  it('bearerOf reads the credential with any scheme case', () => {
    expect(bearerOf(fakeReq({ authorization: 'Bearer abc' }))).toBe('abc');
    expect(bearerOf(fakeReq({ authorization: 'bearer abc' }))).toBe('abc');
    expect(bearerOf(fakeReq({ authorization: 'Basic abc' }))).toBeNull();
    expect(bearerOf(fakeReq({}))).toBeNull();
  });

  it('flowCookie builds the G-6 cookie', () => {
    expect(flowCookie(FLOW, NONCE)).toBe(`__Host-odg_flow=${FLOW}.${NONCE}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=900`);
  });
});
