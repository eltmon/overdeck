/**
 * PAN-6283: directCallerIp (the address shown for a direct caller not proven
 * local) and peerIsLoopback (whether a genuine Tailscale Funnel request could
 * have produced this peer). Decision table: .pan/drafts/PAN-6283.md D-6.
 */
import { Option } from 'effect';
import { HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _setManagedTraefikIdentityForTests } from '../../managed-traefik-identity.js';
import { directCallerIp, peerIsLoopback } from '../dashboard-auth.js';

/** The managed Traefik's own bridge address, pinned for these tests. */
const TRAEFIK_PEER = '172.18.0.2';
/** A different container on the same bridge — not Traefik. */
const OTHER_CONTAINER = '172.18.0.9';

function makeRequest(opts: { peer?: string; headers?: Record<string, string> } = {}) {
  return HttpServerRequest.fromWeb(new Request('http://dashboard.test/oauth/mcp/authorize', { headers: opts.headers }))
    .modify({ remoteAddress: opts.peer ? Option.some(opts.peer) : Option.none() });
}

beforeEach(() => {
  _setManagedTraefikIdentityForTests({ addresses: new Set([TRAEFIK_PEER]), gateways: new Set(['172.18.0.1']) });
});

afterEach(() => {
  _setManagedTraefikIdentityForTests(undefined);
});

describe('directCallerIp', () => {
  it('returns the peer for a direct LAN host with no forwarding header', () => {
    expect(directCallerIp(makeRequest({ peer: '192.168.1.50' }))).toBe('192.168.1.50');
  });

  it('strips the IPv4-mapped prefix from the peer', () => {
    expect(directCallerIp(makeRequest({ peer: '::ffff:192.168.1.50' }))).toBe('192.168.1.50');
  });

  it('ignores a forwarded-for header from a peer that is not loopback or managed Traefik', () => {
    expect(directCallerIp(makeRequest({ peer: '192.168.1.50', headers: { 'x-forwarded-for': '127.0.0.1' } }))).toBe('192.168.1.50');
  });

  it('reads the last forwarded-for entry for a loopback proxy', () => {
    expect(directCallerIp(makeRequest({ peer: '127.0.0.1', headers: { 'x-forwarded-for': '10.0.0.9, 100.64.0.5' } }))).toBe('100.64.0.5');
  });

  it('answers unknown when the loopback proxy\'s last forwarded-for entry is not an IP', () => {
    expect(directCallerIp(makeRequest({ peer: '127.0.0.1', headers: { 'x-forwarded-for': 'evil' } }))).toBe('unknown');
  });

  it('answers unknown when the request has no peer address', () => {
    expect(directCallerIp(makeRequest())).toBe('unknown');
  });

  it('reads the last forwarded-for entry for the pinned managed Traefik peer', () => {
    expect(directCallerIp(makeRequest({ peer: TRAEFIK_PEER, headers: { 'x-forwarded-for': '192.168.1.77' } }))).toBe('192.168.1.77');
  });

  it('ignores the forwarded-for header from an unrelated container peer', () => {
    expect(directCallerIp(makeRequest({ peer: OTHER_CONTAINER, headers: { 'x-forwarded-for': '192.168.1.77' } }))).toBe(OTHER_CONTAINER);
  });
});

describe('peerIsLoopback', () => {
  it.each(['127.0.0.1', '127.0.0.5', '::1', '::ffff:127.0.0.1'])('is true for loopback peer %s', (peer) => {
    expect(peerIsLoopback(makeRequest({ peer }))).toBe(true);
  });

  it('is false for a non-loopback peer', () => {
    expect(peerIsLoopback(makeRequest({ peer: '192.168.1.50' }))).toBe(false);
  });

  it('is false for a request with no peer address', () => {
    expect(peerIsLoopback(makeRequest())).toBe(false);
  });
});
