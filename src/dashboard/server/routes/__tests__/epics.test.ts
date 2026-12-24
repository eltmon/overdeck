import { describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import type { EpicReadResponse } from '@overdeck/contracts';

import { requiredScopeFor } from '../../route-scopes.js';
import { createEpicReader, type EpicReadResult } from '../../services/epic-read.js';
import type { DashboardCredential } from '../dashboard-auth.js';
import { createEpicsRouteLayer, type EpicsRouteDeps } from '../epics.js';

const CREDENTIAL_HEADER = 'x-test-credential';
const operator: DashboardCredential = { kind: 'internal-token' };
const isolated: DashboardCredential = { kind: 'token', tokenId: 't1', scopes: ['read:state'], agentId: 'agent-1', agentKind: 'agent', role: 'work' };

const epic: EpicReadResponse = {
  key: 'ABC-1', tracker: 'jira', title: 'The epic', url: 'https://jira.test/browse/ABC-1', trackerStatus: 'To Do', finished: false,
  children: [], childrenTruncated: false,
  counts: { total: 0, byState: { unknown: 0, finished: 0, blocked: 0, 'needs-you': 0, 'in-progress': 0, 'merged-not-finished': 0, 'not-started': 0 } },
  needed: { total: 0, byState: { unknown: 0, finished: 0, blocked: 0, 'needs-you': 0, 'in-progress': 0, 'merged-not-finished': 0, 'not-started': 0 } },
  signal: { name: 'in-progress', count: 0 }, kept: { id: 1 }, attached: [],
  foundCount: 0, prSearch: { state: 'done', done: 0, total: 0, errors: [], unsupportedKeys: [] },
  readAt: '2026-12-24T10:00:00.000Z', stale: false,
};

const call = (readEpic: EpicsRouteDeps['readEpic'], path: string, credential?: DashboardCredential) => callWith({ readEpic }, path, credential);

async function callWith(over: Partial<EpicsRouteDeps>, path: string, credential: DashboardCredential = operator, init: { method?: string; body?: string } = {}) {
  const deps: EpicsRouteDeps = {
    credential: (request) => JSON.parse(request.headers[CREDENTIAL_HEADER] as string) as DashboardCredential,
    readEpic: async () => { throw new Error('not expected'); },
    listEpics: () => { throw new Error('not expected'); },
    validateOrigin: () => ({ ok: true }),
    commands: {} as EpicsRouteDeps['commands'],
    ...over,
  };
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { ...init, headers: { [CREDENTIAL_HEADER]: JSON.stringify(credential) } }));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(createEpicsRouteLayer(deps)), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
      ),
    ),
  );
  const { body } = response.body as { body: Uint8Array };
  return { status: response.status, body: JSON.parse(new TextDecoder().decode(body)) as unknown };
}

const answering = (result: EpicReadResult) => vi.fn(async (_key: string, _options?: { refresh?: boolean }) => result);

describe('GET /api/epics (PAN-7138)', () => {
  it('answers the kept epics', async () => {
    expect(await callWith({ listEpics: () => ({ epics: [] }) }, '/api/epics')).toEqual({ status: 200, body: { epics: [] } });
    expect(requiredScopeFor('GET', '/api/epics')).toBe('read:state');
  });

  it('refuses an isolated agent token with 403 and never lists', async () => {
    const listEpics = vi.fn();
    expect(await callWith({ listEpics }, '/api/epics', isolated)).toEqual({ status: 403, body: { error: 'an isolated agent cannot read an epic' } });
    expect(listEpics).not.toHaveBeenCalled();
  });
});

