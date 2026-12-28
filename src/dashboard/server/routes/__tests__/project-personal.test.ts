/** PAN-7679: stars, use and open notes through the routes and a real overdeck.db. The credential is a fake. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DashboardCredential } from '../dashboard-auth.js';

// The path helpers read OVERDECK_HOME when they load.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-7679-route-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { listProjectPersonal } = await import('../../../../lib/overdeck/project-personal.js');
const { PROJECTS_CONFIG_FILE } = await import('../../../../lib/projects.js');
const { isPageOpen, onPageOpened } = await import('../../services/page-open.js');
const { _resetOpenProjectsForTests, onProjectOpened } = await import('../../services/open-projects.js');
const { requiredScopeFor } = await import('../../route-scopes.js');
const { projectPersonalRouteLayer } = await import('../project-personal.js');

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

const PERSONAL = '/api/registered-projects/personal';

async function call(method: 'GET' | 'POST', path: string, body?: unknown, origin = 'http://localhost:3011') {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method,
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(projectPersonalRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const payload = response.body as unknown as { body: Uint8Array };
  return { status: response.status, body: JSON.parse(new TextDecoder().decode(payload.body)) as unknown };
}
const star = (key: unknown, starred: unknown) => call('POST', `${PERSONAL}/star`, { key, starred });

beforeEach(() => {
  auth.credential = ROOT;
  _resetOpenProjectsForTests();
  writeFileSync(PROJECTS_CONFIG_FILE, 'projects:\n  alpha:\n    name: Alpha\n    path: /p/alpha\n  beta:\n    name: Beta\n    path: /p/beta\n');
  listProjectPersonal();
  getOverdeckDatabase().exec('DELETE FROM project_personal');
});
afterEach(() => { vi.useRealTimers(); });
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('the star route', () => {
  it('stars and unstars for a dashboard session, a paired device and a paired phone', async () => {
    for (const credential of PEOPLE) {
      auth.credential = credential;
      expect(await star('beta', true), credential.kind).toEqual({ status: 200, body: { stars: ['beta'], lastUsed: {}, open: [] } });
      expect(await star('beta', false), credential.kind).toEqual({ status: 200, body: { stars: [], lastUsed: {}, open: [] } });
    }
  });

  it('answers 403 to every other credential and stores nothing', async () => {
    for (const credential of OTHERS) {
      auth.credential = credential;
      expect(await star('beta', true), JSON.stringify(credential)).toEqual({ status: 403, body: { error: 'Only a person can do this' } });
    }
    expect(listProjectPersonal()).toEqual([]);
  });

  it('refuses a foreign origin, a wrong body and an unknown project', async () => {
    expect((await call('POST', `${PERSONAL}/star`, { key: 'beta', starred: true }, 'https://evil.example')).status).toBe(403);
    for (const body of ['', 'null', '[]', 'not json', { key: 'beta' }, { key: 1, starred: true }, { key: 'beta', starred: 'yes' }]) {
      expect((await call('POST', `${PERSONAL}/star`, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await star('gone', true)).toEqual({ status: 404, body: { error: 'Project not found' } });
    expect(listProjectPersonal()).toEqual([]);
  });
});

describe('GET /api/registered-projects/personal', () => {
  it('keeps the star after a display rename and never writes it to projects.yaml', async () => {
    await star('alpha', true);
    writeFileSync(PROJECTS_CONFIG_FILE, readFileSync(PROJECTS_CONFIG_FILE, 'utf-8').replace('name: Alpha', 'name: Renamed'));
    expect(await call('GET', PERSONAL)).toEqual({ status: 200, body: { stars: ['alpha'], lastUsed: {}, open: [] } });
    expect(readFileSync(PROJECTS_CONFIG_FILE, 'utf-8')).not.toMatch(/star|used/i);
  });

  it('hides a removed project and shows its star again when it is added back', async () => {
    await star('beta', true);
    const both = readFileSync(PROJECTS_CONFIG_FILE, 'utf-8');
    writeFileSync(PROJECTS_CONFIG_FILE, 'projects:\n  alpha:\n    name: Alpha\n    path: /p/alpha\n');
    expect((await call('GET', PERSONAL)).body).toEqual({ stars: [], lastUsed: {}, open: [] });
    writeFileSync(PROJECTS_CONFIG_FILE, both);
    expect((await call('GET', PERSONAL)).body).toEqual({ stars: ['beta'], lastUsed: {}, open: [] });
  });

  it('is a state read, and a star needs approve', () => {
    expect(requiredScopeFor('GET', PERSONAL)).toBe('read:state');
    expect(requiredScopeFor('POST', `${PERSONAL}/star`)).toBe('approve');
  });
});

describe('the open route', () => {
  const T = 1_800_000_000_000;
  const open = (page: string, seq: number, projects: string[], used: string[] = []) => call('POST', `${PERSONAL}/open`, { page, seq, projects, used });
  const read = async () => (await call('GET', PERSONAL)).body;
  beforeEach(() => { vi.useFakeTimers({ now: T, toFake: ['Date'] }); });

  it('lists the projects of two pages, and drops one that hides and one that falls silent', async () => {
    await open('tab-1', 1, ['alpha']);
    expect((await open('tab-2', 1, ['beta'])).body).toEqual({ stars: [], lastUsed: {}, open: ['alpha', 'beta'] });
    await open('tab-2', 2, []);
    expect(await read()).toMatchObject({ open: ['alpha'] });
    vi.setSystemTime(T + 90_000);
    expect(await read()).toMatchObject({ open: [] });
  });

  it('stamps a use with server time and moves it forward ten minutes later; opening alone is no use', async () => {
    expect((await open('tab-1', 1, ['alpha'])).body).toMatchObject({ lastUsed: {} });
    vi.setSystemTime(T + 2_000);
    expect((await open('tab-1', 2, ['alpha'], ['alpha'])).body).toMatchObject({ lastUsed: { alpha: T + 2_000 } });
    vi.setSystemTime(T + 600_000);
    await open('tab-1', 3, ['alpha'], ['alpha']);
    expect(await read()).toMatchObject({ lastUsed: { alpha: T + 600_000 } });
  });

  it('ignores a late note, its use included, and a project that is not registered', async () => {
    await open('tab-1', 5, []);
    expect((await open('tab-1', 4, ['alpha'], ['alpha'])).body).toEqual({ stars: [], lastUsed: {}, open: [] });
    expect((await open('tab-1', 6, ['alpha', 'gone'], ['gone'])).body).toEqual({ stars: [], lastUsed: {}, open: ['alpha'] });
    expect(listProjectPersonal()).toEqual([]);
  });

  it('passes on which of the opened projects a person used, registered ones only (PAN-7681)', async () => {
    const opened = vi.fn();
    onProjectOpened(opened);
    await open('tab-1', 1, ['alpha', 'beta', 'gone'], ['beta', 'gone']);
    expect(opened.mock.calls).toEqual([['alpha', false], ['beta', true]]);
  });

  it('answers 403 to every credential that is not a person\'s', async () => {
    for (const credential of OTHERS) {
      auth.credential = credential;
      expect((await open('tab-1', 1, ['alpha'], ['alpha'])).status, JSON.stringify(credential)).toBe(403);
    }
    auth.credential = ROOT;
    expect(await read()).toEqual({ stars: [], lastUsed: {}, open: [] });
    for (const credential of PEOPLE) {
      auth.credential = credential;
      expect((await open(credential.kind, 1, ['alpha'])).status, credential.kind).toBe(200);
    }
    expect(requiredScopeFor('POST', `${PERSONAL}/open`)).toBe('approve');
  });

  it('answers 400 to a wrong note', async () => {
    const good = { page: 'tab-1', seq: 0, projects: ['alpha'], used: ['alpha'] };
    expect((await call('POST', `${PERSONAL}/open`, good)).status).toBe(200);
    for (const wrong of [
      { page: '' }, { page: 'x'.repeat(65) }, { page: 1 }, { seq: -1 }, { seq: 1.5 }, { seq: '1' }, { projects: 'alpha' }, { projects: [1] },
      { projects: Array.from({ length: 21 }, (_, i) => `p${i}`), used: [] }, { used: ['beta'] }, { used: undefined },
    ]) {
      expect((await call('POST', `${PERSONAL}/open`, { ...good, seq: 1, ...wrong })).status, JSON.stringify(wrong)).toBe(400);
    }
  });

  it('causes no GitHub read: the state reader is not woken, no page counts as opened and nothing is fetched', async () => {
    const reader = { pageOpened: vi.fn() };
    const stop = onPageOpened(() => reader.pageOpened()); // as github-state-service.ts wires it
    const fetched = vi.spyOn(globalThis, 'fetch');
    await star('alpha', true);
    await open('tab-1', 1, ['alpha'], ['alpha']);
    await read();
    stop();
    expect(reader.pageOpened).not.toHaveBeenCalled();
    expect(isPageOpen()).toBe(false);
    expect(fetched).not.toHaveBeenCalled();
    fetched.mockRestore();
  });
});
