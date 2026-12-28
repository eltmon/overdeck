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

const checks = vi.hoisted(() => ({
  lookAtSleep: vi.fn(async (): Promise<void> => undefined),
  refreshProject: vi.fn(async (_key: string): Promise<null> => null),
  resetProjectLook: vi.fn(),
  factAt: null as number | null,
}));
vi.mock('../../services/project-sleep.js', () => ({ lookAtSleep: checks.lookAtSleep }));
vi.mock('../../services/project-refresh.js', () => ({ refreshProject: checks.refreshProject }));
vi.mock('../../services/project-freshness.js', () => ({
  resetProjectLook: checks.resetProjectLook,
  readProjectFreshness: async () => ({ asOf: 0, projects: [{ key: 'alpha', facts: { issues: { at: checks.factAt, failure: null } } }] }),
}));

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { listProjectFilters, listProjectPersonal, listProjectTags } = await import('../../../../lib/overdeck/project-personal.js');
const { PROJECTS_CONFIG_FILE } = await import('../../../../lib/projects.js');
const { NOTHING_RESTS, setResting } = await import('../../../../lib/projects/resting.js');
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
const EMPTY = { stars: [], lastUsed: {}, open: [], asleep: {}, tags: {}, filters: [] };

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
  for (const table of ['project_personal', 'project_tags', 'project_filters']) getOverdeckDatabase().exec(`DELETE FROM ${table}`);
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
      expect(await star('beta', true), credential.kind).toEqual({ status: 200, body: { ...EMPTY, stars: ['beta'] } });
      expect(await star('beta', false), credential.kind).toEqual({ status: 200, body: EMPTY });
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

describe('the change route and the saved filters (PAN-7684)', () => {
  const change = (keys: unknown, what: unknown) => call('POST', `${PERSONAL}/change`, { keys, change: what });
  const filters = (body: unknown) => call('POST', `${PERSONAL}/filters`, body);
  const FILTER = { name: 'Shops', condition: 'needs-me', tags: ['Payments'], text: '' };

  it('one bad key does not stop the others', async () => {
    const answer = await change(['alpha', 'gone', 7, 'beta', 'alpha'], { kind: 'tag', tag: ' Payments ' });
    expect(answer).toEqual({ status: 200, body: { ...EMPTY, tags: { alpha: ['Payments'], beta: ['Payments'] }, changed: ['alpha', 'beta'] } });
    expect(Object.fromEntries(listProjectTags())).toEqual({ alpha: ['Payments'], beta: ['Payments'] });
  });

  it('puts to sleep and wakes, and names only what changed', async () => {
    await change(['alpha'], { kind: 'sleep' });
    expect((await change(['alpha', 'beta'], { kind: 'sleep' })).body).toMatchObject({
      asleep: { alpha: expect.any(Number), beta: expect.any(Number) }, changed: ['beta'],
    });
    expect((await change(['beta'], { kind: 'wake' })).body).toMatchObject({ asleep: { alpha: expect.any(Number) }, changed: ['beta'] });
    expect((await change(['beta'], { kind: 'wake' })).body).toMatchObject({ changed: [] });
  });

  it('looks at the sleepers before it answers, for sleep and wake only', async () => {
    checks.lookAtSleep.mockClear();
    checks.resetProjectLook.mockClear();
    await change(['alpha'], { kind: 'star' });
    expect(checks.lookAtSleep).not.toHaveBeenCalled();
    await change(['alpha'], { kind: 'sleep' });
    await change(['alpha'], { kind: 'wake' });
    expect([checks.lookAtSleep.mock.calls.length, checks.resetProjectLook.mock.calls.length]).toEqual([2, 2]);
  });

  it('an agent\'s token cannot change projects', async () => {
    for (const credential of OTHERS) {
      auth.credential = credential;
      expect((await change(['alpha'], { kind: 'sleep' })).status, JSON.stringify(credential)).toBe(403);
      expect((await change(['alpha'], { kind: 'tag', tag: 'x' })).status, JSON.stringify(credential)).toBe(403);
      expect((await filters({ save: FILTER })).status, JSON.stringify(credential)).toBe(403);
    }
    expect([listProjectPersonal(), listProjectTags().size, listProjectFilters()]).toEqual([[], 0, []]);
    for (const credential of PEOPLE) {
      auth.credential = credential;
      expect((await change(['alpha'], { kind: 'star' })).status, credential.kind).toBe(200);
    }
    for (const path of ['change', 'filters']) expect(requiredScopeFor('POST', `${PERSONAL}/${path}`)).toBe('approve');
  });

  it('answers 400 to a wrong change and when no key is registered', async () => {
    for (const what of [null, 'sleep', { kind: 'close' }, { kind: 'tag' }, { kind: 'tag', tag: 'a,b' }, { kind: 'untag', tag: ' ' }]) {
      expect((await change(['alpha'], what)).status, JSON.stringify(what)).toBe(400);
    }
    for (const keys of [undefined, 'alpha', [], ['gone'], Array.from({ length: 1001 }, () => 'alpha')]) {
      expect((await change(keys, { kind: 'sleep' })).status).toBe(400);
    }
    expect(listProjectPersonal()).toEqual([]);
  });

  it('saves, replaces and removes a filter, and says what to do when there are 50', async () => {
    const saved = (await filters({ save: { ...FILTER, name: ' Shops ' } })).body as { filters: { id: string }[] };
    expect(saved.filters).toEqual([{ id: expect.any(String), ...FILTER }]);
    expect((await filters({ save: { ...FILTER, condition: null, text: 'bank' } })).body)
      .toMatchObject({ filters: [{ id: saved.filters[0]!.id, ...FILTER, condition: null, text: 'bank' }] });
    for (const wrong of [
      { name: ' ' }, { name: 'x'.repeat(61) }, { condition: 'closed' }, { condition: undefined }, { tags: ['a,b'] }, { tags: 'a' }, { text: 1 },
    ]) {
      expect((await filters({ save: { ...FILTER, ...wrong } })).status, JSON.stringify(wrong)).toBe(400);
    }
    for (const body of [{}, { remove: 7 }, { save: FILTER, remove: 'x' }]) expect((await filters(body)).status).toBe(400);
    for (let i = 1; i < 50; i += 1) await filters({ save: { ...FILTER, name: `f${i}` } });
    expect(await filters({ save: { ...FILTER, name: 'one more' } })).toEqual({ status: 400, body: { error: 'Remove a saved filter first' } });
    expect(((await filters({ remove: saved.filters[0]!.id })).body as { filters: unknown[] }).filters).toHaveLength(49);
  });
});

