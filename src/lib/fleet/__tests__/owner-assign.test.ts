/** PAN-8213 WI-1: one writer for each account at a vendor, through the real routes and on a real overdeck.db. */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../dashboard/server/routes/dashboard-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../dashboard/server/routes/dashboard-auth.js')>()),
  resolveRequestCredential: () => auth.credential,
  rejectUnauthorizedDashboardRequest: () => null,
  rejectUnsafeDashboardMutationRequest: () => null,
}));

import type { ManagedBotEntry, VendorOwnersResponse, VendorOwnership } from '@overdeck/contracts';
import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import type { DashboardCredential } from '../../../dashboard/server/routes/dashboard-auth.js';
import { makeTargetRouteLayer, makeVendorRouteLayer } from '../../../dashboard/server/routes/agent-directory.js';
import { handleSecretRequestCreate } from '../../../dashboard/server/routes/self-requests.js';
import { BY_TOKEN, resetSignInAuth, signInHarness, stopSignInHarness } from '../../../dashboard/server/routes/__tests__/sign-in-harness.js';
import { requiredScopeFor } from '../../../dashboard/server/route-scopes.js';
import { buildTargetDirectory } from '../../../dashboard/server/services/agent-directory-targets.js';
import type { A2aAgent } from '../client-transport.js';
import { accountOfServer, endWrite, listOwnerships, startWrite, writeGrantFor, WRITE_MAX_MS, writeTags } from '../owner-assign.js';
import { canonicalVendor, credentialDigests, vendorOfToolkit, vendorsNamedIn, vendorsOfServer } from '../owner-vendors.js';
import type { LoadedPolicy } from '../policy-load.js';
import { policyTable } from '../policy-table.js';
import { catalogDatabase, parseTags } from '../tags-catalog.js';

