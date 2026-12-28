/** PAN-7686: organizations and their repositories from a made-up GitHub. */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readOrganizationRepositories, readOrganizations, type RepositoriesPage, type RepositoriesRequest } from '../../../src/lib/github-organizations.js';
import { flushLedgerWrites } from '../../../src/lib/github-quota/ledger.js';
import { closeOverdeckDatabase } from '../../../src/lib/overdeck/infra.js';
import { listRepositoryStars, setRepositoryStar } from '../../../src/lib/overdeck/repository-stars.js';
import { forgetGhUserToken } from '../../../src/lib/github-quota/user-token.js';
import { resetBreakersForTests } from '../../../src/lib/network/breaker.js';
import { resetDataModeForTests, setDataModeState } from '../../../src/lib/network/data-mode.js';
import { resetNetworkCallsForTests } from '../../../src/lib/network/network-call.js';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7686-lib-'));
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
  resetBreakersForTests();
  resetDataModeForTests();
  resetNetworkCallsForTests();
  forgetGhUserToken();
});
afterEach(async () => {
  forgetGhUserToken();
  await flushLedgerWrites();
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

interface Asked { org: string; after: string | null; archived?: boolean; forks?: boolean; stars?: string[] }
type Answer = (asked: Asked, init: RequestInit) => Response | Promise<Response>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const repository = (index: number, extra: Record<string, unknown> = {}) => ({
  id: `R_${index}`, nameWithOwner: `acme/repo-${index}`, description: null, isArchived: false, isFork: false,
  pushedAt: '2026-12-27T10:00:00Z', primaryLanguage: { name: 'Go' }, ...extra,
});
const acme = (extra: Record<string, unknown> = {}) => ({
  login: 'acme', name: 'Acme Inc', all: { totalCount: 1 },
  repositories: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: 'c1' }, nodes: [repository(1)] }, ...extra,
});
const data = (organization: unknown, errors?: unknown) => json({ data: { rateLimit: { cost: 1 }, viewer: { login: 'me' }, organization }, ...(errors ? { errors } : {}) });

function gitHub(answer: Answer, gitProtocol: 'ssh' | 'https' = 'https') {
  const asked: Asked[] = [];
  const fetchImpl = vi.fn(async (_url: string | URL | Request, init: RequestInit = {}) => {
    const { variables } = JSON.parse(String(init.body)) as { variables: Asked };
    asked.push(variables);
    return answer(variables, init);
  }) as unknown as typeof fetch;
  return { asked, deps: { fetchImpl, userToken: async () => 'token', gitProtocol: async () => gitProtocol } };
}
const request = (extra: Partial<RepositoriesRequest> = {}): RepositoriesRequest => ({ org: 'acme', after: null, archived: false, forks: false, ...extra });
const problemFrom = async (answer: Answer) => readOrganizationRepositories(request(), gitHub(answer).deps);

describe('readOrganizationRepositories', () => {
  it('reads exactly 200 repositories with two requests', async () => {
    const { asked, deps } = gitHub(({ after }) => data(acme({
      all: { totalCount: 230 },
      repositories: {
        totalCount: 200, pageInfo: { hasNextPage: after === null, endCursor: after === null ? 'c100' : 'c200' },
        nodes: Array.from({ length: 100 }, (_, i) => repository(i + (after === null ? 0 : 100))),
      },
    })));
    const names: string[] = [];
    let after: string | null = null;
    let last: RepositoriesPage;
    do {
      last = await readOrganizationRepositories(request({ after }), deps) as RepositoriesPage;
      names.push(...last.repositories.map((entry) => entry.nameWithOwner));
      after = last.next;
    } while (after !== null);
    expect(asked.map((variables) => variables.after)).toEqual([null, 'c100']);
    expect(new Set(names).size).toBe(200);
    expect(last).toMatchObject({ account: 'me', organization: { login: 'acme', name: 'Acme Inc' }, total: 200, all: 230, next: null, withheld: false });
    expect(Date.parse(last.readAt)).not.toBeNaN();
  });

  it('lets GitHub filter, and each wish removes only its own filter', async () => {
    const { asked, deps } = gitHub(() => data(acme()));
    for (const wish of [{}, { archived: true }, { forks: true }, { archived: true, forks: true }]) await readOrganizationRepositories(request(wish), deps);
    expect(asked).toEqual([
      { org: 'acme', after: null, archived: false, forks: false, stars: [] },
      { org: 'acme', after: null, forks: false, stars: [] },
      { org: 'acme', after: null, archived: false, stars: [] },
      { org: 'acme', after: null, stars: [] },
    ]);
  });

  it('gives the clone address in the protocol of gh, and drops what GitHub leaves null', async () => {
    const answer: Answer = () => data(
      acme({ repositories: { totalCount: 2, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [null, repository(1, { primaryLanguage: null, pushedAt: null })] } }),
      [{ type: 'FORBIDDEN', path: ['organization', 'repositories', 'nodes', 0], message: 'no' }],
    );
    const https = await readOrganizationRepositories(request(), gitHub(answer).deps) as RepositoriesPage;
    expect(https.withheld).toBe(true);
    expect(https.repositories).toEqual([{
      id: 'R_1', nameWithOwner: 'acme/repo-1', description: null, language: null, isArchived: false, isFork: false, pushedAt: null,
      cloneUrl: 'https://github.com/acme/repo-1.git',
    }]);
    const ssh = await readOrganizationRepositories(request(), gitHub(answer, 'ssh').deps) as RepositoriesPage;
    expect(ssh.repositories[0]!.cloneUrl).toBe('git@github.com:acme/repo-1.git');
  });
});