describe('GET /api/registered-projects/personal', () => {
  it('keeps the star after a display rename and never writes it to projects.yaml', async () => {
    await star('alpha', true);
    writeFileSync(PROJECTS_CONFIG_FILE, readFileSync(PROJECTS_CONFIG_FILE, 'utf-8').replace('name: Alpha', 'name: Renamed'));
    expect(await call('GET', PERSONAL)).toEqual({ status: 200, body: { ...EMPTY, stars: ['alpha'] } });
    expect(readFileSync(PROJECTS_CONFIG_FILE, 'utf-8')).not.toMatch(/star|used/i);
  });

  it('hides a removed project and shows its star again when it is added back', async () => {
    await star('beta', true);
    const both = readFileSync(PROJECTS_CONFIG_FILE, 'utf-8');
    writeFileSync(PROJECTS_CONFIG_FILE, 'projects:\n  alpha:\n    name: Alpha\n    path: /p/alpha\n');
    expect((await call('GET', PERSONAL)).body).toEqual(EMPTY);
    writeFileSync(PROJECTS_CONFIG_FILE, both);
    expect((await call('GET', PERSONAL)).body).toEqual({ ...EMPTY, stars: ['beta'] });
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
    expect((await open('tab-2', 1, ['beta'])).body).toEqual({ ...EMPTY, open: ['alpha', 'beta'] });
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
    expect((await open('tab-1', 4, ['alpha'], ['alpha'])).body).toEqual(EMPTY);
    expect((await open('tab-1', 6, ['alpha', 'gone'], ['gone'])).body).toEqual({ ...EMPTY, open: ['alpha'] });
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
    expect(await read()).toEqual(EMPTY);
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

  it('opening checks once, and only a project that rested (PAN-7684)', async () => {
    const rest = () => setResting({ projects: ['alpha'], repositories: [], linear: false }, 60_000);
    // As the real look does: the page shows it, so it is awake.
    checks.lookAtSleep.mockClear().mockImplementation(async () => setResting(NOTHING_RESTS, 60_000));
    checks.refreshProject.mockClear();
    rest();
    expect((await open('tab-1', 1, ['alpha', 'beta'])).body).toMatchObject({ open: ['alpha', 'beta'], asleep: {} });
    expect(checks.refreshProject.mock.calls).toEqual([['alpha']]);
    await open('tab-1', 2, ['alpha', 'beta'], ['alpha']);
    expect([checks.lookAtSleep.mock.calls.length, checks.refreshProject.mock.calls.length]).toEqual([1, 1]);

    rest();
    checks.factAt = T - 30_000;
    await open('tab-1', 3, ['alpha']);
    expect(checks.refreshProject).toHaveBeenCalledTimes(1);
    rest();
    checks.factAt = T - 61_000;
    await open('tab-1', 4, ['alpha']);
    expect(checks.refreshProject).toHaveBeenCalledTimes(2);
    // A late note opens nothing.
    rest();
    await open('tab-1', 4, ['alpha']);
    expect(checks.refreshProject).toHaveBeenCalledTimes(2);
    setResting(NOTHING_RESTS, 0);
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