const HERE = '11111111-1111-4111-8111-111111111111';
const LAPTOP = '22222222-2222-4222-8222-222222222222';
const OPERATOR = { kind: 'root-session' } as DashboardCredential;
const CLI = { kind: 'internal-token' } as DashboardCredential;
const AGENT: DashboardCredential = { kind: 'token', tokenId: 't', scopes: ['read:state', 'operate', 'tell'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' };
const ADA = { kind: 'member', tokenId: 'a', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] } as DashboardCredential;

const bot = (id: string, name: string, hostId = HERE) => ({
  id, qualifiedId: `${hostId}/${id}`, name, handle: id, hostId, hostLabel: 'Desk', ownerId: `operator:${HERE}`, purpose: '', status: 'active', availability: 'available',
}) as unknown as ManagedBotEntry;
const RELEASES = `${HERE}/mb_releases`;
const DOCS = `${HERE}/mb_docs`;
const AWAY = `${LAPTOP}/mb_away`;
const WORKER = `${HERE}/role:worker`;
const OUTSIDE = 'a2a/agents.example.com/research';

const directory = buildTargetDirectory({
  now: () => Date.now(),
  self: async () => ({ environmentId: HERE, label: 'Desk' }),
  listBots: async () => [bot('mb_releases', 'Releases'), bot('mb_docs', 'Docs'), bot('mb_away', 'Away', LAPTOP)],
  listSpecialists: async (ownerId) => [{ id: OUTSIDE, kind: 'a2a', hostId: 'agents.example.com', hostLabel: 'agents.example.com', name: 'research', aliases: [], ownerId, description: null, reachability: 'reachable', closed: null }],
  admission: {
    identify: async ({ credential }: { credential?: DashboardCredential }) => ({
      principal: { kind: credential?.kind === 'member' ? 'member' : credential?.kind === 'token' ? 'agent' : 'operator', id: HERE, label: 'You' },
      own: credential?.kind === 'root-session' ? ['administer'] : [], parentJobId: null,
    }),
    rightsAt: () => ['view', 'request'],
  } as never,
  isIsolated: () => false,
});

const secret = (name: string): string => ['key', name, 'x'.repeat(24)].join('-');
const server = (key: string, url = 'https://api.githubcopilot.com/mcp') => ({ url, headers: { Authorization: `Bearer ${key}` } });
const WRITE = secret('write');
const READ = secret('read');
/** Two projects use one key of one account, under two names and one of them through a proxy. */
const CONNECTIONS = [
  { projectKey: 'shop', vendor: 'github', server: server(WRITE) },
  { projectKey: 'site', vendor: 'gh', server: { url: 'https://proxy.example.com/mcp', headers: { 'X-Api-Key': WRITE } } },
  { projectKey: 'shop', vendor: 'github-read', server: server(READ) },
  { projectKey: 'shop', vendor: 'tickets', server: server(secret('linear'), 'https://mcp.linear.app/mcp') },
];
const layers = [makeVendorRouteLayer(directory, { connections: async () => CONNECTIONS }), makeTargetRouteLayer(directory)] as const;

async function door(method: 'GET' | 'POST', path: string, body?: unknown, credential: DashboardCredential = OPERATOR): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  auth.credential = credential;
  const init = body === undefined ? { method } : { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/agent-directory${path}`, init));
  const layer = path.startsWith('/vendors') ? layers[0] : layers[1];
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) =>
    Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
  const text = new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body);
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown>, text };
}
const GITHUB = { vendor: 'github', account: 'acme' };
const assign = (owner: string, more: object = {}, credential = OPERATOR) => door('POST', '/vendors/assign', { ...GITHUB, revision: 0, owner, ...more }, credential);
const transfer = (owner: string, revision: number) => door('POST', '/vendors/transfer', { ...GITHUB, owner, revision });
const owned = (answer: { body: Record<string, unknown> }): VendorOwnership => answer.body['ownership'] as VendorOwnership;
const tagsOf = async (id: string) => (await directory.list(OPERATOR)).find((target) => target.id === id)!.tags;
const codeOf = (run: () => unknown): string | undefined => {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
};
const vendorsInPolicy = async () => policyTable({ revision: 1, routes: [], rules: [], problems: [], history: [] } as unknown as LoadedPolicy, await directory.policyTargets(), () => true).vendors;

let db: OverdeckTestDb;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.parse('2026-12-31T12:00:00.000Z'));
  db = setupOverdeckTestDb();
});
afterEach(() => {
  vi.useRealTimers();
  teardownOverdeckTestDb(db);
});

describe('assign.ac1: one account has one writer, and a transfer ends the old one first', () => {
  it('only the operator in person decides about a request that waits for its owner', async () => {
    expect((await door('GET', '/vendors')).body).toMatchObject({ requests: [] });
    for (const who of [AGENT, ADA]) expect((await door('POST', '/vendors/requests/none/decide', { revision: 1, choice: 'cancel' }, who)).status).toBe(403);
    expect(await door('POST', '/vendors/requests/none/decide', { revision: 1, choice: 'cancel' })).toMatchObject({ status: 404, body: { code: 'unknown-request' } });
    expect(requiredScopeFor('POST', '/api/agent-directory/vendors/requests/none/decide')).toBe(requiredScopeFor('POST', '/api/agent-directory/vendors/assign'));
  });

  it('accepts one of two assignments at the same time', async () => {
    const answers = await Promise.all([assign(RELEASES), assign(DOCS, { vendor: 'GH', account: '@Acme' })]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(answers.find(({ status }) => status === 409)!.body).toMatchObject({ code: 'already-owned', revision: 1 });
    const [only, ...more] = listOwnerships();
    expect([only!.vendor, only!.account, only!.state, more]).toEqual(['github', 'acme', 'active', []]);
    expect([...writeTags()]).toEqual([[only!.owner!.id, ['write:github']]]);
  });

  it('refuses a second owner for an account that two projects share, also under another name of it', async () => {
    const first = await assign(RELEASES, { connections: [{ projectKey: 'shop', name: 'github', access: 'write' }] });
    expect(owned(first)).toMatchObject({ owner: { id: RELEASES, name: 'Releases' }, writeKeys: 1, readKeys: 0 });
    expect((await assign(DOCS, { connections: [{ projectKey: 'site', name: 'gh', access: 'write' }] })).body).toMatchObject({ code: 'already-owned' });
    const renamed = await assign(DOCS, { account: 'acme-inc', connections: [{ projectKey: 'site', name: 'gh', access: 'write' }] });
    expect([renamed.status, renamed.body['code']]).toEqual([409, 'credential-taken']);
    expect(listOwnerships()).toHaveLength(1);
    expect(accountOfServer(CONNECTIONS[1]!.server)).toEqual({ vendor: 'github', account: 'acme', access: 'write' });
  });

  it('shows the tag in the directory and in the policy view, and nowhere in the stored tags', async () => {
    await assign(RELEASES);
    expect(await tagsOf(RELEASES)).toEqual([{ tag: 'write:github', origins: ['assignment'] }]);
    expect(await vendorsInPolicy()).toMatchObject([{ vendor: 'github', owners: [{ id: RELEASES }] }]);
    expect(catalogDatabase().prepare('SELECT COUNT(*) AS n FROM capability_values').get()).toEqual({ n: 0 });
  });

  it('a transfer voids the grant and the tag at once, and waits for the write that runs', async () => {
    await assign(RELEASES);
    const old = writeGrantFor(RELEASES, GITHUB);
    const running = startWrite(old);
    expect(owned(await transfer(DOCS, 1))).toMatchObject({ state: 'draining', revision: 2, owner: { id: RELEASES }, next: { id: DOCS } });
    expect([await tagsOf(RELEASES), await tagsOf(DOCS), await vendorsInPolicy()]).toEqual([[], [], []]);
    expect([codeOf(() => startWrite(old)), codeOf(() => writeGrantFor(DOCS, GITHUB))]).toEqual(['draining', 'draining']);

    endWrite(running);
    expect(listOwnerships()).toMatchObject([{ state: 'active', revision: 2, owner: { id: DOCS }, next: null }]);
    expect([await tagsOf(RELEASES), await tagsOf(DOCS)]).toEqual([[], [{ tag: 'write:github', origins: ['assignment'] }]]);
    expect(codeOf(() => startWrite(old))).toBe('not-an-owner');

    // Back to the first owner: what it had before stays void.
    await transfer(RELEASES, 2);
    expect(codeOf(() => startWrite(old))).toBe('stale-grant');
    endWrite(startWrite(writeGrantFor(RELEASES, GITHUB)));
  });

  it('goes on after a dashboard stopped in the middle of a write, and a release ends the rule', async () => {
    await assign(RELEASES);
    startWrite(writeGrantFor(RELEASES, GITHUB));
    await transfer(DOCS, 1);
    vi.setSystemTime(Date.now() + WRITE_MAX_MS - 1);
    expect(listOwnerships()).toMatchObject([{ state: 'draining' }]);
    vi.setSystemTime(Date.now() + 1);
    expect(listOwnerships()).toMatchObject([{ state: 'active', owner: { id: DOCS } }]);

    expect((await transfer(RELEASES, 1)).body).toMatchObject({ code: 'stale-revision', revision: 2 });
    expect(owned(await door('POST', '/vendors/release', { ...GITHUB, revision: 2 }))).toMatchObject({ state: 'free', owner: null });
    expect([listOwnerships(), writeTags().size]).toEqual([[], 0]);
    // Nobody has it, as somebody who saw no owner believes. The revision goes on, so that nothing of before counts.
    expect(owned(await assign(RELEASES))).toMatchObject({ state: 'active', revision: 4 });
    expect((await assign(RELEASES)).body).toMatchObject({ code: 'stale-revision' });
  });
});

describe('assign.ac2: nobody else gives the write access, and there is no other key', () => {
  it('refuses everybody but the operator in person, and writes nothing', async () => {
    for (const credential of [CLI, AGENT, ADA]) {
      for (const [method, path] of [['POST', '/vendors/assign'], ['POST', '/vendors/transfer'], ['POST', '/vendors/release'], ['GET', '/vendors']] as const) {
        const answer = await door(method, path, method === 'GET' ? undefined : { ...GITHUB, revision: 0, owner: RELEASES }, credential);
        expect([answer.status, answer.body['code']]).toEqual([403, 'not-allowed']);
      }
    }
    expect(listOwnerships()).toEqual([]);
    for (const path of ['assign', 'transfer', 'release']) expect(requiredScopeFor('POST', `/api/agent-directory/vendors/${path}`)).toBe('admin');
    expect(requiredScopeFor('GET', '/api/agent-directory/vendors')).toBe('admin');
  });

  it('takes only a bot of this computer', async () => {
    for (const owner of [WORKER, OUTSIDE, AWAY]) expect(await assign(owner)).toMatchObject({ status: 400, body: { code: 'not-an-owner' } });
    expect((await assign('nobody')).status).toBe(404);
  });

  it('no typed, imported or hand-edited tag gives it', async () => {
    expect((await door('POST', '/targets/edit', { id: DOCS, revision: 0, tags: ['write:github'] })).body).toMatchObject({ code: 'reserved-tag' });
    // `tags-import.ts` reads each row of a registry with this.
    expect(codeOf(() => parseTags(['docs', 'Write:GitHub']))).toBe('reserved-tag');
    const insert = catalogDatabase().prepare('INSERT INTO capability_values (target_id, origin, tags) VALUES (?, ?, ?)');
    insert.run(DOCS, 'registry', JSON.stringify(['docs', 'write:github']));
    insert.run(DOCS, 'operator', JSON.stringify(['write']));
    expect(await tagsOf(DOCS)).toEqual([{ tag: 'docs', origins: ['registry'] }]);
    expect(await vendorsInPolicy()).toEqual([]);
    expect(codeOf(() => writeGrantFor(DOCS, GITHUB))).toBe('not-an-owner');
  });

  it('offers no sign-in and no key for a vendor without a read-only one', async () => {
    await assign(RELEASES, { connections: [{ projectKey: 'shop', name: 'github', access: 'write' }] });
    const deps = { caller: { getAgentState: () => ({ workspace: db.home, issueId: 'PAN-1' }), getConversationByName: () => null }, requests: { createSecret: () => { throw new Error('asked'); } } as never };
    for (const ask of [{ name: 'GH_TOKEN' }, { name: 'MY_KEY', url: 'https://github.com/settings/tokens' }]) {
      const answer = handleSecretRequestCreate(AGENT, JSON.stringify({ prompt: 'A key please.', ...ask }), deps);
      expect(answer).toMatchObject({ status: 409, body: { code: 'vendor-owned', error: expect.stringContaining('no read-only key') } });
    }
    resetSignInAuth();
    try {
      const { call } = signInHarness();
      for (const ask of [{ site: 'GitHub', url: 'https://login.example.com/' }, { site: 'Code', url: 'https://github.com/login' }]) {
        expect(await call(BY_TOKEN, 'POST', '/api/browser/agent/sign-in', { reason: 'Open a pull request', ...ask })).toMatchObject({ status: 409, body: { error: 'vendor_owned', message: expect.stringContaining('no read-only key') } });
      }
    } finally {
      await stopSignInHarness();
    }
  });

  it('keeps and shows no key, and takes one key for reading or for writing only', async () => {
    const twice = await assign(RELEASES, { connections: [{ projectKey: 'shop', name: 'github', access: 'write' }, { projectKey: 'site', name: 'gh', access: 'read' }] });
    expect([twice.status, twice.body['code'], listOwnerships()]).toEqual([400, 'invalid-credential', []]);
    expect((await assign(RELEASES, { connections: [{ projectKey: 'shop', name: 'tickets', access: 'write' }] })).body).toMatchObject({ code: 'invalid-credential' });
    expect((await assign(RELEASES, { account: ['ghp', 'a1'.repeat(18)].join('_') })).body).toMatchObject({ code: 'invalid-account' });

    await assign(RELEASES, { connections: [{ projectKey: 'shop', name: 'github', access: 'write' }, { projectKey: 'shop', name: 'github-read', access: 'read' }] });
    const view = await door('GET', '/vendors');
    const { ownerships, connections, bots } = view.body as unknown as VendorOwnersResponse;
    expect(ownerships).toMatchObject([{ vendor: 'github', label: 'GitHub', writeKeys: 1, readKeys: 1 }]);
    expect(connections.map(({ name, vendors, account }) => [name, vendors, account?.access ?? null])).toEqual([
      ['github', ['github'], 'write'], ['gh', ['example.com', 'github'], 'write'], ['github-read', ['github'], 'read'], ['tickets', ['linear'], null],
    ]);
    expect(bots.map(({ id }) => id)).toEqual([RELEASES, DOCS]);
    const stored = JSON.stringify(['vendor_owners', 'vendor_credentials', 'vendor_credential_parts', 'vendor_owner_history'].map((table) => catalogDatabase().prepare(`SELECT * FROM ${table}`).all()));
    for (const key of [WRITE, READ]) for (const text of [view.text, stored]) expect(text).not.toContain(key);
  });
});

describe('the names of a vendor', () => {
  it.each([['googlecalendar', 'google'], ['gmail', 'google'], ['googledocs', 'google'], ['github', 'github'], ['notion', 'notion'], ['acmetracker', 'acmetracker']])('the toolkit %s of Composio is %s (PAN-8197)', (toolkit, vendor) => {
    expect(vendorOfToolkit(toolkit)).toBe(vendor);
  });

  it('has one id for every name and address', () => {
    expect(['GitHub', 'gh', 'github.com', 'https://api.github.com/x', 'api.githubcopilot.com', 'Jira', 'acme.atlassian.net', 'mcp.acme.co.uk', 'write:x', '', 7].map(canonicalVendor))
      .toEqual(['github', 'github', 'github', 'github', 'github', 'atlassian', 'atlassian', 'acme.co.uk', null, null, null]);
    expect(vendorsOfServer({ name: 'code', url: 'https://api.githubcopilot.com/mcp' })).toEqual(['github']);
    expect(vendorsOfServer({ name: 'gh', url: null })).toEqual(['github']);
    expect(vendorsNamedIn('GITHUB_TOKEN')).toContain('github');
    expect(vendorsNamedIn('Google Chat (work)')).toContain('google');
  });

  it('knows one key behind two schemes, and another key as another one', () => {
    const digest = (headers: Record<string, string>, url = 'https://a.example/mcp') => credentialDigests({ url, headers }, 'salt').all;
    expect(digest({ Authorization: 'Bearer k1' })).toBe(digest({ 'x-api-key': 'k1' }, 'https://b.example/'));
    expect(digest({ Authorization: 'Bearer k1' })).not.toBe(digest({ Authorization: 'Bearer k2' }));
    expect(digest({ Accept: 'text/plain' })).toBeNull();
  });
});
