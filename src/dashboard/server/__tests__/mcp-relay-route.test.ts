/**
 * PAN-5494 WI-2: `GET`/`PUT /api/mcp/relay` behind the unchanged remote request gate.
 * Only the internal token or the root session may use them. The account, the hostname
 * claim, the config save, the relay service and the primary check are all injected.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { McpHostnameResult } from '../../../lib/account/client.js';
import type { AccountRecord } from '../../../lib/account/store.js';
import type { RelayCertificateStatus } from '../../../lib/mcp/relay/cert-manager.js';
import type { McpRelayTunnelStatus } from '../services/mcp-relay-service.js';

const LAN_PEER = '192.0.2.44';
const INTERNAL_TOKEN = 'mcp-relay-internal-token-0123456789';
const HOST = 'abcdefghijk2.mcp.overdeck.ai';
const originalHome = process.env.OVERDECK_HOME;
const home = mkdtempSync(join(tmpdir(), 'pan-5494-mcp-relay-'));
process.env.OVERDECK_HOME = home;

const { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } = await import('../../../lib/access-tokens.js');
const { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } = await import('../../../lib/internal-token.js');
const { _resetDashboardSessionTokenForTests } = await import('../routes/dashboard-auth.js');
const { remoteRequestGateLayer } = await import('../remote-request-gate.js');
const relayRoute = await import('../routes/mcp-relay.js');
const { makeMcpRelayRouteLayer } = relayRoute;

const ACCESS_TOKEN = `odd_${'s'.repeat(64)}`;
const ACCOUNT: AccountRecord = {
  v: 1, baseUrl: 'https://account.test', accessToken: ACCESS_TOKEN, deviceId: 'device-1',
  label: 'desk', githubLogin: null, githubId: null, signedInAt: '2026-12-03T00:00:00Z',
};
const NO_CERT: RelayCertificateStatus = { state: 'none', expiresAt: null, nextAttemptAt: null, error: null };

let enabled = false;
let hostname: string | null = null;
let primary = true;
let shared = false;
let sharedAutoApprove: 'read' | 'message' | 'operate' | null = null;
let tunnel: McpRelayTunnelStatus = { state: 'off', error: null, hostname: null, hasCertificate: false, gatewayAvailable: false };
let cert: RelayCertificateStatus = NO_CERT;
const readAccount = vi.fn(async (): Promise<AccountRecord | null> => ACCOUNT);
const claim = vi.fn(async (_baseUrl: string, _token: string): Promise<McpHostnameResult> => ({ ok: true, hostname: HOST }));
type SavePatch = { enabled?: boolean; hostname?: string; shared?: boolean };
function applyPatch(patch: SavePatch): void {
  if (patch.enabled !== undefined) enabled = patch.enabled;
  if (patch.hostname !== undefined) hostname = patch.hostname;
  if (patch.shared !== undefined) shared = patch.shared;
}
const save = vi.fn(async (patch: SavePatch) => applyPatch(patch));
const apply = vi.fn(async () => true);
const ctAlert = vi.fn(async (_hostname: string): Promise<boolean | null> => null);

const app = Layer.mergeAll(
  remoteRequestGateLayer,
  makeMcpRelayRouteLayer({
    readAccount: () => readAccount(),
    claim: (baseUrl, token) => claim(baseUrl, token),
    save: (patch) => save(patch),
    apply: () => apply(),
    hostsRelay: () => primary,
    isEnabled: () => enabled,
    hostname: () => hostname,
    shared: () => shared,
    sharedAutoApprove: () => sharedAutoApprove,
    tunnel: () => tunnel,
    certificate: () => cert,
    ctAlert: (host) => ctAlert(host),
  }),
);

async function send(method: string, headers: Record<string, string>, body?: string) {
  const request = HttpServerRequest.fromWeb(new Request('http://dashboard.test/api/mcp/relay', {
    method,
    headers: method === 'GET' ? headers : { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body }),
  })).modify({ remoteAddress: Option.some(LAN_PEER) });
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(app),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  )));
  const raw = response as unknown as { status: number; headers: Record<string, string>; body: { body?: Uint8Array } };
  const text = raw.body.body ? new TextDecoder().decode(raw.body.body) : '';
  expect(text).not.toContain(ACCESS_TOKEN);
  return { status: raw.status, headers: raw.headers, json: text ? JSON.parse(text) : null };
}

const asInternal = { [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN };
const put = (value: unknown) => send('PUT', asInternal, JSON.stringify({ enabled: value }));

afterAll(() => {
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  enabled = false;
  hostname = null;
  primary = true;
  shared = false;
  sharedAutoApprove = null;
  tunnel = { state: 'off', error: null, hostname: null, hasCertificate: false, gatewayAvailable: false };
  cert = NO_CERT;
  for (const fn of [readAccount, claim, save, apply, ctAlert]) fn.mockClear();
  ctAlert.mockImplementation(async () => null);
  readAccount.mockImplementation(async () => ACCOUNT);
  claim.mockImplementation(async () => ({ ok: true, hostname: HOST }));
  save.mockImplementation(async (patch) => applyPatch(patch));
  apply.mockImplementation(async () => true);
  process.env.OVERDECK_INTERNAL_TOKEN = INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
});

afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  rmSync(join(home, 'access-tokens.json'), { force: true });
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
});

describe('/api/mcp/relay (PAN-5494)', () => {
  it('refuses a plain token on both methods', async () => {
    const { token } = await createAccessToken({ name: 'cli', scopes: ['read:state'], kind: 'token' });
    const auth = { authorization: `Bearer ${token}` };
    expect((await send('GET', auth)).status).toBe(403);
    expect((await send('PUT', auth, JSON.stringify({ enabled: true }))).status).toBe(403);
    expect(save).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

  it('refuses an admin device token (root credentials only)', async () => {
    const { token } = await createAccessToken({ name: 'phone', scopes: ['admin'], kind: 'device' });
    const auth = { authorization: `Bearer ${token}` };
    const got = await send('GET', auth);
    expect(got.status).toBe(403);
    expect(got.json).toEqual({ error: relayRoute.ROOT_ONLY });
    expect((await send('PUT', auth, JSON.stringify({ enabled: true }))).status).toBe(403);
    expect(save).not.toHaveBeenCalled();
  });

  describe('GET follows the D-4 rows', () => {
    const online = (hasCertificate: boolean): McpRelayTunnelStatus => ({ state: 'online', error: null, hostname: HOST, hasCertificate, gatewayAvailable: false });
    const CERT_WAIT: RelayCertificateStatus = {
      state: 'waiting', expiresAt: null, nextAttemptAt: '2026-12-03T14:00:00.000Z', error: { code: 'order_failed', message: 'The order failed.' },
    };
    const cases: Array<[string, () => void, { state: string; error: string | null }]> = [
      ['1 off', () => { enabled = false; hostname = HOST; }, { state: 'off', error: null }],
      ['2 not primary', () => { enabled = true; hostname = HOST; primary = false; }, { state: 'error', error: relayRoute.NOT_PRIMARY_MESSAGE }],
      ['3 no hostname', () => { enabled = true; }, { state: 'error', error: relayRoute.NO_HOSTNAME_MESSAGE }],
      ['4 tunnel error', () => {
        enabled = true; hostname = HOST;
        tunnel = { state: 'error', error: { code: 'signed_out', message: 'Sign in.' }, hostname: HOST, hasCertificate: false, gatewayAvailable: false };
      }, { state: 'error', error: 'Sign in.' }],
      ['5 online with a certificate', () => { enabled = true; hostname = HOST; tunnel = online(true); }, { state: 'online', error: null }],
      ['6 online without a certificate', () => { enabled = true; hostname = HOST; tunnel = online(false); cert = CERT_WAIT; }, { state: 'certificate', error: 'The order failed.' }],
      ['7 connecting', () => { enabled = true; hostname = HOST; tunnel = { state: 'connecting', error: null, hostname: HOST, hasCertificate: false, gatewayAvailable: false }; }, { state: 'connecting', error: null }],
    ];

    it.each(cases)('row %s', async (_name, arrange, expected) => {
      arrange();
      const got = await send('GET', asInternal);
      expect(got.status).toBe(200);
      expect(got.headers['cache-control']).toBe('no-store');
      expect(got.json).toMatchObject({ ...expected, enabled, hostname, ctAlert: null });
      expect(got.json.url).toBe(hostname ? `https://${hostname}/mcp` : null);
    });

    it('reports the certificate expiry and retry time', async () => {
      enabled = true;
      hostname = HOST;
      cert = { state: 'valid', expiresAt: '2027-03-01T00:00:00.000Z', nextAttemptAt: '2027-02-01T00:00:00.000Z', error: null };
      expect((await send('GET', asInternal)).json).toMatchObject({
        certificateExpiresAt: '2027-03-01T00:00:00.000Z', certificateRetryAt: '2027-02-01T00:00:00.000Z',
      });
    });
  });

  describe('ctAlert from the Certificate Transparency watch (PAN-5496)', () => {
    it('reports true with the relay online and with the relay off', async () => {
      ctAlert.mockImplementation(async () => true);
      enabled = true;
      hostname = HOST;
      tunnel = { state: 'online', error: null, hostname: HOST, hasCertificate: true, gatewayAvailable: false };
      expect((await send('GET', asInternal)).json).toMatchObject({ state: 'online', ctAlert: true });
      expect(ctAlert).toHaveBeenLastCalledWith(HOST);

      enabled = false;
      expect((await send('GET', asInternal)).json).toMatchObject({ state: 'off', ctAlert: true });
    });

    it('reports false from the dep', async () => {
      ctAlert.mockImplementation(async () => false);
      hostname = HOST;
      expect((await send('GET', asInternal)).json).toMatchObject({ ctAlert: false });
    });

    it('reports null without a hostname and never asks the dep', async () => {
      ctAlert.mockImplementation(async () => true);
      enabled = true;
      const got = await send('GET', asInternal);
      expect(got.json).toMatchObject({ hostname: null, ctAlert: null });
      expect(ctAlert).not.toHaveBeenCalled();
    });

    it('reports null with status 200 when the dep rejects', async () => {
      ctAlert.mockImplementation(async () => {
        throw new Error('disk');
      });
      hostname = HOST;
      const got = await send('GET', asInternal);
      expect(got.status).toBe(200);
      expect(got.json).toMatchObject({ ctAlert: null });
    });

    it('carries the dep value in a successful PUT answer', async () => {
      ctAlert.mockImplementation(async () => false);
      enabled = true;
      hostname = HOST;
      const got = await put(false);
      expect(got.status).toBe(200);
      expect(got.json).toMatchObject({ state: 'off', ctAlert: false });
    });
  });

  it('enables: claims with the account, saves the claimed hostname, then applies', async () => {
    hostname = 'stale0000000.mcp.overdeck.ai';
    const order: string[] = [];
    save.mockImplementationOnce(async (patch) => {
      order.push('save');
      applyPatch(patch);
    });
    apply.mockImplementationOnce(async () => { order.push('apply'); return true; });

    const got = await put(true);

    expect(got.status).toBe(200);
    expect(claim).toHaveBeenCalledExactlyOnceWith(ACCOUNT.baseUrl, ACCESS_TOKEN);
    expect(save).toHaveBeenCalledExactlyOnceWith({ enabled: true, hostname: HOST });
    expect(order).toEqual(['save', 'apply']);
    expect(got.json).toMatchObject({ enabled: true, hostname: HOST, url: `https://${HOST}/mcp`, state: 'connecting' });
  });

  it('disables without reading the account or claiming', async () => {
    enabled = true;
    hostname = HOST;
    const got = await put(false);
    expect(got.status).toBe(200);
    expect(save).toHaveBeenCalledExactlyOnceWith({ enabled: false });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(readAccount).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(got.json).toMatchObject({ enabled: false, hostname: HOST, state: 'off' });
  });

  it.each(['{"enabled":"yes"}', '{}', 'not json', '[true]'])('refuses the body %s with 400', async (body) => {
    const got = await send('PUT', asInternal, body);
    expect(got.status).toBe(400);
    expect(got.json).toEqual({ error: relayRoute.BAD_BODY });
    expect(save).not.toHaveBeenCalled();
  });

  describe('D-6 refusals change nothing', () => {
    const cases: Array<[string, boolean, () => void, number, unknown]> = [
      ['not primary (enable)', true, () => { primary = false; }, 409, { error: 'not_primary', message: relayRoute.NOT_PRIMARY_MESSAGE }],
      ['not primary (disable)', false, () => { primary = false; }, 409, { error: 'not_primary', message: relayRoute.NOT_PRIMARY_MESSAGE }],
      ['account unreadable', true, () => { readAccount.mockRejectedValueOnce(new Error('EACCES')); }, 500,
        { error: 'account_unreadable', message: relayRoute.ACCOUNT_UNREADABLE_MESSAGE }],
      ['signed out', true, () => { readAccount.mockResolvedValueOnce(null); }, 409, { error: 'signed_out', message: relayRoute.SIGNED_OUT_MESSAGE }],
      ['relay add-on required', true, () => { claim.mockResolvedValueOnce({ ok: false, kind: 'relay_addon_required', message: 'Needs the relay add-on.' }); }, 403,
        { error: 'relay_addon_required', message: 'Needs the relay add-on.' }],
      ['unauthorized', true, () => { claim.mockResolvedValueOnce({ ok: false, kind: 'unauthorized', error: 'invalid_token' }); }, 409,
        { error: 'unauthorized', message: relayRoute.UNAUTHORIZED_MESSAGE }],
      ['refused 5xx', true, () => { claim.mockResolvedValueOnce({ ok: false, kind: 'refused', status: 503, error: 'unavailable', message: null }); }, 502,
        { error: 'unavailable', message: 'The account service refused the relay hostname (HTTP 503, unavailable).' }],
      ['refused 4xx (hostname_limit)', true, () => {
        claim.mockResolvedValueOnce({ ok: false, kind: 'refused', status: 409, error: 'hostname_limit', message: 'Five hostnames at most.' });
      }, 409, { error: 'hostname_limit', message: 'Five hostnames at most.' }],
      ['unreachable', true, () => { claim.mockResolvedValueOnce({ ok: false, kind: 'unreachable', detail: 'ECONNREFUSED' }); }, 502,
        { error: 'account_unreachable', message: relayRoute.UNREACHABLE_MESSAGE }],
    ];

    it.each(cases)('%s', async (_name, value, arrange, status, body) => {
      arrange();
      const got = await put(value);
      expect(got.status).toBe(status);
      expect(got.json).toEqual(body);
      expect(save).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
    });

    it('a failed save answers 500 and applies nothing', async () => {
      save.mockRejectedValueOnce(new Error('EROFS'));
      const got = await put(true);
      expect(got.status).toBe(500);
      expect(got.json).toEqual({ error: 'config_write_failed', message: relayRoute.CONFIG_WRITE_MESSAGE });
      expect(apply).not.toHaveBeenCalled();
    });
  });

  it('runs two concurrent PUTs one after the other', async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    save.mockImplementationOnce(async (patch) => {
      events.push(`save-start:${patch.enabled}`);
      await new Promise<void>((resolve) => { releaseFirst = resolve; });
      events.push(`save-end:${patch.enabled}`);
    });
    save.mockImplementationOnce(async (patch) => {
      events.push(`save-start:${patch.enabled}`);
      events.push(`save-end:${patch.enabled}`);
    });

    const first = put(true);
    await vi.waitFor(() => expect(events).toEqual(['save-start:true']));
    const second = put(false);
    // The second PUT is in flight; its save must wait for the first one.
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual(['save-start:true']);
    releaseFirst();

    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(events).toEqual(['save-start:true', 'save-end:true', 'save-start:false', 'save-end:false']);
  });
});

describe('/api/mcp/relay shared address (PAN-6240)', () => {
  const putBody = (body: unknown) => send('PUT', asInternal, JSON.stringify(body));

  it('GET reports shared, sharedAvailable, sharedUrl and sharedAutoApprove, also while the relay is off', async () => {
    shared = true;
    sharedAutoApprove = 'read';
    expect((await send('GET', asInternal)).json).toMatchObject({
      state: 'off', shared: true, sharedAvailable: false, sharedUrl: 'https://mcp.overdeck.ai/mcp', sharedAutoApprove: 'read',
    });
    enabled = true;
    hostname = HOST;
    tunnel = { state: 'online', error: null, hostname: HOST, hasCertificate: true, gatewayAvailable: true };
    expect((await send('GET', asInternal)).json).toMatchObject({ state: 'online', sharedAvailable: true, sharedUrl: 'https://mcp.overdeck.ai/mcp' });
  });

  it('refuses shared true while the relay is off with 409 relay_off and saves nothing', async () => {
    const got = await putBody({ shared: true });
    expect(got.status).toBe(409);
    expect(got.json).toEqual({ error: 'relay_off', message: relayRoute.RELAY_OFF_MESSAGE });
    expect(save).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('refuses shared true in a body that turns the relay off', async () => {
    enabled = true;
    hostname = HOST;
    const got = await putBody({ enabled: false, shared: true });
    expect(got.status).toBe(409);
    expect(got.json).toMatchObject({ error: 'relay_off' });
    expect(save).not.toHaveBeenCalled();
  });

  it('saves shared alone with the relay on and applies once, never claiming', async () => {
    enabled = true;
    hostname = HOST;
    const got = await putBody({ shared: true });
    expect(got.status).toBe(200);
    expect(save).toHaveBeenCalledExactlyOnceWith({ shared: true });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(claim).not.toHaveBeenCalled();
    expect(got.json).toMatchObject({ enabled: true, shared: true });
  });

  it('turns shared off while the relay is off', async () => {
    shared = true;
    const got = await putBody({ shared: false });
    expect(got.status).toBe(200);
    expect(save).toHaveBeenCalledExactlyOnceWith({ shared: false });
    expect(got.json).toMatchObject({ shared: false });
  });

  it('claims and saves enabled and shared in one save', async () => {
    const got = await putBody({ enabled: true, shared: true });
    expect(got.status).toBe(200);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledExactlyOnceWith({ enabled: true, hostname: HOST, shared: true });
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('keeps the not_primary refusal for a shared-only body', async () => {
    enabled = true;
    hostname = HOST;
    primary = false;
    const got = await putBody({ shared: true });
    expect(got.status).toBe(409);
    expect(got.json).toMatchObject({ error: 'not_primary' });
    expect(save).not.toHaveBeenCalled();
  });

  it.each(['{}', '{"shared":"yes"}', '{"enabled":true,"shared":1}'])('refuses the body %s with the new BAD_BODY', async (body) => {
    const got = await send('PUT', asInternal, body);
    expect(got.status).toBe(400);
    expect(got.json).toEqual({ error: 'body must be { enabled?: boolean, shared?: boolean } with at least one' });
    expect(save).not.toHaveBeenCalled();
  });
});