describe('GET /api/epics/:key (PAN-7137)', () => {
  it('answers 200 with the reader\'s epic', async () => {
    const readEpic = answering({ ok: true, epic });

    expect(await call(readEpic, '/api/epics/abc-1')).toEqual({ status: 200, body: epic });
    expect(readEpic).toHaveBeenCalledWith('abc-1', { refresh: false });
  });

  it('passes refresh only for ?refresh=1', async () => {
    const readEpic = answering({ ok: true, epic });

    for (const query of ['?refresh=1', '?refresh=0', '?refresh=true', '?refresh=']) await call(readEpic, `/api/epics/ABC-1${query}`);

    expect(readEpic.mock.calls.map(([, options]) => options?.refresh)).toEqual([true, false, false, false]);
  });

  it('refuses an isolated agent token with 403 and never reads', async () => {
    const readEpic = answering({ ok: true, epic });

    expect(await call(readEpic, '/api/epics/ABC-1', isolated)).toEqual({ status: 403, body: { error: 'an isolated agent cannot read an epic' } });
    expect(readEpic).not.toHaveBeenCalled();
  });

  it('answers the reader\'s 404, and its 502 with the last good answer', async () => {
    const missing = { error: 'Jira has no ticket ABC-1' };
    expect(await call(answering({ ok: false, status: 404, body: missing }), '/api/epics/ABC-1')).toEqual({ status: 404, body: missing });

    const down = { error: 'Jira is down', lastGood: { ...epic, stale: true, staleReason: 'Jira is down' } };
    expect(await call(answering({ ok: false, status: 502, body: down }), '/api/epics/ABC-1')).toEqual({ status: 502, body: down });
  });

  it('answers 400 for a malformed key, through the real reader', async () => {
    const { read } = createEpicReader({ listProjects: async () => [] });

    for (const key of ['ABC', '123', 'ABC-12a']) {
      expect(await call(read, `/api/epics/${key}`)).toEqual({ status: 400, body: { error: 'Invalid ticket key' } });
    }
  });

  it('requires read:state', () => {
    expect(requiredScopeFor('GET', '/api/epics/ABC-1')).toBe('read:state');
  });
});

describe('writes under /api/epics/:key (PAN-7138)', () => {
  const routes = [
    ['POST', '/api/epics/abc-1/items', 'add', ['abc-1', { kind: 'kept' }]],
    ['POST', '/api/epics/abc-1/items/7/deployed', 'confirmDeployed', ['abc-1', '7', { kind: 'kept' }]],
    ['DELETE', '/api/epics/abc-1/items/7', 'remove', ['abc-1', '7']],
    ['POST', '/api/epics/abc-1/answers', 'answer', ['abc-1', { kind: 'kept' }]],
  ] as const;

  it.each(routes)('%s %s runs its command and answers its result', async (method, path, name, args) => {
    const command = vi.fn(async () => ({ status: 201, body: { created: true } }));
    const init = { method, ...(method === 'POST' ? { body: '{"kind":"kept"}' } : {}) };
    expect(await callWith({ commands: { [name]: command } as unknown as EpicsRouteDeps['commands'] }, path, operator, init)).toEqual({ status: 201, body: { created: true } });
    expect(command).toHaveBeenCalledWith(...args);
    expect(requiredScopeFor(method, path)).toBe('operate');
  });

  it.each(routes)('%s %s refuses a foreign origin and an isolated agent before anything runs', async (method, path, name) => {
    const command = vi.fn();
    const commands = { [name]: command } as unknown as EpicsRouteDeps['commands'];
    expect(await callWith({ commands, validateOrigin: () => ({ ok: false, error: 'Invalid origin' }) }, path, operator, { method })).toEqual({ status: 403, body: { error: 'Invalid origin' } });
    expect(await callWith({ commands }, path, isolated, { method })).toEqual({ status: 403, body: { error: 'an isolated agent cannot change an epic' } });
    expect(command).not.toHaveBeenCalled();
  });

  it.each(['[]', 'null', '7', '{'])('answers 400 for the body %s', async (body) => {
    expect(await callWith({}, '/api/epics/ABC-1/items', operator, { method: 'POST', body })).toMatchObject({ status: 400, body: { code: 'invalid-body' } });
  });

  it('takes an empty body on deployed as "it is deployed"', async () => {
    const confirmDeployed = vi.fn(async () => ({ status: 200, body: {} }));
    await callWith({ commands: { confirmDeployed } as unknown as EpicsRouteDeps['commands'] }, '/api/epics/ABC-1/items/7/deployed', operator, { method: 'POST' });
    expect(confirmDeployed).toHaveBeenCalledWith('ABC-1', '7', {});
  });
});
