import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { GatewayDeps, GatewayHandler } from '../../../../../services/mcp-relay/src/gateway/context.ts';
import { FLOW_TTL_MS, SWEEP_INTERVAL_MS } from '../../../../../services/mcp-relay/src/gateway/flows.ts';
import { sealClient } from '../../../../../services/mcp-relay/src/gateway/seal.ts';
import { accountCallback, authorize, pick, reviewLogin } from '../../../../../services/mcp-relay/src/gateway/sign-in.ts';
import {
  FakeTunnels,
  HOST_LABEL,
  HOSTNAME,
  IDENTITY,
  ORIGIN,
  type HandlerServer,
  cookieFrom,
  fakeIdentity,
  fakeMachine,
  makeDeps,
  serveHandler,
  timedScheduler,
} from './harness.ts';

const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const CHALLENGE = 'c'.repeat(43);

const route: GatewayHandler = async (r) => {
  if (r.path === '/oauth/authorize') return authorize(r);
  if (r.path === '/oauth/account-callback') return accountCallback(r);
  if (r.path === '/oauth/review-login') return reviewLogin(r);
  return pick(r);
};

let server: HandlerServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

async function start(deps: GatewayDeps): Promise<HandlerServer> {
  server = await serveHandler(deps, route);
  return server;
}

function authorizeQuery(deps: GatewayDeps, extra: Record<string, string> = {}): string {
  const clientId = sealClient(deps.key, { name: 'ChatGPT', redirectUris: [REDIRECT], issuedAt: 1 });
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: 'code',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    state: 'client-state',
    scope: 'openid email read',
    ...extra,
  });
  return `/oauth/authorize?${query.toString()}`;
}

/** Runs authorize and returns the flow id and the cookie header that binds it. */
async function startFlow(s: HandlerServer, deps: GatewayDeps): Promise<{ flowId: string; cookie: string }> {
  const answer = await s.request('GET', authorizeQuery(deps));
  expect(answer.status).toBe(200);
  const value = cookieFrom(answer.headers, '__Host-odg_flow');
  if (value === null) throw new Error('no flow cookie');
  return { flowId: value.split('.')[0]!, cookie: `__Host-odg_flow=${value}` };
}

async function signedIn(s: HandlerServer, deps: GatewayDeps): Promise<{ flowId: string; cookie: string }> {
  const flow = await startFlow(s, deps);
  const callback = await s.request('GET', `/oauth/account-callback?code=acct-code&state=${flow.flowId}`, { headers: { cookie: flow.cookie } });
  expect(callback.status).toBe(200);
  return flow;
}

const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

