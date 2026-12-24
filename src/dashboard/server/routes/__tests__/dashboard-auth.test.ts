import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Option } from 'effect';

import { rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../../lib/access-tokens.js';
import { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } from '../../../../lib/internal-token.js';
import { getOverdeckHome } from '../../../../lib/paths.js';
import { markRelaySocket } from '../../public-ingress.js';
import type { ChannelMarker } from '../../channel-peer.js';
import { revocableCredentialId } from '../../device-connections.js';
import type { NetworkInterfaceInfo } from 'node:os';

import {
  DASHBOARD_SESSION_COOKIE,
  _resetDashboardSessionTokenForTests,
  credentialScopes,
  dashboardCsrfToken,
  dashboardSessionCookieHeader,
  hasDashboardAuthHeaders,
  isOwnMachineAddress,
  peerIsLocalContainerNetwork,
  peerIsManagedTraefikForLocalClient,
  rejectUnauthorizedDashboardRequest,
  rejectUnauthorizedDashboardSessionMintRequest,
  resolveDashboardCredential,
} from '../dashboard-auth.js';

/** Build a minimal IPv4 NetworkInterfaceInfo for an injected interface map. */
function ipv4(address: string, netmask: string): NetworkInterfaceInfo {
  return { address, netmask, family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: null };
}

/** Build a minimal IPv6 NetworkInterfaceInfo for an injected interface map. */
function ipv6(address: string, netmask: string, scopeid = 0): NetworkInterfaceInfo {
  return { address, netmask, family: 'IPv6', mac: '00:00:00:00:00:00', internal: false, cidr: null, scopeid };
}

/** Minimal HttpServerRequest stand-in for the mint auth gate (reads headers + remoteAddress). */
function fakeRequest(opts: { remoteAddress?: string; headers?: Record<string, string> }) {
  return {
    headers: opts.headers ?? {},
    remoteAddress: opts.remoteAddress ? Option.some(opts.remoteAddress) : Option.none(),
  } as unknown as Parameters<typeof rejectUnauthorizedDashboardSessionMintRequest>[0];
}

/** Extract the `name=value` pair from a Set-Cookie header for use as a request cookie. */
function requestCookie(setCookieHeader: string): string {
  return setCookieHeader.split(';')[0];
}

describe('dashboard session token persistence', () => {
  beforeEach(() => {
    delete process.env.OVERDECK_DASHBOARD_SESSION_TOKEN;
    process.env.OVERDECK_INTERNAL_TOKEN = 'stable-internal-token';
    rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
  });

  afterEach(() => {
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    delete process.env.OVERDECK_DASHBOARD_SESSION_TOKEN;
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
  });

  it('keeps a previously-minted session cookie valid across a restart (token regen)', () => {
    const cookie = requestCookie(dashboardSessionCookieHeader());
    expect(cookie.startsWith(`${DASHBOARD_SESSION_COOKIE}=`)).toBe(true);

    // Simulate a dashboard restart: the in-process session token is cleared and
    // re-derived. Because it is derived from the persisted internal token, the
    // cookie minted before the restart must still authenticate afterwards.
    _resetDashboardSessionTokenForTests();

    expect(hasDashboardAuthHeaders({ cookie })).toBe(true);
  });

  it('honors OVERDECK_DASHBOARD_SESSION_TOKEN override over internal-token derivation', () => {
    process.env.OVERDECK_DASHBOARD_SESSION_TOKEN = 'explicit-override-token';
    _resetDashboardSessionTokenForTests();

    const cookie = requestCookie(dashboardSessionCookieHeader());
    expect(cookie).toBe(`${DASHBOARD_SESSION_COOKIE}=explicit-override-token`);
    expect(hasDashboardAuthHeaders({ cookie })).toBe(true);
  });

  it('invalidates a session cookie when the internal token rotates', () => {
    const cookie = requestCookie(dashboardSessionCookieHeader());

    process.env.OVERDECK_INTERNAL_TOKEN = 'rotated-internal-token';
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();

    expect(hasDashboardAuthHeaders({ cookie })).toBe(false);
  });

  it('issues a durable (Max-Age) session cookie so it survives a browser close', () => {
    expect(dashboardSessionCookieHeader()).toMatch(/Max-Age=\d+/);
  });
});

describe('dashboard CSRF token persistence', () => {
  beforeEach(() => {
    delete process.env.OVERDECK_DASHBOARD_CSRF_TOKEN;
    process.env.OVERDECK_INTERNAL_TOKEN = 'stable-internal-token';
    rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
  });

  afterEach(() => {
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    delete process.env.OVERDECK_DASHBOARD_CSRF_TOKEN;
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
  });

  it('keeps the CSRF token stable across a restart (token regen)', () => {
    // The frontend caches the CSRF token once per page load; a random
    // per-process value 403'd every mutation from open tabs after each
    // dashboard restart (flywheel post-merge deploys restart the dashboard).
    const before = dashboardCsrfToken();
    _resetDashboardSessionTokenForTests();
    expect(dashboardCsrfToken()).toBe(before);
  });

  it('honors OVERDECK_DASHBOARD_CSRF_TOKEN override over internal-token derivation', () => {
    process.env.OVERDECK_DASHBOARD_CSRF_TOKEN = 'explicit-csrf-override';
    _resetDashboardSessionTokenForTests();
    expect(dashboardCsrfToken()).toBe('explicit-csrf-override');
  });

  it('rotates the CSRF token when the internal token rotates, independently of the session token', () => {
    const before = dashboardCsrfToken();
    expect(before).not.toBe(requestCookie(dashboardSessionCookieHeader()).split('=')[1]);

    process.env.OVERDECK_INTERNAL_TOKEN = 'rotated-internal-token';
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();

    expect(dashboardCsrfToken()).not.toBe(before);
  });
});

describe('dashboard session mint auth gate', () => {
  beforeEach(() => {
    process.env.OVERDECK_INTERNAL_TOKEN = 'stable-internal-token';
    rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
    _resetInternalTokenCacheForTests();
  });
  afterEach(() => {
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    _resetInternalTokenCacheForTests();
  });

  it('auto-mints for a loopback peer with no token or cookie (zero-step bootstrap)', () => {
    for (const addr of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      expect(rejectUnauthorizedDashboardSessionMintRequest(fakeRequest({ remoteAddress: addr }))).toBeNull();
    }
  });

  it('rejects a mint from a non-loopback peer without a token (LAN cannot bootstrap)', () => {
    expect(rejectUnauthorizedDashboardSessionMintRequest(fakeRequest({ remoteAddress: '192.168.1.50' }))).not.toBeNull();
  });

  it('mints for the internal token even from a non-loopback peer (CLI / cross-process)', () => {
    const req = fakeRequest({ remoteAddress: '192.168.1.50', headers: { [INTERNAL_TOKEN_HEADER]: 'stable-internal-token' } });
    expect(rejectUnauthorizedDashboardSessionMintRequest(req)).toBeNull();
  });

  it('refuses a loopback mint that Tailscale Funnel proxied from the internet (PAN-4648)', () => {
    const funneled = fakeRequest({ remoteAddress: '127.0.0.1', headers: { 'tailscale-funnel-request': '?1' } });
    expect(rejectUnauthorizedDashboardSessionMintRequest(funneled)?.status).toBe(401);
  });

  it('refuses a loopback mint that arrived through the overdeck.ai relay (PAN-5492)', () => {
    const socket = new PassThrough();
    markRelaySocket(socket, { clientIp: '198.51.100.7' });
    const relayed = fakeRequest({ remoteAddress: '127.0.0.1' }) as unknown as { source: unknown };
    relayed.source = { socket };
    expect(rejectUnauthorizedDashboardSessionMintRequest(relayed as unknown as Parameters<typeof rejectUnauthorizedDashboardSessionMintRequest>[0])?.status).toBe(401);
  });
});

describe('peerIsManagedTraefikForLocalClient — PAN-5697', () => {
  // Mirrors the real host: Traefik joins the overdeck network and a workspace
  // devnet; its default route is the devnet, so the dashboard sees 172.23.0.2.
  const identity = {
    addresses: new Set(['192.168.48.2', '172.23.0.2']),
    gateways: new Set(['192.168.48.1', '172.23.0.1']),
  };
  const xff = (value: string) => ({ 'x-forwarded-for': value });

  it('trusts Traefik forwarding a local browser (a gateway of its networks) or loopback', () => {
    expect(peerIsManagedTraefikForLocalClient('172.23.0.2', xff('172.23.0.1'), identity)).toBe(true);
    expect(peerIsManagedTraefikForLocalClient('::ffff:192.168.48.2', xff('192.168.48.1'), identity)).toBe(true);
    expect(peerIsManagedTraefikForLocalClient('172.23.0.2', xff('127.0.0.1'), identity)).toBe(true);
    expect(peerIsManagedTraefikForLocalClient('172.23.0.2', xff('::1'), identity)).toBe(true);
    expect(peerIsManagedTraefikForLocalClient('172.23.0.2', xff('::ffff:172.23.0.1'), identity)).toBe(true);
  });

  it('refuses any other container on the same bridge, whatever it forges', () => {
    expect(peerIsManagedTraefikForLocalClient('172.23.0.5', {}, identity)).toBe(false);
    expect(peerIsManagedTraefikForLocalClient('172.23.0.5', xff('172.23.0.1'), identity)).toBe(false);
    expect(peerIsManagedTraefikForLocalClient('172.23.0.5', xff('127.0.0.1'), identity)).toBe(false);
  });

  it('refuses Traefik with no X-Forwarded-For (Traefik always sets it)', () => {
    expect(peerIsManagedTraefikForLocalClient('172.23.0.2', {}, identity)).toBe(false);
  });

  it('refuses Traefik forwarding another container (inside a bridge subnet but no gateway)', () => {
    expect(peerIsManagedTraefikForLocalClient('172.23.0.2', xff('172.23.0.5'), identity)).toBe(false);
    expect(peerIsManagedTraefikForLocalClient('172.23.0.2', xff('192.168.48.9'), identity)).toBe(false);
  });

  it('refuses Traefik forwarding a LAN client, and reads only the rightmost entry', () => {
    expect(peerIsManagedTraefikForLocalClient('172.23.0.2', xff('192.168.1.50'), identity)).toBe(false);
    expect(peerIsManagedTraefikForLocalClient('172.23.0.2', xff('127.0.0.1, 192.168.1.50'), identity)).toBe(false);
    expect(peerIsManagedTraefikForLocalClient('172.23.0.2', xff('192.168.1.50, 172.23.0.1'), identity)).toBe(true);
    expect(peerIsManagedTraefikForLocalClient('172.23.0.2', xff('garbage'), identity)).toBe(false);
  });

  it('trusts nobody when the Traefik identity is unavailable', () => {
    expect(peerIsManagedTraefikForLocalClient('172.23.0.2', xff('172.23.0.1'), null)).toBe(false);
  });
});

describe('peerIsLocalContainerNetwork — in-container Traefik trust', () => {
  // Mirrors a workspace/UAT stack server container: veth endpoints on the
  // project-private devnet and the shared overdeck network. No docker0/br-*
  // names exist inside a container — that's exactly why the host check missed.
  const interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {
    lo: [{ ...ipv4('127.0.0.1', '255.0.0.0'), internal: true }],
    eth0: [ipv4('172.21.0.3', '255.255.0.0')],
    eth1: [ipv4('172.18.0.7', '255.255.0.0')],
  };

  it('trusts a peer on one of the container\'s own Docker network subnets (the Traefik case)', () => {
    expect(peerIsLocalContainerNetwork('172.18.0.2', interfaces)).toBe(true);
    expect(peerIsLocalContainerNetwork('172.21.0.9', interfaces)).toBe(true);
  });

  it('rejects peers outside every attached subnet', () => {
    expect(peerIsLocalContainerNetwork('172.30.0.5', interfaces)).toBe(false);
    expect(peerIsLocalContainerNetwork('10.1.2.3', interfaces)).toBe(false);
  });

  it('rejects public IPs, malformed input, and internal interfaces', () => {
    expect(peerIsLocalContainerNetwork('8.8.8.8', interfaces)).toBe(false);
    expect(peerIsLocalContainerNetwork('not-an-ip', interfaces)).toBe(false);
    // lo is internal:true — a 127.x peer must not be trusted via the subnet path.
    expect(peerIsLocalContainerNetwork('127.0.0.2', interfaces)).toBe(false);
  });

  it('refuses to trust a non-RFC1918 interface subnet (misconfig guard)', () => {
    const publicIface: NodeJS.Dict<NetworkInterfaceInfo[]> = {
      eth0: [ipv4('8.8.0.1', '255.255.0.0')],
    };
    expect(peerIsLocalContainerNetwork('8.8.0.2', publicIface)).toBe(false);
  });
});

describe('isOwnMachineAddress — PAN-7048', () => {
  const interfaces = (): NodeJS.Dict<NetworkInterfaceInfo[]> => ({
    lo: [{ ...ipv4('127.0.0.1', '255.0.0.0'), internal: true }],
    eth0: [ipv4('192.168.1.64', '255.255.255.0'), ipv6('fd00::1', 'ffff:ffff:ffff:ffff::'), ipv6('fe80::1', 'ffff:ffff:ffff:ffff::', 2)],
  });

  it('accepts loopback and every interface address, under any spelling', () => {
    for (const address of ['127.0.0.1', '127.0.0.2', '::1', '::ffff:127.0.0.1', '192.168.1.64', '::ffff:192.168.1.64', 'fd00::1', 'fe80::1%eth0']) {
      expect(isOwnMachineAddress(address, interfaces), address).toBe(true);
    }
  });

  it('rejects addresses this machine does not hold', () => {
    for (const address of ['192.168.1.65', 'fd00::2', 'fe80::2%eth0', '', 'not-an-ip']) {
      expect(isOwnMachineAddress(address, interfaces), address).toBe(false);
    }
  });

  it('never lists the interfaces for a loopback peer (NFR-2)', () => {
    const spy = vi.fn(interfaces);
    expect(isOwnMachineAddress('127.0.0.1', spy)).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('per-route scope check (PAN-2351)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'pan-2351-route-scope-'));
    process.env.OVERDECK_HOME = home;
    process.env.OVERDECK_INTERNAL_TOKEN = 'route-scope-internal-token';
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetAccessTokensForTests();
  });

  afterEach(async () => {
    await _settleAccessTokenWritesForTests();
    _resetAccessTokensForTests();
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    await rm(home, { recursive: true, force: true });
  });

  function routeRequest(method: string, url: string, headers: Record<string, string>) {
    return { method, url, headers, remoteAddress: Option.none() } as unknown as Parameters<typeof rejectUnauthorizedDashboardRequest>[0];
  }

  async function bodyOf(response: ReturnType<typeof rejectUnauthorizedDashboardRequest>) {
    const raw = response as unknown as { body: { body?: Uint8Array } };
    return JSON.parse(new TextDecoder().decode(raw.body.body));
  }

  it('403s a read:events token on admin routes and passes it on /events/stream', async () => {
    const { token } = await createAccessToken({ name: 'sidecar', scopes: ['read:events'], kind: 'token' });
    const headers = { authorization: `Bearer ${token}` };

    for (const url of ['/knowledge-viewer/x', '/api/settings']) {
      const response = rejectUnauthorizedDashboardRequest(routeRequest('GET', url, headers));
      expect(response?.status, url).toBe(403);
      expect(await bodyOf(response)).toEqual({ error: 'insufficient_scope', missingScope: 'admin' });
    }
    expect(rejectUnauthorizedDashboardRequest(routeRequest('GET', '/events/stream', headers))).toBeNull();
  });

  it('resolves a Bearer agent token to a credential naming its agent (PAN-4930)', async () => {
    const agent = await createAccessToken({ name: 'agent:work:agent-pan-4930', scopes: ['tell'], kind: 'token', agentId: 'agent-pan-4930', agentKind: 'agent', role: 'work' });
    const plain = await createAccessToken({ name: 'plain', scopes: ['tell'], kind: 'token' });

    expect(resolveDashboardCredential({ authorization: `Bearer ${agent.token}` })).toEqual({
      kind: 'token', tokenId: agent.record.id, scopes: ['tell'], agentId: 'agent-pan-4930', agentKind: 'agent', role: 'work',
    });
    const plainCredential = resolveDashboardCredential({ authorization: `Bearer ${plain.token}` });
    expect(plainCredential).toEqual({ kind: 'token', tokenId: plain.record.id, scopes: ['tell'] });
    expect(plainCredential).not.toHaveProperty('agentId');
  });

  it('passes root credentials on every route', () => {
    const headers = { [INTERNAL_TOKEN_HEADER]: 'route-scope-internal-token' };
    expect(rejectUnauthorizedDashboardRequest(routeRequest('GET', '/api/settings', headers))).toBeNull();
  });
});

describe('member credentials (PAN-630)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  const USER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const ORG_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
  const LINK: ChannelMarker = { mode: 'link', remoteKeyHex: 'c1'.repeat(32), pairingId: null };
  let home: string;
  let memberToken: string;
  let memberId: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'pan-630-member-cred-'));
    process.env.OVERDECK_HOME = home;
    process.env.OVERDECK_INTERNAL_TOKEN = 'member-cred-internal-token';
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetAccessTokensForTests();
    const created = await createAccessToken({ name: 'teammate:octo', kind: 'member', scopes: [], memberUserId: USER_ID, memberLogin: 'octo', orgId: ORG_ID });
    memberToken = created.token;
    memberId = created.record.id;
  });

  afterEach(async () => {
    await _settleAccessTokenWritesForTests();
    _resetAccessTokensForTests();
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    await rm(home, { recursive: true, force: true });
  });

  // AC member-record.ac2
  it('resolves a member token from Authorization: Bearer and from the overdeck_device cookie on a plain socket', () => {
    const expected = { kind: 'member', tokenId: memberId, userId: USER_ID, orgId: ORG_ID, login: 'octo', scopes: [] };
    expect(resolveDashboardCredential({ authorization: `Bearer ${memberToken}` })).toEqual(expected);
    expect(resolveDashboardCredential({ cookie: `overdeck_device=${memberToken}` })).toEqual(expected);
  });

  // AC member-record.ac3
  it('resolves the same member token inside a link-mode channel to null', () => {
    expect(resolveDashboardCredential({ authorization: `Bearer ${memberToken}` }, LINK)).toBeNull();
  });

  // AC member-record.ac4
  it('gives a member credential no scopes and its record id as the revocable id', () => {
    const credential = resolveDashboardCredential({ authorization: `Bearer ${memberToken}` });
    expect(credential).not.toBeNull();
    expect(credentialScopes(credential!)).toEqual([]);
    expect(revocableCredentialId(credential)).toBe(memberId);
  });
});
