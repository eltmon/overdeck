/**
 * PAN-5492 W-2: the relay tag, the one public-ingress predicate and the trusted-local
 * refusal. A relay visitor controls every header, so the tag wins over all of them.
 */
import { PassThrough } from 'node:stream';

import { Option } from 'effect';
import { HttpServerRequest } from 'effect/unstable/http';
import { describe, expect, it } from 'vitest';

import {
  hasFunnelHeader,
  isRelaySocket,
  markRelaySocket,
  publicClientIp,
  publicIngressOf,
  publicIngressOfIncoming,
  relayTagOf,
} from '../public-ingress.js';
import { isLoopbackPeer, isTrustedLocalCaller, isTrustedLocalNodeRequest } from '../routes/dashboard-auth.js';

/** A request whose Node socket is a relay-tagged stream; its reported peer is 127.0.0.1. */
function relayRequest(method: string, rawUrl: string, headers: Record<string, string>, clientIp: string) {
  const socket = new PassThrough();
  markRelaySocket(socket, { clientIp });
  const request = HttpServerRequest.fromWeb(new Request('http://dashboard.test/', { method, headers }));
  Object.defineProperty(request.source, 'socket', { value: socket });
  return request.modify({ url: rawUrl, remoteAddress: Option.some('127.0.0.1') });
}

/** A request with no relay tag, reported from `remoteAddress`. */
function plainRequest(method: string, rawUrl: string, headers: Record<string, string>, remoteAddress = '127.0.0.1') {
  const request = HttpServerRequest.fromWeb(new Request('http://dashboard.test/', { method, headers }));
  return request.modify({ url: rawUrl, remoteAddress: Option.some(remoteAddress) });
}

describe('relay socket tag', () => {
  it('marks an object and never a non-object', () => {
    const socket = new PassThrough();
    expect(isRelaySocket(socket)).toBe(false);
    markRelaySocket(socket, { clientIp: '198.51.100.7' });
    expect(isRelaySocket(socket)).toBe(true);
    expect(relayTagOf(socket)).toEqual({ clientIp: '198.51.100.7', via: 'passthrough' });
    for (const value of [undefined, null, 'socket', 42]) expect(isRelaySocket(value)).toBe(false);
  });

  it('does not copy the client IP into remoteAddress', () => {
    const socket = new PassThrough() as PassThrough & { remoteAddress?: string };
    markRelaySocket(socket, { clientIp: '198.51.100.7' });
    expect(socket.remoteAddress).toBeUndefined();
  });
});

describe('publicIngressOf', () => {
  it('classifies a tagged request as relay even with the Funnel header', () => {
    const request = relayRequest('POST', '/mcp', { 'tailscale-funnel-request': '?1' }, '198.51.100.7');
    expect(publicIngressOf(request)).toBe('relay');
  });

  it('classifies an untagged request with the Funnel header as funnel, else null', () => {
    expect(publicIngressOf(plainRequest('POST', '/mcp', { 'tailscale-funnel-request': '?1' }))).toBe('funnel');
    expect(publicIngressOf(plainRequest('POST', '/mcp', {}))).toBeNull();
  });

  it('applies the same rule to a raw Node request', () => {
    const socket = new PassThrough();
    markRelaySocket(socket, { clientIp: '198.51.100.7' });
    expect(publicIngressOfIncoming({ headers: {}, socket })).toBe('relay');
    expect(publicIngressOfIncoming({ headers: { 'tailscale-funnel-request': '?1' }, socket: new PassThrough() })).toBe('funnel');
    expect(publicIngressOfIncoming({ headers: {}, socket: new PassThrough() })).toBeNull();
  });

  it('hasFunnelHeader reads only the Funnel header', () => {
    expect(hasFunnelHeader({ 'tailscale-funnel-request': '?1' })).toBe(true);
    expect(hasFunnelHeader({ 'x-forwarded-for': '203.0.113.9' })).toBe(false);
  });
});

describe('publicClientIp', () => {
  it('uses the tag IP for a relay request, never x-forwarded-for', () => {
    const request = relayRequest('POST', '/mcp', { 'x-forwarded-for': '6.6.6.6', 'tailscale-funnel-request': '?1' }, '198.51.100.7');
    expect(publicClientIp(request)).toBe('198.51.100.7');
  });

  it('uses the first x-forwarded-for entry for a Funnel request', () => {
    const request = plainRequest('POST', '/mcp', { 'tailscale-funnel-request': '?1', 'x-forwarded-for': '203.0.113.9, 10.0.0.1' });
    expect(publicClientIp(request)).toBe('203.0.113.9');
  });

  it('is unknown for a Funnel request without x-forwarded-for and for a non-public request', () => {
    expect(publicClientIp(plainRequest('POST', '/mcp', { 'tailscale-funnel-request': '?1' }))).toBe('unknown');
    expect(publicClientIp(plainRequest('POST', '/mcp', { 'x-forwarded-for': '203.0.113.9' }))).toBe('unknown');
  });
});

describe('relay requests are never local (FR-4)', () => {
  it('isTrustedLocalCaller and isLoopbackPeer are false for a relay request from 127.0.0.1', () => {
    const request = relayRequest('GET', '/api/health', {}, '198.51.100.7');
    expect(isTrustedLocalCaller(request)).toBe(false);
    expect(isLoopbackPeer(request)).toBe(false);
  });

  it('the same request without the tag is local, so the tag is what refuses it', () => {
    const request = plainRequest('GET', '/api/health', {});
    expect(isTrustedLocalCaller(request)).toBe(true);
    expect(isLoopbackPeer(request)).toBe(true);
  });

  it('isTrustedLocalNodeRequest is false for a tagged socket that reports 127.0.0.1', () => {
    const socket = Object.assign(new PassThrough(), { remoteAddress: '127.0.0.1' });
    expect(isTrustedLocalNodeRequest({ headers: {}, socket })).toBe(true);
    markRelaySocket(socket, { clientIp: '198.51.100.7' });
    expect(isTrustedLocalNodeRequest({ headers: {}, socket })).toBe(false);
  });
});

describe('gateway ingress (PAN-6240)', () => {
  function gatewayRequest(method: string, rawUrl: string, headers: Record<string, string>) {
    const socket = new PassThrough();
    markRelaySocket(socket, { clientIp: '198.51.100.7', via: 'gateway' });
    const request = HttpServerRequest.fromWeb(new Request('http://dashboard.test/', { method, headers }));
    Object.defineProperty(request.source, 'socket', { value: socket });
    return request.modify({ url: rawUrl, remoteAddress: Option.some('127.0.0.1') });
  }

  it('classifies a gateway-tagged socket as gateway, Funnel header or not, and still as a relay socket', () => {
    const request = gatewayRequest('POST', '/mcp', { 'tailscale-funnel-request': '?1' });
    expect(publicIngressOf(request)).toBe('gateway');
    expect(publicClientIp(request)).toBe('198.51.100.7');
    const socket = new PassThrough();
    markRelaySocket(socket, { clientIp: '198.51.100.7', via: 'gateway' });
    expect(isRelaySocket(socket)).toBe(true);
    expect(relayTagOf(socket)).toEqual({ clientIp: '198.51.100.7', via: 'gateway' });
    expect(publicIngressOfIncoming({ headers: {}, socket })).toBe('gateway');
  });

  it('never treats a gateway request as a trusted local caller', () => {
    expect(isTrustedLocalCaller(gatewayRequest('GET', '/api/health', {}))).toBe(false);
  });
});