describe('the starred repositories', () => {
  const star = (index: number, nowMs: number, owner = 'Acme') => setRepositoryStar({ id: `R_${index}`, owner, starred: true }, nowMs);

  it('come with the question of the first page, wherever they are', async () => {
    star(300, 1);
    star(301, 2);
    star(5, 3, 'other');
    const { asked, deps } = gitHub(({ stars }) => json({ data: {
      viewer: { login: 'me' }, organization: acme(), nodes: stars?.map((id) => repository(Number(id.slice(2)), { isArchived: true })),
    } }));
    const first = await readOrganizationRepositories(request(), deps) as RepositoriesPage;
    expect(first.starred!.map((entry) => entry.nameWithOwner)).toEqual(['acme/repo-301', 'acme/repo-300']);
    expect(first.starredIds).toEqual(['R_301', 'R_300']);
    const next = await readOrganizationRepositories(request({ after: 'c1' }), deps) as RepositoriesPage;
    expect(next).not.toHaveProperty('starred');
    expect(next.starredIds).toEqual(['R_301', 'R_300']);
    expect(asked).toEqual([{ org: 'acme', after: null, archived: false, forks: false, stars: ['R_301', 'R_300'] }, { org: 'acme', after: 'c1', archived: false, forks: false }]);
  });

  it('stay quiet and stay stored when GitHub no longer shows them', async () => {
    star(300, 1);
    star(301, 2);
    const gone = [{ type: 'NOT_FOUND', path: ['nodes', 0], message: "Could not resolve to a node with the global id of 'R_301'" }];
    const answer = (organization: unknown) => gitHub(() => json({ data: { viewer: { login: 'me' }, organization, nodes: [null, {}] }, errors: gone })).deps;
    const page = await readOrganizationRepositories(request(), answer(acme())) as RepositoriesPage;
    expect(page).toMatchObject({ starred: [], withheld: false, starredIds: ['R_301', 'R_300'] });
    expect(listRepositoryStars()).toHaveLength(2);
    // Nor is it the reason when the organization itself is held back.
    expect(await readOrganizationRepositories(request(), answer(null))).toEqual({ problem: { reason: 'no-access', account: 'me' } });
  });

  it('asks for the newest 100, and knows all', async () => {
    for (let i = 0; i < 101; i += 1) star(i, i);
    const { asked, deps } = gitHub(() => data(acme()));
    const page = await readOrganizationRepositories(request(), deps) as RepositoriesPage;
    expect(asked[0]!.stars).toHaveLength(100);
    expect(asked[0]!.stars).not.toContain('R_0');
    expect(page.starredIds).toHaveLength(101);
  });
});

