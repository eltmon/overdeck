/**
 * PAN-7030: on a dashboard that runs in a container, signInOriginOf must not record a
 * container-network peer (Traefik, the stack's Vite frontend, or any other attached-network
 * peer) as "this machine" — such a peer may forward for a client on any machine, and a
 * containerized dashboard cannot check which one. Decision table: .pan/drafts/PAN-7030.md.
 */
import { Option } from 'effect';
import { HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  networkInterfaces: () => ({ eth0: [{ address: '172.18.0.7', netmask: '255.255.0.0', family: 'IPv4', mac: '02:42:ac:12:00:07', internal: false, cidr: '172.18.0.7/16' }] }),
}));

const { _setManagedTraefikIdentityForTests } = await import('../../managed-traefik-identity.js');
const { _setAgentIsolationEnabledForTests } = await import('../../../../lib/agent-isolation/config.js');
const { signInOriginOf } = await import('../mcp-oauth.js');

const req = (peer: string, headers: Record<string, string> = {}) =>
  HttpServerRequest.fromWeb(new Request('http://dashboard.test/oauth/mcp/authorize', { headers })).modify({ remoteAddress: Option.some(peer) });

describe('signInOriginOf: a dashboard in a container', () => {
  beforeEach(() => {
    _setManagedTraefikIdentityForTests(undefined, { inContainer: true });
  });

  afterEach(() => {
    _setManagedTraefikIdentityForTests(undefined);
  });

  it('row 1: container-network peer with a non-loopback X-Forwarded-For is another device, unknown address', () => {
    expect(signInOriginOf(req('172.18.0.2', { 'x-forwarded-for': '192.168.1.77' }))).toEqual({ ingress: null, clientIp: 'unknown', fromThisMachine: false });
  });

  it('row 2: container-network peer with no header is another device, unknown address', () => {
    expect(signInOriginOf(req('172.18.0.2'))).toEqual({ ingress: null, clientIp: 'unknown', fromThisMachine: false });
  });

  it('row 3: IPv4-mapped container-network peer forwarding a gateway address is another device, unknown address', () => {
    expect(signInOriginOf(req('::ffff:172.18.0.2', { 'x-forwarded-for': '172.18.0.1' }))).toEqual({ ingress: null, clientIp: 'unknown', fromThisMachine: false });
  });

  it('row 4: a peer outside the container\'s own subnets keeps its address, not this machine', () => {
    expect(signInOriginOf(req('192.168.1.50'))).toEqual({ ingress: null, clientIp: '192.168.1.50', fromThisMachine: false });
  });

  it('row 5: a literal loopback peer with no header is this machine', () => {
    expect(signInOriginOf(req('127.0.0.1'))).toEqual({ ingress: null, clientIp: 'unknown', fromThisMachine: true });
  });

  it('row 6: a literal loopback peer forwarding a non-loopback client is not this machine', () => {
    expect(signInOriginOf(req('127.0.0.1', { 'x-forwarded-for': '192.168.1.77' }))).toEqual({ ingress: null, clientIp: '192.168.1.77', fromThisMachine: false });
  });

  it('row 7: a forged Funnel header from a container-network peer is still another device, unknown address', () => {
    expect(signInOriginOf(req('172.18.0.2', { 'tailscale-funnel-request': '?1', 'x-forwarded-for': '203.0.113.9' }))).toEqual({ ingress: null, clientIp: 'unknown', fromThisMachine: false });
  });
});

describe('signInOriginOf: a dashboard on the host', () => {
  beforeEach(() => {
    _setManagedTraefikIdentityForTests({ addresses: new Set(['172.18.0.2']), gateways: new Set(['172.18.0.1']) });
    _setAgentIsolationEnabledForTests(false);
  });

  afterEach(() => {
    _setManagedTraefikIdentityForTests(undefined);
    _setAgentIsolationEnabledForTests(null);
  });

  it('the managed Traefik forwarding its own gateway address is this machine', () => {
    expect(signInOriginOf(req('172.18.0.2', { 'x-forwarded-for': '172.18.0.1' }))).toEqual({ ingress: null, clientIp: 'unknown', fromThisMachine: true });
  });

  it('the managed Traefik forwarding a LAN client is not this machine', () => {
    expect(signInOriginOf(req('172.18.0.2', { 'x-forwarded-for': '192.168.1.77' }))).toEqual({ ingress: null, clientIp: '192.168.1.77', fromThisMachine: false });
  });
});
