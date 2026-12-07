import { afterEach, describe, expect, it } from 'vitest';
import type { GatewayDeps, GatewayHandler } from '../../../../../services/mcp-relay/src/gateway/context.ts';
import { machineCallback, machinePage, machineStatus } from '../../../../../services/mcp-relay/src/gateway/machine-leg.ts';
import {
  FakeTunnels,
  HOST_LABEL,
  HOSTNAME,
  IDENTITY,
  ORIGIN,
  type HandlerServer,
  fakeMachine,
  makeDeps,
  serveHandler,
} from './harness.ts';

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const CHALLENGE = 'k'.repeat(43);

const route: GatewayHandler = async (r) => {
  if (r.path === '/oauth/machine-callback') return machineCallback(r);
  if (r.path.endsWith('/status')) return machineStatus(r);
  return machinePage(r);
};

let server: HandlerServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

/** A flow at the machine stage: signed in, machine chosen, machine client registered. */
function machineFlow(deps: GatewayDeps, opts: { hostLabel?: string } = {}) {
  const created = deps.flows.create({
    clientId: 'odgc_client.mac',
    clientName: 'Claude',
    redirectUri: REDIRECT,
    clientState: 'client-state',
    codeChallenge: CHALLENGE,
    levels: 'read',
    openid: true,
    nonce: 'n-1',
    accountVerifier: 'a'.repeat(64),
  })!;
  created.flow.identity = IDENTITY;
  created.flow.hostLabel = opts.hostLabel ?? HOST_LABEL;
  created.flow.machineClientId = 'odc_machineclient';
  return { flowId: created.flow.id, cookie: `__Host-odg_flow=${created.flow.id}.${created.cookieNonce}` };
}

const PAGE = '<!doctype html><title>Sign in to Overdeck</title><p class="code">ABCD</p>';

