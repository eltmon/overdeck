/** PAN-8207 WI-3: one door for the page, the CLI and the MCP tool, and what it says to whom. */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../dashboard-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard-auth.js')>()),
  resolveRequestCredential: () => auth.credential,
  rejectUnauthorizedDashboardRequest: () => null,
  rejectUnsafeDashboardMutationRequest: () => null,
}));

import { type DelegationTarget, type DelegationTargetsResponse, type ManagedBotEntry, targetHosts } from '@overdeck/contracts';
import { callTool, connectClient, resultJson } from '../../../../../tests/unit/lib/mcp/harness.js';
import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../../tests/helpers/overdeck-test-db.js';
import { runAgentsList } from '../../../../cli/commands/agents.js';
import type { A2aAgent } from '../../../../lib/fleet/client-transport.js';
import { admitQueue, a2aQueueTarget, LOCAL_WORKERS } from '../../../../lib/fleet/queue-admit.js';
import { catalogTags } from '../../../../lib/fleet/tags-catalog.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { listRegisteredSpecialists } from '../../services/agent-directory-external.js';
import { buildTargetDirectory } from '../../services/agent-directory-targets.js';
import type { DashboardCredential } from '../dashboard-auth.js';
import { makeTargetRouteLayer } from '../agent-directory.js';

