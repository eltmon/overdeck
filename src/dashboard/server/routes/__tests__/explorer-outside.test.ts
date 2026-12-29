/** PAN-7858 WI-3: only a person gives, lists and removes permissions; real files, a real overdeck.db and a fake credential. */
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { outsideRootId, type OutsideFileState } from '@overdeck/contracts';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DashboardCredential } from '../dashboard-auth.js';

// The path helpers read OVERDECK_HOME when they load.
const TEST_HOME = realpathSync(mkdtempSync(join(tmpdir(), 'pan-7858-route-')));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

const auth = vi.hoisted(() => ({ credential: null as unknown, real: false }));
vi.mock('../dashboard-auth.js', async (importOriginal) => {
  const { jsonResponse } = await import('../../http-helpers.js');
  const actual = await importOriginal<typeof import('../dashboard-auth.js')>();
  type Guard = typeof actual.rejectUnsafeDashboardMutationRequest;
  const signedIn = () => (auth.credential ? null : jsonResponse({ error: 'unauthorized' }, { status: 401 }));
  return {
    ...actual,
    resolveRequestCredential: (request: Parameters<Guard>[0]) => (auth.real ? actual.resolveRequestCredential(request) : auth.credential),
    rejectUnauthorizedDashboardRequest: (request: Parameters<Guard>[0]) => (auth.real ? actual.rejectUnauthorizedDashboardRequest(request) : signedIn()),
    rejectUnsafeDashboardMutationRequest: ((request, options) => (auth.real ? actual.rejectUnsafeDashboardMutationRequest(request, options) : signedIn())) as Guard,
  };
});

const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { listOutsideFolders, removeOutsideFolder } = await import('../../../../lib/overdeck/outside-folders.js');
const { PROJECTS_CONFIG_FILE } = await import('../../../../lib/projects.js');
const { PHONE_TOKEN_SCOPES } = await import('../../../../lib/access-tokens.js');
const { _resetInternalTokenCacheForTests } = await import('../../../../lib/internal-token.js');
const { _resetDashboardSessionTokenForTests, DASHBOARD_CSRF_HEADER, dashboardCsrfToken, dashboardSessionCookieHeader } = await import('../dashboard-auth.js');
const { requiredScopeFor } = await import('../../route-scopes.js');
const { describeOutsideFile, openOutsideFile } = await import('../../services/outside-files.js');
const { explorerOutsideRouteLayer } = await import('../explorer-outside.js');

