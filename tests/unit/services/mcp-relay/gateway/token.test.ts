import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { CodeEntry, GatewayDeps, GatewayHandler } from '../../../../../services/mcp-relay/src/gateway/context.ts';
import { clientIdHash, sealClient, unwrapToken, wrapToken } from '../../../../../services/mcp-relay/src/gateway/seal.ts';
import { revoke, token } from '../../../../../services/mcp-relay/src/gateway/token.ts';
import {
  FakeTunnels,
  HOST_LABEL,
  HOSTNAME,
  IDENTITY,
  ORIGIN,
  type HandlerServer,
  type MachineAnswer,
  fakeIdToken,
  fakeMachine,
  makeDeps,
  serveHandler,
} from './harness.ts';

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const route: GatewayHandler = async (r) => (r.path === '/oauth/revoke' ? revoke(r) : token(r));

let server: HandlerServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

const machineAccess = () => `odk_${randomBytes(24).toString('base64url')}`;
const machineRefresh = () => `odr_${randomBytes(24).toString('base64url')}`;

function machineTokens(): { access: string; refresh: string; answer: MachineAnswer } {
  const access = machineAccess();
  const refresh = machineRefresh();
  return {
    access,
    refresh,
    answer: { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ access_token: access, token_type: 'Bearer', expires_in: 2_592_000, refresh_token: refresh, scope: 'read' }) },
  };
}

function setup(deps: GatewayDeps, entry: Partial<CodeEntry> = {}) {
  const clientId = sealClient(deps.key, { name: 'Claude', redirectUris: [REDIRECT], issuedAt: 1 });
  const code = deps.flows.putCode({
    clientId,
    redirectUri: REDIRECT,
    hostLabel: HOST_LABEL,
    identity: IDENTITY,
    machineClientId: 'odc_machineclient',
    machineCode: 'machine-code-1',
    openid: true,
    nonce: 'nonce-1',
    ...entry,
  })!;
  return { clientId, code };
}

function codeForm(clientId: string, code: string): string {
  return new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: 'v'.repeat(43) }).toString();
}

