/**
 * PAN-6236 FR-8: the reason code and request shape the `/mcp` refusal entry carries. The shape
 * names no value from the body or the headers (NFR-1).
 */
import { describe, expect, it } from 'vitest';

import { mcpRequestShape, refusalReason } from '../../../../src/lib/mcp/mcp-refusal.js';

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
