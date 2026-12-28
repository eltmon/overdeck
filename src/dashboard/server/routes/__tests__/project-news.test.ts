/** PAN-7685: the last look at a project through its route and a real overdeck.db. The credential is a fake. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProjectNewsBody } from '@overdeck/contracts';

import type { DashboardCredential } from '../dashboard-auth.js';

// The path helpers read OVERDECK_HOME when they load.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-7685-route-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { listProjectSeen } = await import('../../../../lib/overdeck/project-seen.js');
const { PROJECTS_CONFIG_FILE } = await import('../../../../lib/projects.js');
const { isPageOpen, onPageOpened } = await import('../../services/page-open.js');
const { requiredScopeFor } = await import('../../route-scopes.js');
const { setGitHubLocalState } = await import('../../../../lib/github-state/local-state.js');
const { projectNewsRouteLayer } = await import('../project-news.js');

const T = 1_800_000_000_000;
const ROOT: DashboardCredential = { kind: 'root-session' };
const PEOPLE = [ROOT, { kind: 'device', deviceId: 'd1', scopes: ['approve'] }, { kind: 'phone', tokenId: 'p1', clientId: 'c', phoneKey: 'k', scopes: ['approve'] }] as DashboardCredential[];
const OTHERS = [
  null,
  { kind: 'internal-token' },
  { kind: 'token', tokenId: 'cli', scopes: ['admin'] },
  { kind: 'token', tokenId: 't1', scopes: ['approve'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' },
  { kind: 'token', tokenId: 't2', scopes: ['approve'], agentId: 'conv-lead', agentKind: 'conversation' },
  { kind: 'machine', tokenId: 'm1', environmentId: 'e', scopes: ['approve'], actor: 'operator', access: 'operator' },
  { kind: 'machine', tokenId: 'm2', environmentId: 'e', scopes: ['approve'], actor: 'agent', access: 'operator' },
  { kind: 'connector', tokenId: 'c1', clientId: 'c', connectorKey: 'k', scopes: ['approve'] },
] as unknown as (DashboardCredential | null)[];

const NEWS = '/api/registered-projects/news';

async function call(method: 'GET' | 'POST', path: string, body?: unknown, origin = 'http://localhost:3011') {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method,
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(projectNewsRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const payload = response.body as unknown as { body: Uint8Array };
  return { status: response.status, body: JSON.parse(new TextDecoder().decode(payload.body)) as unknown };
}
const look = (key: unknown, seenToMs: unknown) => call('POST', `${NEWS}/seen`, { key, seenToMs });

beforeEach(() => {
  vi.useFakeTimers({ now: T, toFake: ['Date'] });
  auth.credential = ROOT;
  writeFileSync(PROJECTS_CONFIG_FILE, 'projects:\n  alpha:\n    name: Alpha\n    path: /p/alpha\n  beta:\n    name: Beta\n    path: /p/beta\n');
  listProjectSeen('operator');
  getOverdeckDatabase().exec('DELETE FROM project_seen');
});
afterEach(() => { vi.useRealTimers(); });
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('GET /api/registered-projects/news', () => {
  const rows = () => getOverdeckDatabase().prepare('SELECT * FROM project_seen').all();
  const news = async (query = '') => (await call('GET', `${NEWS}${query}`)).body as ProjectNewsBody;

  it('answers for all registered projects, from the last look, and stores nothing whoever asks', async () => {
    await look('beta', T - 1_000);
    const stored = rows();
    vi.setSystemTime(T + 40 * 60_000);
    for (const credential of [...PEOPLE, ...OTHERS]) {
      auth.credential = credential;
      expect((await call('GET', NEWS)).status).toBe(200);
      expect((await call('GET', `${NEWS}?project=beta`)).status).toBe(200);
      expect((await call('GET', `${NEWS}?project=alpha`)).status).toBe(200);
    }
    expect(rows()).toEqual(stored);
    const body = await news();
    expect(body.asOf).toBe(T + 40 * 60_000);
    expect(body.projects.map(({ key, since, pulls }) => [key, since, pulls])).toEqual([
      ['alpha', null, undefined],
      ['beta', { lookedAtMs: T, seenToMs: T - 1_000 }, undefined],
    ]);
  });

  it('counts one project from the look before this visit and lists its pull requests', async () => {
    await look('beta', T);
    expect((await news('?project=beta')).projects).toMatchObject([{ key: 'beta', since: null, merges: null, pulls: { merges: [], reviews: [] } }]);
    vi.setSystemTime(T + 40 * 60_000);
    await look('beta', T + 40 * 60_000);
    expect((await news('?project=beta')).projects[0]!.since).toEqual({ lookedAtMs: T, seenToMs: T });
    expect((await news()).projects[1]!.since).toEqual({ lookedAtMs: T + 40 * 60_000, seenToMs: T + 40 * 60_000 });
  });

  it('answers 404 to an unknown project and is a state read', async () => {
    expect(await call('GET', `${NEWS}?project=gone`)).toEqual({ status: 404, body: { error: 'Project not found' } });
    expect((await call('GET', `${NEWS}?project=`)).status).toBe(404);
    expect(requiredScopeFor('GET', NEWS)).toBe('read:state');
  });

  it('asks nobody: no page counts as opened, the GitHub reader is not used and nothing is fetched', async () => {
    const asked = { refresh: vi.fn(async () => undefined), hold: vi.fn(() => () => undefined), readChecks: vi.fn(async () => undefined) };
    const withdraw = setGitHubLocalState({
      ...asked, current: () => true, openPullRequests: () => null, finishedPullRequests: () => null, pullRequest: () => null,
      pullRequestByHead: () => null, issuesChangedAt: () => null, defaultBranch: () => null, onChange: () => () => undefined,
    });
    const opened = vi.fn();
    const stop = onPageOpened(opened);
    const fetched = vi.spyOn(globalThis, 'fetch');
    await news();
    await news('?project=beta');
    stop();
    withdraw();
    for (const call of [...Object.values(asked), opened, fetched]) expect(call).not.toHaveBeenCalled();
    expect(isPageOpen()).toBe(false);
    fetched.mockRestore();
  });
});

describe('POST /api/registered-projects/news/seen', () => {
  it('stores the look of a dashboard session, a paired device and a paired phone with the server time', async () => {
    for (const [index, credential] of PEOPLE.entries()) {
      auth.credential = credential;
      vi.setSystemTime(T + index);
      expect(await look('beta', T - 1_000), credential.kind).toEqual({ status: 200, body: { ok: true } });
      expect(listProjectSeen('operator')).toEqual([{ key: 'beta', lookedAtMs: T + index, seenToMs: T - 1_000, before: null }]);
    }
  });

  it('answers 403 to every other credential and stores nothing', async () => {
    for (const credential of OTHERS) {
      auth.credential = credential;
      expect(await look('beta', T), JSON.stringify(credential)).toEqual({ status: 403, body: { error: 'Only a person can do this' } });
    }
    expect(listProjectSeen('operator')).toEqual([]);
  });

  it('refuses a foreign origin, a wrong body and an unknown project', async () => {
    expect((await call('POST', `${NEWS}/seen`, { key: 'beta', seenToMs: T }, 'https://evil.example')).status).toBe(403);
    for (const body of ['', 'null', '[]', 'not json', { key: 'beta' }, { key: 1, seenToMs: T }, { key: 'beta', seenToMs: '1' }, { key: 'beta', seenToMs: -1 }, { key: 'beta', seenToMs: 1.5 }]) {
      expect((await call('POST', `${NEWS}/seen`, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await look('gone', T)).toEqual({ status: 404, body: { error: 'Project not found' } });
    expect(listProjectSeen('operator')).toEqual([]);
  });

  it('keeps the look after a display rename, needs approve, and counts as no page opening', async () => {
    await look('alpha', T);
    const before = listProjectSeen('operator');
    writeFileSync(PROJECTS_CONFIG_FILE, readFileSync(PROJECTS_CONFIG_FILE, 'utf-8').replace('name: Alpha', 'name: Renamed'));
    expect((await look('alpha', T)).status).toBe(200);
    expect(listProjectSeen('operator')).toEqual(before);
    expect(requiredScopeFor('POST', `${NEWS}/seen`)).toBe('approve');
    expect(isPageOpen()).toBe(false);
  });
});