describe('gateway token and revoke routes (PAN-6243 WI-16)', () => {
  it('exchanges a code once, forwarding the machine code and the client verifier', async () => {
    const tokens = machineTokens();
    const machine = fakeMachine(() => tokens.answer);
    const idToken = fakeIdToken();
    const deps = makeDeps({ machine, idToken });
    server = await serveHandler(deps, route);
    const { clientId, code } = setup(deps);
    const first = await server.request('POST', '/oauth/token', { headers: FORM, body: codeForm(clientId, code) });
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.headers.pragma).toBe('no-cache');
    const body = JSON.parse(first.body) as Record<string, unknown>;
    expect(body).toMatchObject({ token_type: 'Bearer', expires_in: 2_592_000, scope: 'openid email read' });
    expect(String(body.access_token).startsWith('odga_')).toBe(true);
    expect(String(body.refresh_token).startsWith('odgr_')).toBe(true);
    expect(unwrapToken(deps.key, 'access', String(body.access_token))?.machineToken).toBe(tokens.access);
    expect(unwrapToken(deps.key, 'refresh', String(body.refresh_token))?.machineToken).toBe(tokens.refresh);

    expect(machine.calls).toHaveLength(1);
    expect(machine.calls[0]!.hostname).toBe(HOSTNAME);
    expect(machine.calls[0]!.request.path).toBe('/oauth/mcp/token');
    expect(Object.fromEntries(new URLSearchParams(machine.calls[0]!.body))).toEqual({
      grant_type: 'authorization_code',
      code: 'machine-code-1',
      client_id: 'odc_machineclient',
      redirect_uri: 'https://mcp.overdeck.ai/oauth/machine-callback',
      code_verifier: 'v'.repeat(43),
    });

    expect(body.id_token).toBeTypeOf('string');
    expect(idToken.signed).toHaveLength(1);
    expect(idToken.signed[0]).toMatchObject({
      iss: ORIGIN,
      sub: 'user-1',
      aud: clientId,
      email: 'tester@example.test',
      email_verified: true,
      preferred_username: 'tester',
      nonce: 'nonce-1',
    });
    const claims = idToken.signed[0]!;
    expect(Number(claims.exp) - Number(claims.iat)).toBe(3_600);

    const second = await server.request('POST', '/oauth/token', { headers: FORM, body: codeForm(clientId, code) });
    expect(second.status).toBe(400);
    expect(JSON.parse(second.body)).toEqual({ error: 'invalid_grant' });
    expect(machine.calls).toHaveLength(1);
  });

  it('answers without id_token when openid was not granted', async () => {
    const machine = fakeMachine(() => machineTokens().answer);
    const deps = makeDeps({ machine });
    server = await serveHandler(deps, route);
    const { clientId, code } = setup(deps, { openid: false });
    const body = JSON.parse((await server.request('POST', '/oauth/token', { headers: FORM, body: codeForm(clientId, code) })).body);
    expect(body.scope).toBe('read');
    expect(body).not.toHaveProperty('id_token');
  });

  it('answers 503 temporarily_unavailable for an offline machine, for codes and refreshes', async () => {
    const machine = fakeMachine(() => ({ fail: 'unreachable' }));
    const deps = makeDeps({ machine });
    server = await serveHandler(deps, route);
    const { clientId, code } = setup(deps);
    const offline = await server.request('POST', '/oauth/token', { headers: FORM, body: codeForm(clientId, code) });
    expect(offline.status).toBe(503);
    expect(JSON.parse(offline.body).error).toBe('temporarily_unavailable');
    const refresh = wrapToken(deps.key, 'refresh', { label: HOST_LABEL, uid: 'user-1', em: 'tester@example.test', lg: 'tester', mc: 'odc_m', cid: clientIdHash(clientId), oi: 0 }, machineRefresh());
    const refreshed = await server.request('POST', '/oauth/token', {
      headers: FORM,
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId }).toString(),
    });
    expect(refreshed.status).toBe(503);
    expect(JSON.parse(refreshed.body).error).toBe('temporarily_unavailable');
  });

  it('answers 503 without a machine call when the machine stopped sharing', async () => {
    const machine = fakeMachine(() => machineTokens().answer);
    const deps = makeDeps({ machine, tunnels: new FakeTunnels().set(HOSTNAME, 'user-1', null) });
    server = await serveHandler(deps, route);
    const { clientId, code } = setup(deps);
    const answer = await server.request('POST', '/oauth/token', { headers: FORM, body: codeForm(clientId, code) });
    expect(answer.status).toBe(503);
    expect(machine.calls).toHaveLength(0);
  });

  it('refreshes with the same claims, re-issues id_token without nonce, and refuses another client_id', async () => {
    const tokens = machineTokens();
    const machine = fakeMachine(() => tokens.answer);
    const idToken = fakeIdToken();
    const deps = makeDeps({ machine, idToken });
    server = await serveHandler(deps, route);
    const clientId = sealClient(deps.key, { name: 'Claude', redirectUris: [REDIRECT], issuedAt: 1 });
    const otherClient = sealClient(deps.key, { name: 'Other', redirectUris: [REDIRECT], issuedAt: 1 });
    const claims = { label: HOST_LABEL, uid: 'user-1', em: 'tester@example.test', lg: 'tester', mc: 'odc_m', cid: clientIdHash(clientId), oi: 1 as const };
    const oldMachineRefresh = machineRefresh();
    const refresh = wrapToken(deps.key, 'refresh', claims, oldMachineRefresh);

    const wrong = await server.request('POST', '/oauth/token', {
      headers: FORM,
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh, client_id: otherClient }).toString(),
    });
    expect(wrong.status).toBe(400);
    expect(JSON.parse(wrong.body).error).toBe('invalid_grant');
    expect(machine.calls).toHaveLength(0);

    const ok = await server.request('POST', '/oauth/token', {
      headers: FORM,
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId }).toString(),
    });
    expect(ok.status).toBe(200);
    const body = JSON.parse(ok.body);
    expect(unwrapToken(deps.key, 'access', body.access_token)).toEqual({ claims, machineToken: tokens.access });
    expect(Object.fromEntries(new URLSearchParams(machine.calls[0]!.body))).toEqual({ grant_type: 'refresh_token', refresh_token: oldMachineRefresh, client_id: 'odc_m' });
    expect(body.scope).toBe('openid email read');
    expect(idToken.signed[0]).not.toHaveProperty('nonce');
  });

  it("passes the machine's OAuth error and refuses an unknown grant", async () => {
    const machine = fakeMachine(() => ({ status: 400, headers: { 'content-type': 'application/json' }, body: '{"error":"invalid_grant","error_description":"bad verifier","extra":1}' }));
    const deps = makeDeps({ machine });
    server = await serveHandler(deps, route);
    const { clientId, code } = setup(deps);
    const answer = await server.request('POST', '/oauth/token', { headers: FORM, body: codeForm(clientId, code) });
    expect(answer.status).toBe(400);
    expect(JSON.parse(answer.body)).toEqual({ error: 'invalid_grant', error_description: 'bad verifier' });
    expect(server.notes.some((n) => n.outcome === 'machine_invalid_grant')).toBe(true);
    const grant = await server.request('POST', '/oauth/token', { headers: FORM, body: 'grant_type=password' });
    expect(JSON.parse(grant.body)).toEqual({ error: 'unsupported_grant_type' });
    const json = await server.request('POST', '/oauth/token', { headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(JSON.parse(json.body).error).toBe('invalid_request');
  });

  it('revokes by forwarding the machine token, answers 200 for unknown tokens, and 503 when offline', async () => {
    const machine = fakeMachine(() => ({ status: 200, body: '' }));
    const deps = makeDeps({ machine });
    server = await serveHandler(deps, route);
    const inner = machineAccess();
    const access = wrapToken(deps.key, 'access', { label: HOST_LABEL, uid: 'user-1', em: 'tester@example.test', lg: 'tester', mc: 'odc_m', cid: 'a'.repeat(22), oi: 0 }, inner);
    const revoked = await server.request('POST', '/oauth/revoke', { headers: FORM, body: `token=${access}` });
    expect(revoked.status).toBe(200);
    expect(JSON.parse(revoked.body)).toEqual({});
    expect(machine.calls[0]!.request.path).toBe('/oauth/mcp/revoke');
    expect(Object.fromEntries(new URLSearchParams(machine.calls[0]!.body))).toEqual({ token: inner });
    const unknown = await server.request('POST', '/oauth/revoke', { headers: FORM, body: 'token=odga_bogus' });
    expect(unknown.status).toBe(200);
    expect(machine.calls).toHaveLength(1);
    await server.close();
    const offlineDeps = makeDeps({ machine: fakeMachine(() => ({ fail: 'no_tunnel' })) });
    server = await serveHandler(offlineDeps, route);
    const offlineToken = wrapToken(offlineDeps.key, 'access', { label: HOST_LABEL, uid: 'user-1', em: 'tester@example.test', lg: 'tester', mc: 'odc_m', cid: 'a'.repeat(22), oi: 0 }, inner);
    const offline = await server.request('POST', '/oauth/revoke', { headers: FORM, body: `token=${offlineToken}` });
    expect(offline.status).toBe(503);
    expect(JSON.parse(offline.body).error).toBe('temporarily_unavailable');
  });

  it('revokes nothing on a machine that is not shared or belongs to another account', async () => {
    for (const tunnels of [new FakeTunnels().set(HOSTNAME, 'user-1', null), new FakeTunnels().set(HOSTNAME, 'user-2', { label: 'Theirs' })]) {
      const machine = fakeMachine(() => ({ status: 200, body: '' }));
      const deps = makeDeps({ machine, tunnels });
      server = await serveHandler(deps, route);
      const access = wrapToken(deps.key, 'access', { label: HOST_LABEL, uid: 'user-1', em: 'tester@example.test', lg: 'tester', mc: 'odc_m', cid: 'a'.repeat(22), oi: 0 }, machineAccess());
      const answer = await server.request('POST', '/oauth/revoke', { headers: FORM, body: `token=${access}` });
      expect(answer.status).toBe(503);
      expect(JSON.parse(answer.body).error).toBe('temporarily_unavailable');
      expect(machine.calls).toHaveLength(0);
      await server.close();
      server = null;
    }
  });

  it('logs a fixed outcome for a machine error word it does not know', async () => {
    const machine = fakeMachine(() => ({ status: 400, headers: { 'content-type': 'application/json' }, body: '{"error":"anything the machine says"}' }));
    const deps = makeDeps({ machine });
    server = await serveHandler(deps, route);
    const { clientId, code } = setup(deps);
    const answer = await server.request('POST', '/oauth/token', { headers: FORM, body: codeForm(clientId, code) });
    expect(answer.status).toBe(400);
    expect(server.notes.map((n) => n.outcome).filter(Boolean)).toContain('machine_error');
    expect(JSON.stringify(server.notes)).not.toContain('anything the machine says');
  });
});