describe('gateway machine leg (PAN-6243 WI-14)', () => {
  it("builds the machine query from the flow and ignores the browser's client_id", async () => {
    const machine = fakeMachine(() => ({
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; connect-src 'self'",
        'set-cookie': ['machine_session=secret; Path=/'],
        'x-other': 'dropped',
      },
      body: PAGE,
    }));
    const deps = makeDeps({ machine });
    server = await serveHandler(deps, route);
    const flow = machineFlow(deps);
    const answer = await server.request('GET', `/m/${HOST_LABEL}/oauth/mcp/authorize?flow=${flow.flowId}&client_id=evil&redirect_uri=https://evil.example`, {
      headers: { cookie: flow.cookie },
    });
    expect(answer.status).toBe(200);
    expect(answer.body).toBe(PAGE);
    expect(answer.headers['set-cookie']).toBeUndefined();
    expect(answer.headers['x-other']).toBeUndefined();
    expect(answer.headers['content-security-policy']).toBe("default-src 'none'; connect-src 'self'");
    expect(machine.calls).toHaveLength(1);
    const call = machine.calls[0]!;
    expect(call.hostname).toBe(HOSTNAME);
    const url = new URL(call.request.path, 'https://machine.invalid');
    expect(url.pathname).toBe('/oauth/mcp/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'odc_machineclient',
      redirect_uri: `${ORIGIN}/oauth/machine-callback`,
      code_challenge: CHALLENGE,
      code_challenge_method: 'S256',
      state: flow.flowId,
      scope: 'read',
    });
    expect(machine.released).toBe(1);
  });

  it('refuses a host label that is not the flow\'s, with no machine fetch', async () => {
    const machine = fakeMachine(() => ({ status: 200, headers: { 'content-type': 'text/html' }, body: PAGE }));
    const deps = makeDeps({ machine });
    server = await serveHandler(deps, route);
    const flow = machineFlow(deps);
    const page = await server.request('GET', `/m/bbcdefghijk2/oauth/mcp/authorize?flow=${flow.flowId}`, { headers: { cookie: flow.cookie } });
    expect(page.status).toBe(400);
    const status = await server.request('GET', '/m/bbcdefghijk2/oauth/mcp/authorize/status?request=r1', { headers: { cookie: flow.cookie } });
    expect(status.status).toBe(404);
    expect(JSON.parse(status.body)).toEqual({ status: 'expired' });
    const noCookie = await server.request('GET', `/m/${HOST_LABEL}/oauth/mcp/authorize/status?request=r1`);
    expect(noCookie.status).toBe(404);
    expect(machine.calls).toHaveLength(0);
  });

  it('answers 503 when the machine stopped sharing, with no machine fetch', async () => {
    const machine = fakeMachine(() => ({ status: 200, headers: { 'content-type': 'text/html' }, body: PAGE }));
    const deps = makeDeps({ machine, tunnels: new FakeTunnels().set(HOSTNAME, IDENTITY.userId, null) });
    server = await serveHandler(deps, route);
    const flow = machineFlow(deps);
    const page = await server.request('GET', `/m/${HOST_LABEL}/oauth/mcp/authorize?flow=${flow.flowId}`, { headers: { cookie: flow.cookie } });
    expect(page.status).toBe(503);
    expect(page.body).toContain('That machine is not reachable through mcp.overdeck.ai right now.');
    expect(machine.calls).toHaveLength(0);
  });

  it('passes a machine-callback redirect and refuses one to another origin', async () => {
    const good = fakeMachine(() => ({ status: 302, headers: { location: `${ORIGIN}/oauth/machine-callback?code=c&state=s` } }));
    const deps = makeDeps({ machine: good });
    server = await serveHandler(deps, route);
    const flow = machineFlow(deps);
    const redirected = await server.request('GET', `/m/${HOST_LABEL}/oauth/mcp/authorize?flow=${flow.flowId}`, { headers: { cookie: flow.cookie } });
    expect(redirected.status).toBe(302);
    expect(redirected.headers.location).toBe(`${ORIGIN}/oauth/machine-callback?code=c&state=s`);
    await server.close();
    const bad = fakeMachine(() => ({ status: 302, headers: { location: 'https://evil.example/oauth/machine-callback?code=c' } }));
    const badDeps = makeDeps({ machine: bad });
    server = await serveHandler(badDeps, route);
    const badFlow = machineFlow(badDeps);
    const refused = await server.request('GET', `/m/${HOST_LABEL}/oauth/mcp/authorize?flow=${badFlow.flowId}`, { headers: { cookie: badFlow.cookie } });
    expect(refused.status).toBe(502);
    expect(refused.headers.location).toBeUndefined();
    expect(refused.body).toContain('That machine did not answer.');
  });

  it('proxies the status poll and keeps the page polling when the machine is unreachable', async () => {
    const machine = fakeMachine((call) =>
      call.request.path.includes('request=ok1')
        ? { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'set-cookie': 'x=y' }, body: '{"status":"approved","redirect":"https://mcp.overdeck.ai/oauth/machine-callback?code=c&state=s"}' }
        : { fail: 'unreachable' },
    );
    const deps = makeDeps({ machine });
    server = await serveHandler(deps, route);
    const flow = machineFlow(deps);
    const approved = await server.request('GET', `/m/${HOST_LABEL}/oauth/mcp/authorize/status?request=ok1`, { headers: { cookie: flow.cookie } });
    expect(approved.status).toBe(200);
    expect(JSON.parse(approved.body)).toMatchObject({ status: 'approved' });
    expect(approved.headers['set-cookie']).toBeUndefined();
    expect(machine.calls[0]!.request.path).toBe('/oauth/mcp/authorize/status?request=ok1');
    const pending = await server.request('GET', `/m/${HOST_LABEL}/oauth/mcp/authorize/status?request=down`, { headers: { cookie: flow.cookie } });
    expect(pending.status).toBe(200);
    expect(JSON.parse(pending.body)).toEqual({ status: 'pending' });
  });

  it('turns the machine code into a single-use gateway code and ends the flow', async () => {
    const deps = makeDeps();
    server = await serveHandler(deps, route);
    const flow = machineFlow(deps);
    const answer = await server.request('GET', `/oauth/machine-callback?code=machine-code-1&state=${flow.flowId}`, { headers: { cookie: flow.cookie } });
    expect(answer.status).toBe(302);
    const location = new URL(answer.headers.location!);
    expect(location.origin + location.pathname).toBe(REDIRECT);
    const code = location.searchParams.get('code')!;
    expect(code).toMatch(/^[0-9a-f]{32}$/);
    expect(location.searchParams.get('state')).toBe('client-state');
    expect(location.searchParams.get('iss')).toBe('https://mcp.overdeck.ai');
    expect(answer.headers['set-cookie']![0]).toContain('Max-Age=0');
    expect(deps.flows.get(flow.flowId, flow.cookie.split('.')[1]!)).toBeNull();
    expect(deps.flows.takeCode(code)).toMatchObject({ machineCode: 'machine-code-1', machineClientId: 'odc_machineclient', hostLabel: HOST_LABEL, nonce: 'n-1', openid: true });
  });

  it('maps a machine error to the client and refuses a callback without the cookie', async () => {
    const deps = makeDeps();
    server = await serveHandler(deps, route);
    const flow = machineFlow(deps);
    const noCookie = await server.request('GET', `/oauth/machine-callback?code=c&state=${flow.flowId}`);
    expect(noCookie.status).toBe(400);
    const denied = await server.request('GET', `/oauth/machine-callback?error=weird_error&state=${flow.flowId}`, { headers: { cookie: flow.cookie } });
    const location = new URL(denied.headers.location!);
    expect(location.searchParams.get('error')).toBe('access_denied');
    expect(location.searchParams.get('iss')).toBe(ORIGIN);
    expect(location.searchParams.has('code')).toBe(false);
  });
});