describe('a read without an answer', () => {
  it('signed-out: no login, or a login GitHub refuses', async () => {
    const { asked, deps } = gitHub(() => data(acme()));
    expect(await readOrganizationRepositories(request(), { ...deps, userToken: async () => null })).toEqual({ problem: { reason: 'signed-out' } });
    expect(asked).toEqual([]);
    expect(await problemFrom(() => json({ message: 'Bad credentials' }, 401))).toEqual({ problem: { reason: 'signed-out' } });
  });

  it('not-found and no-access', async () => {
    expect(await problemFrom(() => data(null, [{ type: 'NOT_FOUND', path: ['organization'], message: 'Could not resolve' }]))).toEqual({ problem: { reason: 'not-found' } });
    const saml = 'Resource protected by organization SAML enforcement.';
    const refused = { problem: { reason: 'no-access', message: saml, account: 'me' } };
    expect(await problemFrom(() => data(null, [{ type: 'FORBIDDEN', path: ['organization'], message: saml }]))).toEqual(refused);
    expect(await problemFrom(() => data(acme({ repositories: null }), [{ type: 'FORBIDDEN', path: ['organization', 'repositories'], message: saml }]))).toEqual(refused);
    expect(await problemFrom(() => data(null))).toEqual({ problem: { reason: 'no-access', account: 'me' } });
  });

  it('limit: with the time, for the refusal and for the call after it', async () => {
    const limited: Answer = () => json({ data: null, errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] });
    const first = await problemFrom(limited);
    expect(first).toEqual({ problem: { reason: 'limit', until: expect.stringMatching(/^\d{4}-.*Z$/) } });
    expect(await problemFrom(() => data(acme()))).toEqual(first);
  });

  it('offline: GitHub is away, or the request was never sent', async () => {
    const away = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    expect(await problemFrom(() => { throw away; })).toEqual({ problem: { reason: 'offline' } });
    setDataModeState({ setting: 'low', low: true, reason: 'test' });
    expect(await problemFrom(() => data(acme()))).toEqual({ problem: { reason: 'offline', message: 'api.github.com not asked: low-data mode is on' } });
  });

  it('failed: with the words of GitHub', async () => {
    expect(await problemFrom(() => json({ errors: [{ message: 'Something went wrong' }] })))
      .toEqual({ problem: { reason: 'failed', message: 'GitHub GraphQL: HTTP 200: Something went wrong' } });
  });
});

describe('readOrganizations', () => {
  const viewer = (organizations: unknown, errors?: unknown) => json({ data: { rateLimit: { cost: 1 }, viewer: { login: 'me', organizations } }, ...(errors ? { errors } : {}) });

  it('names the account and its organizations', async () => {
    const { deps } = gitHub(() => viewer({ nodes: [{ login: 'acme', name: 'Acme Inc' }, null, { login: 'b', name: null }] }));
    expect(await readOrganizations(deps)).toEqual({ account: 'me', organizations: [{ login: 'acme', name: 'Acme Inc' }, { login: 'b', name: null }] });
    expect(await readOrganizations(gitHub(() => viewer({ nodes: [] })).deps)).toEqual({ account: 'me', organizations: [] });
  });

  it('never shows a refusal as an empty list', async () => {
    const message = 'Your token has not been granted the required scopes';
    expect(await readOrganizations(gitHub(() => viewer(null, [{ type: 'INSUFFICIENT_SCOPES', message }])).deps))
      .toEqual({ account: 'me', organizations: [], problem: { reason: 'no-access', message, account: 'me' } });
    expect(await readOrganizations({ ...gitHub(() => viewer(null)).deps, userToken: async () => null }))
      .toEqual({ account: null, organizations: [], problem: { reason: 'signed-out' } });
  });
});

describe('the login of gh', () => {
  const login = (account: string, protocol: string) => {
    writeFileSync(join(home, 'gh'), `#!/bin/sh\nif [ "$1" = config ]; then echo ${protocol}; else echo ${account}; fi\n`);
    chmodSync(join(home, 'gh'), 0o755);
  };

  it('a first page sees a new login at once, a next page keeps the one it began with', async () => {
    vi.stubEnv('PATH', `${home}:${process.env.PATH}`);
    const { deps: { fetchImpl } } = gitHub((_asked, init) => json({
      data: { viewer: { login: new Headers(init.headers).get('Authorization')!.replace('Bearer ', '') }, organization: acme() },
    }));
    const read = async (after: string | null) => {
      const page = await readOrganizationRepositories(request({ after }), { fetchImpl }) as RepositoriesPage;
      return [page.account, page.repositories[0]!.cloneUrl];
    };
    login('first', 'ssh');
    expect(await read(null)).toEqual(['first', 'git@github.com:acme/repo-1.git']);
    login('second', 'https');
    expect(await read('c1')).toEqual(['first', 'git@github.com:acme/repo-1.git']);
    expect(await read(null)).toEqual(['second', 'https://github.com/acme/repo-1.git']);
  });
});
