/** PAN-7686: who may read an organization, and that a read leaves nothing behind. GitHub, `gh` and the credential are fakes. */
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DashboardCredential } from '../dashboard-auth.js';

// The path helpers read OVERDECK_HOME when they load.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-7686-route-'));
const BIN = mkdtempSync(join(tmpdir(), 'pan-7686-bin-'));
writeFileSync(join(BIN, 'gh'), '#!/bin/sh\necho token\n');
chmodSync(join(BIN, 'gh'), 0o755);
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('PATH', `${BIN}:${process.env.PATH}`);

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { flushLedgerWrites } = await import('../../../../lib/github-quota/ledger.js');
const { currentNetworkLane, isDeliberate } = await import('../../../../lib/network/network-call.js');
const { listRepositoryStars } = await import('../../../../lib/overdeck/repository-stars.js');
const { PROJECTS_CONFIG_FILE } = await import('../../../../lib/projects.js');
const { requiredScopeFor } = await import('../../route-scopes.js');
const { githubOrganizationsRouteLayer } = await import('../github-organizations.js');

const ROOT: DashboardCredential = { kind: 'root-session' };
const PEOPLE = [ROOT, { kind: 'device', deviceId: 'd1', scopes: ['read:state'] }, { kind: 'phone', tokenId: 'p1', clientId: 'c', phoneKey: 'k', scopes: ['read:state'] }] as DashboardCredential[];
const OTHERS = [
  null,
  { kind: 'internal-token' },
  { kind: 'token', tokenId: 'cli', scopes: ['admin'] },
  { kind: 'token', tokenId: 't1', scopes: ['read:state'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' },
  { kind: 'token', tokenId: 't2', scopes: ['read:state'], agentId: 'conv-lead', agentKind: 'conversation' },
  { kind: 'member', memberId: 'm', scopes: ['read:state'] },
  { kind: 'machine', tokenId: 'm1', environmentId: 'e', scopes: ['read:state'], actor: 'operator', access: 'operator' },
  { kind: 'machine', tokenId: 'm2', environmentId: 'e', scopes: ['read:state'], actor: 'agent', access: 'operator' },
  { kind: 'connector', tokenId: 'c1', clientId: 'c', connectorKey: 'k', scopes: ['read:state'] },
] as unknown as (DashboardCredential | null)[];

const ORGANIZATIONS = '/api/github/organizations';
const REPOSITORIES = `${ORGANIZATIONS}/repositories`;
const SECRET = 'very-secret-repository';
const PROJECTS = 'projects:\n  alpha:\n    name: Alpha\n    path: /p/alpha\n';

const github = vi.spyOn(globalThis, 'fetch');
let lanes: unknown[] = [];

async function call(path: string, body?: unknown, origin = 'http://localhost:3011') {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, body === undefined ? {} : {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(githubOrganizationsRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const payload = response.body as unknown as { body: Uint8Array };
  return { status: response.status, headers: response.headers as Record<string, string>, body: JSON.parse(new TextDecoder().decode(payload.body)) as unknown };
}

beforeEach(() => {
  auth.credential = ROOT;
  lanes = [];
  mkdirSync(TEST_HOME, { recursive: true });
  writeFileSync(PROJECTS_CONFIG_FILE, PROJECTS);
  github.mockReset().mockImplementation(async () => {
    lanes.push([currentNetworkLane(), isDeliberate()]);
    return new Response(JSON.stringify({ data: {
      rateLimit: { cost: 1 },
      viewer: { login: 'me', organizations: { nodes: [{ login: 'acme', name: null }] } },
      organization: {
        login: 'acme', name: null, all: { totalCount: 1 },
        repositories: {
          totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{ id: 'R_1', nameWithOwner: `acme/${SECRET}`, description: null, isArchived: false, isFork: false, pushedAt: null, primaryLanguage: null }],
        },
      },
    } }));
  });
});
afterAll(async () => {
  github.mockRestore();
  await flushLedgerWrites();
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
  rmSync(BIN, { recursive: true, force: true });
});

describe('who may read an organization', () => {
  it('a dashboard session, a paired device and a paired phone', async () => {
    for (const credential of PEOPLE) {
      auth.credential = credential;
      expect((await call(ORGANIZATIONS)).body, credential.kind).toEqual({ account: 'me', organizations: [{ login: 'acme', name: null }] });
      expect((await call(`${REPOSITORIES}?org=acme`)).body, credential.kind).toMatchObject({ account: 'me', total: 1 });
    }
  });

  it('nobody else, and then GitHub is not asked', async () => {
    for (const credential of OTHERS) {
      auth.credential = credential;
      for (const path of [ORGANIZATIONS, `${REPOSITORIES}?org=acme`]) {
        expect(await call(path), JSON.stringify(credential)).toMatchObject({ status: 403, body: { error: 'Only a person can do this' } });
      }
    }
    expect(github).not.toHaveBeenCalled();
    expect(requiredScopeFor('GET', ORGANIZATIONS)).toBe('read:state');
    expect(requiredScopeFor('GET', REPOSITORIES)).toBe('read:state');
  });
});

describe('GET /api/github/organizations/repositories', () => {
  it('answers 400 to a wrong org or after', async () => {
    for (const query of ['', '?org=', '?org=-acme', '?org=a/b', `?org=${'a'.repeat(40)}`, `?org=acme&after=${'c'.repeat(201)}`]) {
      expect((await call(`${REPOSITORIES}${query}`)).status, query).toBe(400);
    }
    expect(github).not.toHaveBeenCalled();
  });

  it('passes the page and the filters on', async () => {
    await call(`${REPOSITORIES}?org=acme&after=c1&archived=1`);
    await call(`${REPOSITORIES}?org=acme&after=&forks=1`);
    expect(github.mock.calls.map(([, init]) => (JSON.parse(String(init!.body)) as { variables: unknown }).variables))
      .toEqual([{ org: 'acme', after: 'c1', forks: false }, { org: 'acme', after: null, archived: false, stars: [] }]);
  });

  it('is a 200 with the problem when GitHub gave no answer', async () => {
    github.mockImplementation(async () => new Response('{"message":"Bad credentials"}', { status: 401 }));
    expect(await call(`${REPOSITORIES}?org=acme`)).toMatchObject({ status: 200, body: { problem: { reason: 'signed-out' } } });
    expect(await call(ORGANIZATIONS)).toMatchObject({ status: 200, body: { account: null, organizations: [], problem: { reason: 'signed-out' } } });
  });

  it('is sent now, and leaves no name behind', async () => {
    getOverdeckDatabase(); // the server has it open
    const spies = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level));
    for (const path of [ORGANIZATIONS, `${REPOSITORIES}?org=acme`]) {
      const { status, headers } = await call(path);
      expect([status, headers['cache-control']]).toEqual([200, 'no-store']);
    }
    expect(lanes).toEqual([['foreground', true], ['foreground', true]]);
    await flushLedgerWrites();
    expect(readFileSync(PROJECTS_CONFIG_FILE, 'utf-8')).toBe(PROJECTS);
    const files = readdirSync(TEST_HOME, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    expect(files.map((entry) => entry.name)).toContain('overdeck.db'); // the tables are looked through too
    for (const entry of files) expect(readFileSync(join(entry.parentPath, entry.name)).includes(SECRET), entry.name).toBe(false);
    const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
    for (const spy of spies) spy.mockRestore();
    expect(logged).not.toContain(SECRET);
  });
});

describe('POST /api/github/organizations/star', () => {
  const STAR = `${ORGANIZATIONS}/star`;
  const good = { id: 'R_kgDOAB12_-=', owner: 'Acme', starred: true };

  it('keeps the id and the owner over a restart, and nothing else changes', async () => {
    for (const credential of PEOPLE) {
      auth.credential = credential;
      expect(await call(STAR, good), credential.kind).toMatchObject({ status: 200, body: { id: good.id, starred: true } });
      closeOverdeckDatabase(); // as after a restart
      expect(listRepositoryStars()).toEqual([{ id: good.id, owner: 'acme', starredAtMs: expect.any(Number) }]);
      expect((await call(STAR, { ...good, starred: false })).body).toEqual({ id: good.id, starred: false });
      expect(listRepositoryStars()).toEqual([]);
    }
    expect(github).not.toHaveBeenCalled();
    expect(readFileSync(PROJECTS_CONFIG_FILE, 'utf-8')).toBe(PROJECTS);
  });

  it('refuses everybody else, another origin and a wrong body', async () => {
    for (const credential of OTHERS) {
      auth.credential = credential;
      expect(await call(STAR, good), JSON.stringify(credential)).toMatchObject({ status: 403, body: { error: 'Only a person can do this' } });
    }
    auth.credential = ROOT;
    expect((await call(STAR, good, 'https://evil.example')).status).toBe(403);
    for (const wrong of [{ id: '' }, { id: 'a/b' }, { id: 'x'.repeat(101) }, { id: 7 }, { owner: 'a/b' }, { owner: undefined }, { starred: 'yes' }]) {
      expect((await call(STAR, { ...good, ...wrong })).status, JSON.stringify(wrong)).toBe(400);
    }
    expect(listRepositoryStars()).toEqual([]);
    expect(requiredScopeFor('POST', STAR)).toBe('approve');
  });
});
