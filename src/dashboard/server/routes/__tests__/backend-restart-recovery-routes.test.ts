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
  answerBackendRestartRecovery: vi.fn(),
  wakeNeedsYouWatch: vi.fn(),
  validateOrigin: vi.fn(),
}));

vi.mock('../../services/needs-you-state.js', () => ({ wakeNeedsYouWatch: mocks.wakeNeedsYouWatch }));
vi.mock('../../services/backend-restart-recovery.js', () => ({
  answerBackendRestartRecovery: mocks.answerBackendRestartRecovery,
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
  mocks.answerBackendRestartRecovery.mockReturnValue(true);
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

describe('POST /api/backend-restart-recovery/later (PAN-7512)', () => {
  const later = '/api/backend-restart-recovery/later';

  it('records the named answer, answers 200 and wakes the Needs-you watch', async () => {
    const res = await post(later, JSON.stringify({ conversations: ['a'], agents: ['agent-pan-1'] }));
    expect(res).toEqual({ status: 200, json: { answered: true } });
    expect(mocks.answerBackendRestartRecovery).toHaveBeenCalledWith({ conversations: ['a'], agents: ['agent-pan-1'] });
    expect(mocks.wakeNeedsYouWatch).toHaveBeenCalledWith('backendRestart');
  });

  it('answers false without an offer and wakes nothing', async () => {
    mocks.answerBackendRestartRecovery.mockReturnValue(false);
    expect(await post(later)).toEqual({ status: 200, json: { answered: false } });
    expect(mocks.answerBackendRestartRecovery).toHaveBeenCalledWith(undefined);
    expect(mocks.wakeNeedsYouWatch).not.toHaveBeenCalled();
  });

  it('answers 400 invalid-selection for a malformed body', async () => {
    const res = await post(later, '{"agents":"x"}');
    expect(res.status).toBe(400);
    expect(res.json).toMatchObject({ code: 'invalid-selection' });
    expect(mocks.answerBackendRestartRecovery).not.toHaveBeenCalled();
  });

  it('refuses a request from an untrusted origin', async () => {
    mocks.validateOrigin.mockReturnValue({ ok: false, error: 'bad origin' });
    expect((await post(later)).status).toBe(403);
    expect(mocks.answerBackendRestartRecovery).not.toHaveBeenCalled();
  });

  it('requires the operate scope', () => {
    expect(requiredScopeFor('POST', later)).toBe('operate');
  });
});

describe('a changed offer wakes the Needs-you watch (PAN-7512)', () => {
  it('after a started resume-all and after dismiss, not after a refused start', async () => {
    mocks.startBackendRestartResumeAll.mockResolvedValueOnce({ started: false, reason: 'running' });
    await post('/api/backend-restart-recovery/resume-all');
    expect(mocks.wakeNeedsYouWatch).not.toHaveBeenCalled();
    await post('/api/backend-restart-recovery/resume-all');
    await post('/api/backend-restart-recovery/dismiss');
    expect(mocks.wakeNeedsYouWatch.mock.calls).toEqual([['backendRestart'], ['backendRestart']]);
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