const HERE = '11111111-1111-4111-8111-111111111111';
const OPERATOR = { kind: 'root-session' } as DashboardCredential;
const AGENT: DashboardCredential = { kind: 'token', tokenId: 't', scopes: ['read:state', 'operate'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' };
const ADA = { kind: 'member', tokenId: 'a', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] } as DashboardCredential;
const bot = (id: string, name: string): ManagedBotEntry => ({
  id, qualifiedId: `${HERE}/${id}`, name, handle: id, hostId: HERE, hostLabel: 'Desk', ownerId: `operator:${HERE}`, purpose: '', status: 'active', availability: 'available',
}) as unknown as ManagedBotEntry;
const SHARED = `${HERE}/mb_shared`;
const PRIVATE = `${HERE}/mb_private`;

const external = (id: string) => ({ id, endpoint: `https://${id}`, registeredAt: '2026-12-01T00:00:00.000Z' }) as unknown as A2aAgent;
let specialists: A2aAgent[] = [];

const directory = buildTargetDirectory({
  now: Date.now,
  self: async () => ({ environmentId: HERE, label: 'Desk' }),
  listBots: async () => [bot('mb_shared', 'Shared QA'), bot('mb_private', 'Private QA')],
  listSpecialists: (ownerId, now) => listRegisteredSpecialists(ownerId, now, { listAgents: async () => specialists, listRuns: async () => [], checkKey: async () => {} }),
  admission: {
    identify: async ({ credential }: { credential?: DashboardCredential }) => ({
      principal: { kind: credential?.kind === 'member' ? 'member' : credential?.kind === 'token' ? 'agent' : 'operator', id: HERE, label: 'You' },
      own: credential?.kind === 'root-session' ? ['administer'] : [], parentJobId: null,
    }),
    rightsAt: (caller: { principal: { kind: string } }, id: string) => (caller.principal.kind === 'operator' || (caller.principal.kind === 'member' && id === 'mb_shared') ? ['view', 'request'] : []),
  } as never,
  isIsolated: () => false,
});

let db: OverdeckTestDb;
beforeEach(() => {
  db = setupOverdeckTestDb();
  specialists = [];
  const owner = { id: HERE, label: 'You', administers: true };
  for (const id of [SHARED, PRIVATE]) catalogTags.edit(owner, { id, ownerId: `operator:${HERE}` }, 0, { tags: ['mobile-qa', id === PRIVATE ? 'secret-project' : 'ios'] });
});
afterEach(() => teardownOverdeckTestDb(db));

async function door(method: string, path: string, body?: unknown): Promise<Response> {
  const init = body === undefined ? { method } : { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(makeTargetRouteLayer(directory)), (app) =>
    Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
  return new Response(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body), { status: response.status });
}
async function ask(credential: DashboardCredential, query = ''): Promise<{ status: number; text: string; ids: string[] }> {
  auth.credential = credential;
  const response = await door('GET', `/api/agent-directory/targets${query}`);
  const text = await response.text();
  return { status: response.status, text, ids: ((JSON.parse(text) as Partial<DelegationTargetsResponse>).targets ?? []).map(({ id }) => id) };
}
async function cli(options: Partial<Parameters<typeof runAgentsList>[1]>): Promise<string> {
  const lines: string[] = [];
  await runAgentsList({
    callDashboard: (path, { method, body }) => door(method, path, body), stdout: (line) => lines.push(line), stderr: (line) => lines.push(line), env: {}, cwd: '/', now: Date.now,
  }, { capability: [], ...options });
  return lines.join('\n');
}
async function mcp(args: Record<string, unknown>): Promise<DelegationTarget[]> {
  const client = await connectClient({
    request: async (method, path, body) => {
      const response = await door(method, path, body);
      return { status: response.status, json: await response.json() as unknown };
    },
  }, ['read:state']);
  return (resultJson(await callTool(client, 'list_agents', args)) as DelegationTargetsResponse).targets;
}

describe('discover.ac1: the CLI and the MCP tool find the same agents', () => {
  it.each([
    ['one tag', { capability: ['Mobile QA'] }, { capabilities: ['Mobile QA'] }, [PRIVATE, SHARED]],
    ['two tags', { capability: ['mobile-qa', 'ios'] }, { capabilities: ['mobile-qa', 'ios'] }, [SHARED]],
    ['a computer', { capability: ['ios'], host: 'desk' }, { capabilities: ['ios'], host: 'desk' }, [SHARED]],
    ['another computer', { host: 'laptop' }, { host: 'laptop' }, []],
    ['what takes work', { available: true }, { available: true }, [PRIVATE, SHARED, `${HERE}/role:worker`]],
  ])('%s', async (_what, options, args, ids) => {
    auth.credential = OPERATOR;
    const fromMcp = await mcp(args);
    expect(fromMcp.map(({ id }) => id)).toEqual(ids);
    expect(JSON.parse(await cli({ ...options, json: true }))).toEqual(fromMcp);
  });

  it('each host the page offers finds the external agents of that host only, as the CLI does', async () => {
    specialists = [external('alpha.example/research'), external('beta.example/qa'), external('beta.example/docs')];
    auth.credential = OPERATOR;
    const all = await mcp({});
    expect(targetHosts(all)).toEqual([['alpha.example', 'alpha.example'], ['beta.example', 'beta.example'], [HERE, 'Desk']]);
    for (const [host, ids] of [['alpha.example', ['a2a/alpha.example/research']], ['beta.example', ['a2a/beta.example/docs', 'a2a/beta.example/qa']]] as const) {
      expect((await ask(OPERATOR, `?host=${host}`)).ids).toEqual(ids);
      expect((JSON.parse(await cli({ host, json: true })) as DelegationTarget[]).map(({ id }) => id)).toEqual(ids);
    }
  });

  it('says why an agent that is listed cannot be used', async () => {
    auth.credential = AGENT;
    const text = await cli({ capability: ['ios'] });
    expect(text).toContain('Shared QA (bot on Desk)');
    expect(text).toMatch(/Grant: +no\n +Takes work: +no\. You have no grant to give it work/);
  });
});

describe('discover.ac2: a filter tells nothing about what the caller may not see', () => {
  it('a teammate finds the bot they were given and no sign of the other', async () => {
    for (const query of ['', '?capability=mobile-qa', '?host=desk', '?available=1']) {
      const { ids, text } = await ask(ADA, query);
      expect(ids).toEqual([SHARED]);
      expect(text).not.toMatch(/private|secret|"mayEdit":true/i);
    }
    expect((await ask(ADA, '?capability=secret-project')).text).toBe((await ask(ADA, '?capability=no-such-tag')).text);
    expect((await ask(OPERATOR, '?capability=secret-project')).ids).toEqual([PRIVATE]);
    expect((await ask(ADA, '?capability=a/b')).status).toBe(400);
  });

  it('answers everybody but the operator alike, whether the agent exists or not', async () => {
    for (const credential of [ADA, AGENT, { kind: 'internal-token' } as DashboardCredential]) {
      auth.credential = credential;
      const answers = await Promise.all([PRIVATE, 'nobody'].flatMap((id) => [
        door('POST', '/api/agent-directory/targets/edit', { id, revision: 0, tags: ['x'] }), door('GET', `/api/agent-directory/targets/history?id=${encodeURIComponent(id)}`),
      ]));
      expect(answers.map(({ status }) => status)).toEqual([403, 403, 403, 403]);
      expect(new Set(await Promise.all(answers.map((answer) => answer.text()))).size).toBe(1);
    }
    expect(requiredScopeFor('POST', '/api/agent-directory/targets/edit')).toBe('admin');
    expect(requiredScopeFor('GET', '/api/agent-directory/targets/history')).toBe('admin');
  });

  it('a stale editor gets a conflict with the revision of now', async () => {
    auth.credential = OPERATOR;
    const save = (body: unknown) => door('POST', '/api/agent-directory/targets/edit', body);
    expect(await (await save({ id: SHARED, revision: 1, tags: ['android'] })).json()).toEqual({ revision: 2 });
    const stale = await save({ id: SHARED, revision: 1, tags: ['ios'] });
    expect([stale.status, await stale.json()]).toEqual([409, expect.objectContaining({ code: 'stale-revision', revision: 2 })]);
    expect((await save({ id: 'nobody', revision: 0, tags: [] })).status).toBe(404);
    for (const body of [{ id: SHARED, revision: 2, tags: 'x' }, { id: SHARED, revision: 2, tags: ['write:github'] }]) expect((await save(body)).status).toBe(400);
    expect((await save({ id: SHARED, tags: ['x'] })).status).toBe(409);
    const { changes } = await (await door('GET', `/api/agent-directory/targets/history?id=${encodeURIComponent(SHARED)}`)).json() as { changes: unknown[] };
    expect(changes).toHaveLength(2);
  });
});

describe('how many jobs a target does at once (PAN-8212)', () => {
  const PHONE = 'a2a/phone.example/qa';
  const LIMIT = '/api/agent-directory/targets/limit';
  const loads = async (credential: DashboardCredential) => {
    auth.credential = credential;
    const { targets } = await (await door('GET', '/api/agent-directory/targets')).json() as DelegationTargetsResponse;
    return Object.fromEntries(targets.map(({ id, load }) => [id, load]));
  };
  beforeEach(() => { specialists = [external('phone.example/qa')]; });

  it('counts the work of an external agent and of the local workers, and leaves a bot to its own computer', async () => {
    for (const workerId of ['one', 'two']) admitQueue({ workerId, delegationId: null, target: a2aQueueTarget(specialists[0]!), request: { task: 'a private brief' } });
    admitQueue({ workerId: 'three', delegationId: null, target: LOCAL_WORKERS, request: {} });
    const seen = await loads(AGENT);
    expect(seen[PHONE]).toMatchObject({ limit: 1, standard: 1, isSet: false, active: 1, waiting: 1, waitingSince: expect.any(String) });
    expect(seen[`${HERE}/role:worker`]).toMatchObject({ limit: null, standard: null, active: 1, waiting: 0, waitingSince: null });
    expect(seen[`${HERE}/role:review`]).toBeUndefined();
    expect((await loads(OPERATOR))[SHARED]).toBeUndefined();
    expect(JSON.stringify(seen)).not.toContain('private brief');
  });

  it('only the operator in person changes a limit and sees who did', async () => {
    for (const credential of [ADA, AGENT, { kind: 'internal-token' } as DashboardCredential]) {
      auth.credential = credential;
      for (const id of [PHONE, 'nobody']) {
        expect((await door('POST', LIMIT, { id, revision: 0, limit: 5, waitMinutes: 15 })).status).toBe(403);
        expect((await door('GET', `${LIMIT}/history?id=${encodeURIComponent(id)}`)).status).toBe(403);
      }
    }
    expect([requiredScopeFor('POST', LIMIT), requiredScopeFor('GET', `${LIMIT}/history`)]).toEqual(['admin', 'admin']);

    auth.credential = OPERATOR;
    const save = (body: object) => door('POST', LIMIT, { id: PHONE, revision: 0, limit: 3, waitMinutes: 30, ...body });
    expect(await (await save({})).json()).toMatchObject({ limit: 3, waitMinutes: 30, revision: 1 });
    const stale = await save({ limit: 9 });
    expect([stale.status, await stale.json()]).toEqual([409, expect.objectContaining({ code: 'stale-revision', revision: 1 })]);
    for (const body of [{ limit: 0 }, { limit: '4' }, { waitMinutes: 0 }, { id: SHARED }]) expect((await save({ revision: 1, ...body })).status).toBe(400);
    expect((await save({ id: 'nobody' })).status).toBe(404);
    expect((await loads(OPERATOR))[PHONE]).toMatchObject({ limit: 3, isSet: true, waitMinutes: 30, revision: 1 });
    expect(await (await door('GET', `${LIMIT}/history?id=${encodeURIComponent(PHONE)}`)).json()).toEqual({ changes: [{ at: expect.any(String), revision: 1, author: 'You', limit: 3, waitMinutes: 30 }] });
  });
});
