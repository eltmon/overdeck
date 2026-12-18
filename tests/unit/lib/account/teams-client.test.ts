import { afterEach, describe, expect, it, vi } from 'vitest';
import * as teams from '../../../../src/lib/account/teams-client.js';

const BASE = 'https://overdeck.test';
const TOKEN = `odd_${'a'.repeat(64)}`;
const CODE = `odi_${'b'.repeat(64)}`;

function respond(status: number, body?: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchStub = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { fetch: fetchStub, calls };
}

/** One call of every client function, for the checks that hold for all of them. */
function everyCall(opts: teams.TeamsClientOptions) {
  return [
    teams.createOrg(BASE, TOKEN, { name: 'Team', project: { name: 'p' } }, opts),
    teams.listOrgs(BASE, TOKEN, opts),
    teams.getOrg(BASE, TOKEN, 'o1', opts),
    teams.registerProject(BASE, TOKEN, 'o1', { name: 'p' }, opts),
    teams.getMembership(BASE, TOKEN, 'o1', 'p1', opts),
    teams.createInvitation(BASE, TOKEN, 'o1', { githubLogin: 'bob', projectId: 'p1', orgRole: 'member', access: null }, opts),
    teams.revokeInvitation(BASE, TOKEN, 'o1', 'i1', opts),
    teams.acceptInvitation(BASE, TOKEN, CODE, opts),
    teams.changeOrgRole(BASE, TOKEN, 'o1', 'u1', 'admin', opts),
    teams.setAccess(BASE, TOKEN, 'o1', 'u1', { scope: 'instance', role: 'viewer' }, opts),
    teams.removeMember(BASE, TOKEN, 'o1', 'u1', opts),
    teams.listEvents(BASE, TOKEN, 'o1', 10, opts),
  ];
}

describe('teams client (PAN-2608)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('every request sets redirect error and the bearer token, at the right method and path', async () => {
    const { fetch, calls } = respond(200, {});
    await Promise.all(everyCall({ fetch }));
    expect(calls).toHaveLength(12);
    for (const call of calls) {
      expect(call.init.redirect).toBe('error');
      expect(new Headers(call.init.headers).get('Authorization')).toBe(`Bearer ${TOKEN}`);
    }
    expect(calls.map((c) => `${c.init.method} ${c.url.slice(BASE.length)}`)).toEqual([
      'POST /v1/orgs',
      'GET /v1/orgs',
      'GET /v1/orgs/o1',
      'POST /v1/orgs/o1/projects',
      'GET /v1/orgs/o1/membership?project=p1',
      'POST /v1/orgs/o1/invitations',
      'DELETE /v1/orgs/o1/invitations/i1',
      'POST /v1/invitations/accept',
      'PATCH /v1/orgs/o1/members/u1',
      'PUT /v1/orgs/o1/members/u1/access',
      'DELETE /v1/orgs/o1/members/u1',
      'GET /v1/orgs/o1/events?limit=10',
    ]);
    expect(JSON.parse(String(calls[7]?.init.body))).toEqual({ code: CODE });
  });

  it('401 maps to unauthorized for every call', async () => {
    const { fetch } = respond(401, { error: 'device_revoked' });
    for (const result of await Promise.all(everyCall({ fetch }))) {
      expect(result).toEqual({ ok: false, kind: 'unauthorized', error: 'device_revoked' });
    }
  });

  it('404 not_found is an older service (unsupported); any other 4xx is refused with status, error and field', async () => {
    expect(await teams.getOrg(BASE, TOKEN, 'o1', { fetch: respond(404, { error: 'not_found' }).fetch })).toEqual({ ok: false, kind: 'unsupported' });
    expect(await teams.getOrg(BASE, TOKEN, 'o1', { fetch: respond(404, { error: 'org_not_found' }).fetch })).toEqual({
      ok: false,
      kind: 'refused',
      status: 404,
      error: 'org_not_found',
    });
    expect(await teams.createOrg(BASE, TOKEN, { name: '', project: { name: 'p' } }, { fetch: respond(400, { error: 'invalid_request', field: 'name' }).fetch })).toEqual({
      ok: false,
      kind: 'refused',
      status: 400,
      error: 'invalid_request',
      field: 'name',
    });
    expect(await teams.removeMember(BASE, TOKEN, 'o1', 'u1', { fetch: respond(409, { error: 'last_owner' }).fetch })).toMatchObject({ kind: 'refused', status: 409, error: 'last_owner' });
  });

  it('a thrown fetch is unreachable with the token and the code redacted', async () => {
    const fetchStub = (async () => {
      throw new Error(`connect failed for ${TOKEN} with ${CODE}`, { cause: { code: 'ECONNREFUSED', message: `again ${CODE}` } });
    }) as unknown as typeof fetch;
    const result = await teams.acceptInvitation(BASE, TOKEN, CODE, { fetch: fetchStub });
    expect(result.ok).toBe(false);
    if (result.ok || result.kind !== 'unreachable') throw new Error('expected unreachable');
    expect(result.detail).toContain('[redacted]');
    expect(result.detail).not.toContain(TOKEN);
    expect(result.detail).not.toContain(CODE);
    expect(result.detail).not.toContain('odi_');
  });

  it('a 5xx, a body that is not JSON and a timeout are unreachable', async () => {
    expect(await teams.listOrgs(BASE, TOKEN, { fetch: respond(503, { error: 'not_configured' }).fetch })).toEqual({ ok: false, kind: 'unreachable', detail: 'HTTP 503' });
    expect(await teams.listOrgs(BASE, TOKEN, { fetch: respond(200, '<html>').fetch })).toMatchObject({ ok: false, kind: 'unreachable' });

    vi.useFakeTimers();
    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as unknown as typeof fetch;
    const pending = teams.listOrgs(BASE, TOKEN, { fetch: hanging, timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toEqual({ ok: false, kind: 'unreachable', detail: 'request timed out' });
  });

  it('a 2xx returns the parsed body, and a 204 returns ok with no value', async () => {
    const membership = { ok: true, orgId: 'o1', projectId: 'p1', orgRole: 'owner', access: 'owner', accessSource: 'instance' };
    expect(await teams.getMembership(BASE, TOKEN, 'o1', 'p1', { fetch: respond(200, membership).fetch })).toEqual({ ok: true, value: membership });
    expect(await teams.removeMember(BASE, TOKEN, 'o1', 'u1', { fetch: respond(204).fetch })).toEqual({ ok: true, value: undefined });
  });

  it('encodes path segments and omits the project query when none is given', async () => {
    const { fetch, calls } = respond(200, {});
    await teams.getMembership(BASE, TOKEN, 'o/1', null, { fetch });
    expect(calls[0]?.url).toBe(`${BASE}/v1/orgs/o%2F1/membership`);
  });
});