describe('gateway sign-in routes (PAN-6243 WI-13)', () => {
  it('answers an unknown client with a 400 page and no redirect', async () => {
    const deps = makeDeps();
    const s = await start(deps);
    const answer = await s.request('GET', `/oauth/authorize?client_id=odgc_nope.nope&redirect_uri=${encodeURIComponent(REDIRECT)}`);
    expect(answer.status).toBe(400);
    expect(answer.headers.location).toBeUndefined();
    expect(answer.body).toContain('This app is not registered with mcp.overdeck.ai. Start again from your app.');
  });

  it('answers a return address the client did not register with a 400 page', async () => {
    const deps = makeDeps();
    const s = await start(deps);
    const answer = await s.request('GET', authorizeQuery(deps, { redirect_uri: 'https://evil.example/cb' }));
    expect(answer.status).toBe(400);
    expect(answer.headers.location).toBeUndefined();
    expect(answer.body).toContain('The return address does not match this app.');
  });

  it('redirects a bad challenge to the client with error, state and iss', async () => {
    const deps = makeDeps();
    const s = await start(deps);
    for (const extra of [{ code_challenge: 'short' }, { code_challenge_method: 'plain' }]) {
      const answer = await s.request('GET', authorizeQuery(deps, extra));
      expect(answer.status).toBe(302);
      const location = new URL(answer.headers.location!);
      expect(location.origin + location.pathname).toBe(REDIRECT);
      expect(location.searchParams.get('error')).toBe('invalid_request');
      expect(location.searchParams.get('state')).toBe('client-state');
      expect(location.searchParams.get('iss')).toBe(ORIGIN);
    }
    const target = await s.request('GET', authorizeQuery(deps, { resource: 'https://other.example/mcp' }));
    expect(new URL(target.headers.location!).searchParams.get('error')).toBe('invalid_target');
    const type = await s.request('GET', authorizeQuery(deps, { response_type: 'token' }));
    expect(new URL(type.headers.location!).searchParams.get('error')).toBe('unsupported_response_type');
  });

  it('starts a flow: sets the flow cookie and links to the account start URL', async () => {
    const deps = makeDeps();
    const s = await start(deps);
    const answer = await s.request('GET', authorizeQuery(deps, { resource: `${ORIGIN}/mcp` }));
    expect(answer.status).toBe(200);
    const setCookie = answer.headers['set-cookie']![0]!;
    expect(setCookie).toMatch(/^__Host-odg_flow=[0-9a-f]{32}\.[0-9a-f]{32}; Secure; HttpOnly; SameSite=Lax; Path=\/; Max-Age=900$/);
    const flowId = setCookie.slice('__Host-odg_flow='.length, '__Host-odg_flow='.length + 32);
    expect(answer.body).toContain(`href="https://account.example.test/auth/mcp-gateway?state=${flowId}&amp;code_challenge=`);
    expect(answer.body).toContain('ChatGPT wants to connect to one of your Overdeck machines through mcp.overdeck.ai.');
    expect(answer.body).toContain('It will send you back to chatgpt.com.');
    expect(answer.body).not.toContain('App reviewer sign-in');
  });

  it('refuses the account callback without the flow cookie', async () => {
    const deps = makeDeps();
    const s = await start(deps);
    const { flowId } = await startFlow(s, deps);
    const answer = await s.request('GET', `/oauth/account-callback?code=x&state=${flowId}`);
    expect(answer.status).toBe(400);
    expect(answer.body).toContain('This sign-in expired or was replaced. Start again from your app.');
  });

  it('sends a denied account sign-in back to the client with access_denied and iss', async () => {
    const deps = makeDeps();
    const s = await start(deps);
    const flow = await startFlow(s, deps);
    const answer = await s.request('GET', `/oauth/account-callback?error=whatever&state=${flow.flowId}`, { headers: { cookie: flow.cookie } });
    expect(answer.status).toBe(302);
    const location = new URL(answer.headers.location!);
    expect(location.searchParams.get('error')).toBe('access_denied');
    expect(location.searchParams.get('state')).toBe('client-state');
    expect(location.searchParams.get('iss')).toBe(ORIGIN);
  });

  it('redeems with the account verifier and lists only the user\'s shared machines', async () => {
    const identity = fakeIdentity();
    const tunnels = new FakeTunnels()
      .set(HOSTNAME, 'user-1', { label: 'Desk' })
      .set('bbcdefghijk2.mcp.overdeck.ai', 'user-1', null)
      .set('cbcdefghijk2.mcp.overdeck.ai', 'user-2', { label: 'Not mine' });
    const deps = makeDeps({ identity, tunnels });
    const s = await start(deps);
    const flow = await startFlow(s, deps);
    const answer = await s.request('GET', `/oauth/account-callback?code=acct-code&state=${flow.flowId}`, { headers: { cookie: flow.cookie } });
    expect(answer.status).toBe(200);
    expect(identity.redeemed).toHaveLength(1);
    expect(identity.redeemed[0]!.code).toBe('acct-code');
    expect(identity.redeemed[0]!.verifier).toMatch(/^[0-9a-f]{64}$/);
    expect(answer.body).toContain(`value="${HOST_LABEL}" checked> Desk (${HOST_LABEL})`);
    expect(answer.body).not.toContain('bbcdefghijk2');
    expect(answer.body).not.toContain('Not mine');
    expect(s.notes.some((n) => n.accountId === 'user-1')).toBe(true);
  });

  it('refuses POST /oauth/pick without Origin with 403 and no machine fetch', async () => {
    const machine = fakeMachine(() => ({ status: 201, body: '{"client_id":"odc_m"}' }));
    const deps = makeDeps({ machine });
    const s = await start(deps);
    const flow = await signedIn(s, deps);
    const answer = await s.request('POST', '/oauth/pick', {
      headers: { ...FORM, cookie: flow.cookie },
      body: `flow=${flow.flowId}&machine=${HOST_LABEL}`,
    });
    expect(answer.status).toBe(403);
    expect(machine.calls).toHaveLength(0);
  });

  it("answers 409 for a host label the user does not share, with no machine fetch", async () => {
    const machine = fakeMachine(() => ({ status: 201, body: '{"client_id":"odc_m"}' }));
    const tunnels = new FakeTunnels().set(HOSTNAME, 'user-1', { label: 'Desk' }).set('cbcdefghijk2.mcp.overdeck.ai', 'user-2', { label: 'Other' });
    const deps = makeDeps({ machine, tunnels });
    const s = await start(deps);
    const flow = await signedIn(s, deps);
    const answer = await s.request('POST', '/oauth/pick', {
      headers: { ...FORM, cookie: flow.cookie, origin: ORIGIN },
      body: `flow=${flow.flowId}&machine=cbcdefghijk2`,
    });
    expect(answer.status).toBe(409);
    expect(answer.body).toContain('That machine is no longer reachable through mcp.overdeck.ai.');
    expect(machine.calls).toHaveLength(0);
  });

  it('registers a machine client and answers 303 to the proxied authorize page', async () => {
    const machine = fakeMachine(() => ({ status: 201, headers: { 'content-type': 'application/json' }, body: '{"client_id":"odc_machine1"}' }));
    const deps = makeDeps({ machine });
    const s = await start(deps);
    const flow = await signedIn(s, deps);
    const answer = await s.request('POST', '/oauth/pick', {
      headers: { ...FORM, cookie: flow.cookie, origin: ORIGIN },
      body: `flow=${flow.flowId}&machine=${HOST_LABEL}`,
    });
    expect(answer.status).toBe(303);
    expect(answer.headers.location).toBe(`/m/${HOST_LABEL}/oauth/mcp/authorize?flow=${flow.flowId}`);
    expect(machine.calls).toHaveLength(1);
    const call = machine.calls[0]!;
    expect(call.hostname).toBe(HOSTNAME);
    expect(call.request).toMatchObject({ method: 'POST', path: '/oauth/mcp/register' });
    expect(JSON.parse(call.body)).toEqual({
      client_name: 'ChatGPT (through mcp.overdeck.ai)',
      redirect_uris: ['https://mcp.overdeck.ai/oauth/machine-callback'],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
    expect(machine.released).toBe(1);
    const stored = deps.flows.get(flow.flowId, flow.cookie.split('.')[1]!)!;
    expect(stored.hostLabel).toBe(HOST_LABEL);
    expect(stored.machineClientId).toBe('odc_machine1');
  });

  it("accepts Connect with the Origin a browser sends under the picker page's own referrer policy", async () => {
    const machine = fakeMachine(() => ({ status: 201, headers: { 'content-type': 'application/json' }, body: '{"client_id":"odc_machine1"}' }));
    const deps = makeDeps({ machine });
    const s = await start(deps);
    const flow = await startFlow(s, deps);
    const picker = await s.request('GET', `/oauth/account-callback?code=acct-code&state=${flow.flowId}`, { headers: { cookie: flow.cookie } });
    expect(picker.status).toBe(200);
    // Fetch standard: a non-GET, non-CORS request from a page whose policy is no-referrer serializes Origin as "null".
    const policy = String(picker.headers['referrer-policy']);
    expect(policy).not.toBe('no-referrer');
    const browserOrigin = policy === 'no-referrer' ? 'null' : ORIGIN;
    const answer = await s.request('POST', '/oauth/pick', {
      headers: { ...FORM, cookie: flow.cookie, origin: browserOrigin },
      body: `flow=${flow.flowId}&machine=${HOST_LABEL}`,
    });
    expect(answer.status).toBe(303);
    const nullOrigin = await s.request('POST', '/oauth/pick', {
      headers: { ...FORM, cookie: flow.cookie, origin: 'null' },
      body: `flow=${flow.flowId}&machine=${HOST_LABEL}`,
    });
    expect(nullOrigin.status).toBe(403);
  });

  it('shows the machine refusal and an offline machine on the picker', async () => {
    const refusing = fakeMachine(() => ({ status: 400, body: '{"error":"invalid_client_metadata","error_description":"too many clients"}' }));
    const deps = makeDeps({ machine: refusing });
    const s = await start(deps);
    const flow = await signedIn(s, deps);
    const refused = await s.request('POST', '/oauth/pick', { headers: { ...FORM, cookie: flow.cookie, origin: ORIGIN }, body: `flow=${flow.flowId}&machine=${HOST_LABEL}` });
    expect(refused.status).toBe(502);
    expect(refused.body).toContain('The machine refused this sign-in: too many clients');
    await s.close();
    const offlineDeps = makeDeps({ machine: fakeMachine(() => ({ fail: 'unreachable' })) });
    server = await serveHandler(offlineDeps, route);
    const flow2 = await signedIn(server, offlineDeps);
    const offline = await server.request('POST', '/oauth/pick', { headers: { ...FORM, cookie: flow2.cookie, origin: ORIGIN }, body: `flow=${flow2.flowId}&machine=${HOST_LABEL}` });
    expect(offline.status).toBe(503);
    expect(offline.body).toContain('That machine did not answer. Check that it is online, then try again.');
  });

  it('signs a reviewer in with the right password and refuses a wrong one', async () => {
    const reviewIdentity = { userId: 'review-user', githubLogin: 'reviewer', email: 'review@example.test' };
    const tunnels = new FakeTunnels().set(HOSTNAME, 'review-user', { label: 'Review desk' });
    const deps = makeDeps({
      tunnels,
      reviewLogin: { username: 'reviewer', passwordSha256: createHash('sha256').update('correct horse').digest('hex'), identity: reviewIdentity },
    });
    const s = await start(deps);
    const flow = await startFlow(s, deps);
    const form = await s.request('GET', `/oauth/review-login?flow=${flow.flowId}`, { headers: { cookie: flow.cookie } });
    expect(form.status).toBe(200);
    expect(form.body).toContain('action="/oauth/review-login"');
    const wrong = await s.request('POST', '/oauth/review-login', {
      headers: { ...FORM, cookie: flow.cookie, origin: ORIGIN },
      body: `flow=${flow.flowId}&username=reviewer&password=wrong`,
    });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toContain('Wrong username or password.');
    const right = await s.request('POST', '/oauth/review-login', {
      headers: { ...FORM, cookie: flow.cookie, origin: ORIGIN },
      body: `flow=${flow.flowId}&username=reviewer&password=${encodeURIComponent('correct horse')}`,
    });
    expect(right.status).toBe(200);
    expect(right.body).toContain('Review desk');
  });

  it('answers 404 for the reviewer sign-in when it is not configured', async () => {
    const deps = makeDeps();
    const s = await start(deps);
    const flow = await startFlow(s, deps);
    expect((await s.request('GET', `/oauth/review-login?flow=${flow.flowId}`, { headers: { cookie: flow.cookie } })).status).toBe(404);
    expect(IDENTITY.userId).toBe('user-1');
  });

  it('forgets a signed-in flow abandoned at the machine picker without another request (PAN-7122)', async () => {
    const scheduler = timedScheduler();
    const deps = makeDeps({ scheduler });
    const s = await start(deps);
    const flow = await signedIn(s, deps);
    expect(deps.flows.size()).toEqual({ flows: 1, codes: 0 });
    scheduler.advance(FLOW_TTL_MS + SWEEP_INTERVAL_MS);
    expect(deps.flows.size()).toEqual({ flows: 0, codes: 0 });
    const late = await s.request('GET', `/oauth/pick?flow=${flow.flowId}`, { headers: { cookie: flow.cookie } });
    expect(late.status).toBe(400);
  });
});