const ROOT: DashboardCredential = { kind: 'root-session' };
const DEVICE: DashboardCredential = { kind: 'device', deviceId: 'd1', scopes: ['admin'] };
const OTHERS = [
  { kind: 'internal-token' },
  { kind: 'token', tokenId: 'cli', scopes: ['admin'] },
  { kind: 'token', tokenId: 't1', scopes: ['admin'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' },
  { kind: 'token', tokenId: 't2', scopes: ['admin'], agentId: 'conv-lead', agentKind: 'conversation' },
  { kind: 'machine', tokenId: 'm1', environmentId: 'e', scopes: ['admin'], actor: 'operator', access: 'operator' },
  { kind: 'connector', tokenId: 'c1', clientId: 'c', connectorKey: 'k', scopes: ['admin'] },
  { kind: 'member', tokenId: 'u1', userId: 'u', orgId: 'o', login: 'l', scopes: ['admin'] },
] as unknown as DashboardCredential[];

const OUTSIDE = '/api/explorer/outside';
const FOLDERS = `${OUTSIDE}/folders`;
let dir: string;
let file: string;

async function call(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, headers: Record<string, string> = {}) {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(explorerOutsideRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const payload = response.body as unknown as { body: Uint8Array };
  return { status: response.status, body: JSON.parse(new TextDecoder().decode(payload.body)) as Record<string, unknown> };
}

async function look(path = file): Promise<OutsideFileState> {
  return (await call('GET', `${OUTSIDE}?path=${encodeURIComponent(path)}`)).body as unknown as OutsideFileState;
}

beforeEach(() => {
  auth.credential = ROOT;
  auth.real = false;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'pan-7858-files-')));
  file = join(dir, 'a.md');
  writeFileSync(file, 'text');
  mkdirSync(join(TEST_HOME, 'demo'), { recursive: true });
  writeFileSync(PROJECTS_CONFIG_FILE, `projects:\n  demo:\n    name: Demo\n    path: ${join(TEST_HOME, 'demo')}\n`);
  for (const { path } of listOutsideFolders()) removeOutsideFolder(path);
  return () => rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('who may change a permission', () => {
  it('refuses every credential that is not a person\'s and stores nothing', async () => {
    const { identity } = await look();
    for (const credential of OTHERS) {
      auth.credential = credential;
      const label = JSON.stringify(credential);
      for (const answer of [
        await call('POST', `${OUTSIDE}/open`, { path: file, identity }),
        await call('POST', FOLDERS, { path: file, folder: dir }),
        await call('DELETE', `${FOLDERS}?path=${encodeURIComponent(dir)}`),
      ]) expect(answer, label).toMatchObject({ status: 403, body: { error: 'person-only' } });
      expect(await look(), label).toMatchObject({ state: 'ask', mayAllow: false });
    }
    expect(listOutsideFolders()).toEqual([]);
  });

  it('takes a dashboard session and a paired device, and needs the admin scope, which a phone app does not hold', async () => {
    for (const credential of [ROOT, DEVICE]) {
      auth.credential = credential;
      const shown = await look();
      expect(shown, credential.kind).toMatchObject({ state: 'ask', mayAllow: true });
      expect(await call('POST', FOLDERS, { path: file, folder: dir }), credential.kind).toMatchObject({ status: 200, body: { state: 'allowed', mayAllow: true } });
      expect(await call('DELETE', `${FOLDERS}?path=${encodeURIComponent(dir)}`), credential.kind).toEqual({ status: 200, body: { folders: [] } });
    }
    for (const [method, path] of [['GET', OUTSIDE], ['POST', `${OUTSIDE}/open`], ['GET', FOLDERS], ['POST', FOLDERS], ['DELETE', FOLDERS]] as const) {
      expect(requiredScopeFor(method, path), `${method} ${path}`).toBe('admin');
    }
    expect(PHONE_TOKEN_SCOPES).not.toContain('admin');
  });

  it('refuses a dashboard session without the CSRF token or from a foreign origin', async () => {
    auth.real = true;
    vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'outside-route-test');
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    const cookie = dashboardSessionCookieHeader().split(';')[0]!;
    const csrf = { [DASHBOARD_CSRF_HEADER]: dashboardCsrfToken() };
    const body = { path: file, folder: dir };
    expect(await call('POST', FOLDERS, body, { cookie })).toMatchObject({ status: 403, body: { error: 'Invalid CSRF token' } });
    expect((await call('POST', FOLDERS, body, { cookie, ...csrf, origin: 'https://evil.example' })).status).toBe(403);
    expect(listOutsideFolders()).toEqual([]);
    expect(await call('POST', FOLDERS, body, { cookie, ...csrf })).toMatchObject({ status: 200, body: { state: 'allowed' } });
  });

  it('never gives a permission for a GET, and answers nobody without a credential', async () => {
    const { identity } = await look();
    const extra = `&identity=${identity}&folder=${encodeURIComponent(dir)}&open=1&allow=true`;
    expect((await call('GET', `${OUTSIDE}?path=${encodeURIComponent(file)}${extra}`)).body).toMatchObject({ state: 'ask' });
    await call('GET', `${FOLDERS}?path=${encodeURIComponent(file)}${extra}`);
    expect(await look()).toMatchObject({ state: 'ask' });
    auth.credential = null;
    expect((await call('GET', `${OUTSIDE}?path=${encodeURIComponent(file)}`)).status).toBe(401);
    expect((await call('GET', FOLDERS)).status).toBe(401);
    expect(listOutsideFolders()).toEqual([]);
  });
});

describe('the permission routes', () => {
  it('allow one file with the identity that the page showed', async () => {
    const shown = await look();
    expect(await call('POST', `${OUTSIDE}/open`, { path: shown.path, identity: shown.identity })).toMatchObject({ status: 200, body: { state: 'allowed' } });
    expect(await look()).toMatchObject({ state: 'allowed' });
  });

  it('answer 409 with the new state when the file was replaced or the folder is another one', async () => {
    const shown = await look();
    writeFileSync(join(dir, 'new.md'), 'other');
    renameSync(join(dir, 'new.md'), file);
    const answer = await call('POST', `${OUTSIDE}/open`, { path: file, identity: shown.identity });
    expect(answer).toMatchObject({ status: 409, body: { error: 'changed', state: { state: 'ask', path: file, mayAllow: true } } });
    expect((answer.body['state'] as OutsideFileState).identity).not.toBe(shown.identity);
    expect(await call('POST', FOLDERS, { path: file, folder: tmpdir() })).toMatchObject({ status: 409, body: { error: 'changed' } });
    expect((await describeOutsideFile(file)).state).toBe('ask');
  });

  it('list and remove the allowed folders', async () => {
    await call('POST', FOLDERS, { path: file, folder: dir });
    expect((await call('GET', FOLDERS)).body).toEqual({ folders: [{ path: dir, allowedAt: expect.any(Number) }] });
    await (await openOutsideFile(file)).handle.close();
    await call('DELETE', `${FOLDERS}?path=${encodeURIComponent(dir)}`);
    await expect(openOutsideFile(file)).rejects.toMatchObject({ reason: 'not-allowed' });
    expect(await look()).toMatchObject({ state: 'ask' });
  });

  it('refuse a wrong body and a missing path', async () => {
    for (const body of [null, {}, { path: file }, { path: 1, identity: 'x' }]) expect((await call('POST', `${OUTSIDE}/open`, body)).status).toBe(400);
    expect((await call('POST', FOLDERS, { path: file })).status).toBe(400);
    expect((await call('GET', OUTSIDE)).status).toBe(400);
    expect((await call('DELETE', FOLDERS)).status).toBe(400);
  });
});

describe('a path in a root', () => {
  const inRoot = (root: string, path: string) => call('GET', `${OUTSIDE}?root=${encodeURIComponent(root)}&path=${encodeURIComponent(path)}`);

  it('is joined to the root by the server', async () => {
    writeFileSync(join(TEST_HOME, 'demo', 'in.md'), 'in');
    expect((await inRoot('project:demo', 'in.md')).body).toMatchObject({ place: 'project', path: join(TEST_HOME, 'demo', 'in.md') });
    expect((await inRoot(outsideRootId(dir), 'a.md')).body).toMatchObject({ state: 'ask', path: file });
  });

  it('names the real target of a link, with a folder only for an outside target', async () => {
    const demo = join(TEST_HOME, 'demo');
    mkdirSync(join(TEST_HOME, 'people', 'docs'), { recursive: true });
    vi.stubEnv('HOME', join(TEST_HOME, 'people'));
    writeFileSync(join(TEST_HOME, 'people', 'docs', 'h.md'), 'home');
    symlinkSync(file, join(demo, 'out.md'));
    symlinkSync(join(TEST_HOME, 'people', 'docs', 'h.md'), join(demo, 'home.md'));
    const out = (await inRoot('project:demo', 'out.md')).body;
    const home = (await inRoot('project:demo', 'home.md')).body;
    vi.stubEnv('HOME', TEST_HOME);
    expect(out).toMatchObject({ state: 'ask', place: 'outside', path: file, folder: { path: dir } });
    expect(home).toMatchObject({ state: 'ask', path: join(TEST_HOME, 'people', 'docs', 'h.md') });
    expect(home['folder']).toBeUndefined();
  });

  it('cannot climb out of it, and an unknown root is 404', async () => {
    for (const path of ['../x.md', 'a/../../x.md', '/etc/hosts']) {
      expect(await inRoot('project:demo', path), path).toMatchObject({ status: 400, body: { code: 'PATH_OUTSIDE_ROOT' } });
    }
    expect((await inRoot(outsideRootId(dir), 'sub/a.md')).status).toBe(400);
    expect(await inRoot('project:nope', 'a.md')).toMatchObject({ status: 404, body: { code: 'ROOT_NOT_FOUND' } });
  });
});
