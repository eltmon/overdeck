/**
 * PAN-4645 WI-15: with a machine link and the YAML key unset, a forwarded
 * loopback session mint is refused; with nothing remote it passes. PAN-5344:
 * a local caller (no forwarding header) mints and reads either way.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Option } from 'effect';
import { HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests } from '../../../lib/access-tokens.js';
import { _resetLinkStoreForTests, _settleLinkStoreWritesForTests, upsertLink } from '../../../lib/anywhere/link-store.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { invalidateRemoteAccessConfig, readRemoteAccessConfig } from '../../../lib/remote-access/config.js';
import { remoteGateRejection } from '../remote-request-gate.js';
import { _resetDashboardSessionTokenForTests, rejectUnauthorizedDashboardSessionMintRequest } from '../routes/dashboard-auth.js';

const originalHome = process.env.OVERDECK_HOME;
let home: string;

// A loopback client behind a local proxy: the shape the toggle decides. A forwarded client
// off this machine is refused whatever the toggle says (PAN-6231).
function forwardedMint(client = '127.0.0.1') {
  return HttpServerRequest.fromWeb(new Request('http://dashboard.test/api/dashboard/session', {
    method: 'POST', headers: { 'x-forwarded-for': client, 'content-type': 'application/json' },
  })).modify({ remoteAddress: Option.some('127.0.0.1') });
}

function forwardedLocalRead(client = '127.0.0.1') {
  return HttpServerRequest.fromWeb(new Request('http://dashboard.test/api/issues', { headers: { 'x-forwarded-for': client } }))
    .modify({ remoteAddress: Option.some('127.0.0.1') });
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-4645-gate-auto-mint-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'gate-auto-mint-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
  _resetLinkStoreForTests();
  invalidateRemoteAccessConfig();
});

afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  await _settleLinkStoreWritesForTests();
  _resetAccessTokensForTests();
  _resetLinkStoreForTests();
  invalidateRemoteAccessConfig();
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('forwarded loopback mint with automatic require_token_mint (PAN-4645 WI-15)', () => {
  it('ac2: with nothing remote the forwarded loopback mint and read pass', () => {
    expect(readRemoteAccessConfig().requireTokenMint).toBe(false);
    expect(rejectUnauthorizedDashboardSessionMintRequest(forwardedMint())).toBeNull();
    expect(remoteGateRejection(forwardedLocalRead())).toBeNull();
  });

  it('PAN-6231: with nothing remote, a loopback mint and read forwarded for another machine are still refused', () => {
    expect(readRemoteAccessConfig().requireTokenMint).toBe(false);
    expect(rejectUnauthorizedDashboardSessionMintRequest(forwardedMint('203.0.113.9'))?.status).toBe(401);
    expect(remoteGateRejection(forwardedLocalRead('203.0.113.9'))).toEqual({ status: 401 });
  });

  it('ac1: one active machine link and the YAML key unset => the forwarded loopback mint returns 401 and the gate treats the peer as remote', async () => {
    await upsertLink({
      environmentId: 'env-peer', label: 'peer', machineKey: 'a1'.repeat(32), token: `odk_${'9'.repeat(64)}`, access: 'operator', routes: [],
    });
    expect(readRemoteAccessConfig()).toMatchObject({ requireTokenMint: true, configured: false, autoReasons: ['machine-link'] });
    expect(rejectUnauthorizedDashboardSessionMintRequest(forwardedMint())?.status).toBe(401);
    expect(remoteGateRejection(forwardedLocalRead())).toEqual({ status: 401 });
    // PAN-5344: a plain loopback peer (no forwarding header) still mints and reads: the local browser keeps working.
    const local = HttpServerRequest.fromWeb(new Request('http://dashboard.test/api/dashboard/session', { method: 'POST' }))
      .modify({ remoteAddress: Option.some('127.0.0.1') });
    expect(rejectUnauthorizedDashboardSessionMintRequest(local)).toBeNull();
    const localRead = HttpServerRequest.fromWeb(new Request('http://dashboard.test/api/issues'))
      .modify({ remoteAddress: Option.some('127.0.0.1') });
    expect(remoteGateRejection(localRead)).toBeNull();
  });

  it('PAN-5344: a Funnel request from a loopback peer never mints, even with nothing remote', () => {
    const funnel = HttpServerRequest.fromWeb(new Request('http://dashboard.test/api/dashboard/session', {
      method: 'POST', headers: { 'tailscale-funnel-request': '?1' },
    })).modify({ remoteAddress: Option.some('127.0.0.1') });
    expect(rejectUnauthorizedDashboardSessionMintRequest(funnel)?.status).toBe(401);
  });

  it('PAN-5344: a request on a secure channel never mints from peer trust', async () => {
    await upsertLink({
      environmentId: 'env-peer', label: 'peer', machineKey: 'a1'.repeat(32), token: `odk_${'9'.repeat(64)}`, access: 'operator', routes: [],
    });
    const request = HttpServerRequest.fromWeb(new Request('http://dashboard.test/api/dashboard/session', { method: 'POST' }))
      .modify({ remoteAddress: Option.some('127.0.0.1') });
    expect(rejectUnauthorizedDashboardSessionMintRequest(request, { mode: 'link', remoteKeyHex: 'a1'.repeat(32) } as never)?.status).toBe(401);
  });
});
