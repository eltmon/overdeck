/**
 * PAN-6236 FR-8: the reason code and request shape the `/mcp` refusal entry carries. The shape
 * names no value from the body or the headers (NFR-1).
 */
import { describe, expect, it } from 'vitest';

import { isVersionProbe, mcpHeaderPresence, mcpRequestShape, refusalReason, rpcErrorCodeOf } from '../../../../src/lib/mcp/mcp-refusal.js';

describe('refusalReason', () => {
  it.each([
    ['Parse error: Invalid JSON-RPC message', 'invalid-jsonrpc'],
    ['Parse error: Invalid JSON', 'invalid-json'],
    ['Bad Request: Unsupported protocol version: 2026-06-18 (supported versions: 2025-11-25)', 'unsupported-protocol-version'],
    ['Invalid Request: Only one initialization request is allowed', 'multiple-initialize'],
    ['Invalid Request: Batch must not exceed 100 messages', 'batch-too-large'],
    ['Not Acceptable: Client must accept both application/json and text/event-stream', 'not-acceptable'],
    ['Unsupported Media Type: Content-Type must be application/json', 'unsupported-media-type'],
    ['Payload Too Large: Request body must not exceed 4194304 bytes', 'body-too-large'],
    ['Parse error', 'handler-error'],
    ['Something else', 'other'],
  ])('maps %j to %s', (message, reason) => {
    expect(refusalReason(message)).toBe(reason);
  });

  it('answers other when the transport reported nothing', () => {
    expect(refusalReason(undefined)).toBe('other');
  });
});

describe('mcpRequestShape', () => {
  it('names an empty body and a body that is not JSON', () => {
    expect(mcpRequestShape('', null)).toEqual({ body: 'empty', protocolVersion: null });
    expect(mcpRequestShape('nope', null)).toEqual({ body: 'not-json', protocolVersion: null });
  });

  it('describes an empty object', () => {
    expect(mcpRequestShape('{}', null)).toEqual({ body: 'object', keys: [], otherKeys: 0, methods: [], idType: 'missing', protocolVersion: null });
  });

  it('describes a request with a null id', () => {
    expect(mcpRequestShape('{"jsonrpc":"2.0","id":null,"method":"tools/list"}', null)).toMatchObject({
      body: 'object', keys: ['id', 'jsonrpc', 'method'], methods: ['tools/list'], idType: 'null',
    });
  });

  it('counts a batch and lists its methods', () => {
    const batch = JSON.stringify([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
    ]);
    expect(mcpRequestShape(batch, null)).toMatchObject({ body: 'batch', count: 2, methods: ['initialize', 'notifications/initialized'] });
  });

  it('never names an unsafe method or an unknown key', () => {
    const shape = mcpRequestShape(JSON.stringify({ jsonrpc: '2.0', id: 1, method: '<script>', token: 'secret-value' }), null);
    expect(shape.methods).toEqual(['other']);
    expect(shape.otherKeys).toBe(1);
    expect(JSON.stringify(shape)).not.toContain('token');
    expect(JSON.stringify(shape)).not.toContain('secret-value');
    expect(JSON.stringify(shape)).not.toContain('<script>');
  });

  it('keeps a date protocol version, hides any other value and reports a missing header as null', () => {
    expect(mcpRequestShape('{}', '2026-06-18').protocolVersion).toBe('2026-06-18');
    expect(mcpRequestShape('{}', 'abc').protocolVersion).toBe('other');
    expect(mcpRequestShape('{}', null).protocolVersion).toBeNull();
  });
});

describe('PAN-6291 helpers', () => {
  const PROBE_BODY = JSON.stringify({
    jsonrpc: '2.0',
    id: 0,
    method: 'server/discover',
    params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
  });

  it('mcpHeaderPresence reports presence only, never a value', () => {
    const present = mcpHeaderPresence(new Headers({ 'mcp-session-id': 'abc', accept: 'application/json' }));
    expect(present).toEqual({ hasSessionId: true, hasAccept: true });
    expect(JSON.stringify(present)).not.toContain('abc');
    expect(mcpHeaderPresence(new Headers())).toEqual({ hasSessionId: false, hasAccept: false });
  });

  it('rpcErrorCodeOf reads the integer error code of a JSON-RPC error body', () => {
    expect(rpcErrorCodeOf('{"jsonrpc":"2.0","error":{"code":-32000,"message":"x"},"id":null}')).toBe(-32000);
  });

  it.each(['{"error":{"code":"x"}}', '[]', 'nope', ''])('rpcErrorCodeOf answers null for %j', (text) => {
    expect(rpcErrorCodeOf(text)).toBeNull();
  });

  it('isVersionProbe recognises a newer-revision server/discover probe', () => {
    expect(isVersionProbe(400, 'unsupported-protocol-version', mcpRequestShape(PROBE_BODY, '2026-07-28'))).toBe(true);
  });

  const toolsList = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const discoverBatch = JSON.stringify([JSON.parse(PROBE_BODY), { ...JSON.parse(PROBE_BODY), id: 1 }]);
  it.each([
    ['status 406', 406, 'unsupported-protocol-version', PROBE_BODY, '2026-07-28'],
    ['reason invalid-json', 400, 'invalid-json', PROBE_BODY, '2026-07-28'],
    ['a tools/list body', 400, 'unsupported-protocol-version', toolsList, '2026-07-28'],
    ['a batch of two server/discover', 400, 'unsupported-protocol-version', discoverBatch, '2026-07-28'],
    ['header 2025-11-25 (not newer)', 400, 'unsupported-protocol-version', PROBE_BODY, '2025-11-25'],
    ['header abc', 400, 'unsupported-protocol-version', PROBE_BODY, 'abc'],
    ['no header', 400, 'unsupported-protocol-version', PROBE_BODY, null],
  ] as const)('isVersionProbe answers false for %s', (_label, status, reason, body, header) => {
    expect(isVersionProbe(status, reason, mcpRequestShape(body, header))).toBe(false);
  });
});
