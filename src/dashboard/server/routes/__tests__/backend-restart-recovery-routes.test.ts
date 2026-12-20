/**
 * PAN-5803: the restart-recovery routes' selection body and the stop route.
 * The recovery service and the origin check are mocked.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  startBackendRestartResumeAll: vi.fn(),
  stopBackendRestartResumeAll: vi.fn(),
  dismissBackendRestartRecovery: vi.fn(),
  getBackendRestartRecoverySnapshot: vi.fn(),
  validateOrigin: vi.fn(),
}));

vi.mock('../../services/backend-restart-recovery.js', () => ({
  startBackendRestartResumeAll: mocks.startBackendRestartResumeAll,
  stopBackendRestartResumeAll: mocks.stopBackendRestartResumeAll,
  dismissBackendRestartRecovery: mocks.dismissBackendRestartRecovery,
  getBackendRestartRecoverySnapshot: mocks.getBackendRestartRecoverySnapshot,
}));
vi.mock('../origin-validation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../origin-validation.js')>()),
  validateOrigin: mocks.validateOrigin,
}));

import { backendRestartRecoveryRouteLayer, parseResumeSelection } from '../backend-restart-recovery.js';
import { requiredScopeFor } from '../../route-scopes.js';

async function post(path: string, body?: string) {
  const init: RequestInit = { method: 'POST', headers: { 'content-type': 'application/json' } };
  if (body !== undefined) init.body = body;
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(backendRestartRecoveryRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  const payload = (response as { body: { body?: Uint8Array } }).body;
  const text = payload?.body ? new TextDecoder().decode(payload.body) : '';
  return { status: (response as { status?: number }).status ?? 200, json: text ? JSON.parse(text) : null };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.validateOrigin.mockReturnValue({ ok: true });
  mocks.startBackendRestartResumeAll.mockResolvedValue({ started: true, conversations: 1 });
});

describe('POST /api/backend-restart-recovery/resume-all', () => {
  it('answers 400 invalid-selection for a malformed selection', async () => {
    for (const body of ['{"conversations":"x"}', '{"agents":[1]}', '{"idle":"x"}', '[]', 'not json']) {
      const res = await post('/api/backend-restart-recovery/resume-all', body);
      expect(res.status).toBe(400);
      expect(res.json).toMatchObject({ code: 'invalid-selection' });
    }
    expect(mocks.startBackendRestartResumeAll).not.toHaveBeenCalled();
  });

  it('passes a valid selection to the service and answers 202', async () => {
    const res = await post('/api/backend-restart-recovery/resume-all', JSON.stringify({ conversations: ['a'], agents: ['agent-pan-1'] }));
    expect(res.status).toBe(202);
    expect(mocks.startBackendRestartResumeAll).toHaveBeenCalledWith({ conversations: ['a'], agents: ['agent-pan-1'] });
  });

  it('runs the whole offer without a body', async () => {
    const res = await post('/api/backend-restart-recovery/resume-all');
    expect(res.status).toBe(202);
    expect(mocks.startBackendRestartResumeAll).toHaveBeenCalledWith(undefined);
  });

  it('answers 409 when there is nothing to resume', async () => {
    mocks.startBackendRestartResumeAll.mockResolvedValue({ started: false, reason: 'nothing-to-resume' });
    const res = await post('/api/backend-restart-recovery/resume-all', '{"conversations":[]}');
    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({ code: 'nothing-to-resume' });
  });
});

describe('POST /api/backend-restart-recovery/stop', () => {
  it('answers 200 while a run is in progress and 409 not-running otherwise', async () => {
    mocks.stopBackendRestartResumeAll.mockReturnValueOnce(true).mockReturnValueOnce(false);
    const first = await post('/api/backend-restart-recovery/stop');
    expect(first).toEqual({ status: 200, json: { stopping: true } });
    const second = await post('/api/backend-restart-recovery/stop');
    expect(second.status).toBe(409);
    expect(second.json).toMatchObject({ code: 'not-running' });
  });

  it('refuses a request from an untrusted origin', async () => {
    mocks.validateOrigin.mockReturnValue({ ok: false, error: 'bad origin' });
    expect((await post('/api/backend-restart-recovery/stop')).status).toBe(403);
    expect(mocks.stopBackendRestartResumeAll).not.toHaveBeenCalled();
  });

  it('requires the operate scope', () => {
    expect(requiredScopeFor('POST', '/api/backend-restart-recovery/stop')).toBe('operate');
  });
});

describe('parseResumeSelection', () => {
  it('keeps only the keys the body names', () => {
    expect(parseResumeSelection('')).toBeUndefined();
    expect(parseResumeSelection('{}')).toEqual({});
    expect(parseResumeSelection('{"agents":["x"]}')).toEqual({ agents: ['x'] });
    expect(parseResumeSelection('{"idle":["y"]}')).toEqual({ idle: ['y'] });
    expect(parseResumeSelection('null')).toBeNull();
  });
});
