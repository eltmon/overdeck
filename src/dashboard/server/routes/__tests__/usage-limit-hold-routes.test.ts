/**
 * PAN-5856: the usage-limit hold routes — the snapshot, Resume all and Stop.
 * The hold service and the origin check are mocked.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { UsageLimitHoldSnapshot } from '@overdeck/contracts';

const mocks = vi.hoisted(() => ({
  getUsageLimitHoldSnapshot: vi.fn(),
  startUsageLimitResumeAll: vi.fn(),
  stopUsageLimitResumeAll: vi.fn(),
  validateOrigin: vi.fn(),
}));

vi.mock('../../services/usage-limit-hold.js', () => ({
  getUsageLimitHoldSnapshot: mocks.getUsageLimitHoldSnapshot,
  startUsageLimitResumeAll: mocks.startUsageLimitResumeAll,
  stopUsageLimitResumeAll: mocks.stopUsageLimitResumeAll,
}));
vi.mock('../origin-validation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../origin-validation.js')>()),
  validateOrigin: mocks.validateOrigin,
}));

import { usageLimitHoldRouteLayer } from '../usage-limit-hold.js';
import { requiredScopeFor } from '../../route-scopes.js';

async function call(method: 'GET' | 'POST', path: string) {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { method }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(usageLimitHoldRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  const payload = (response as { body: { body?: Uint8Array } }).body;
  const text = payload?.body ? new TextDecoder().decode(payload.body) : '';
  return { status: (response as { status?: number }).status ?? 200, json: text ? JSON.parse(text) : null };
}

const SNAPSHOT: UsageLimitHoldSnapshot = {
  entries: [{
    id: 'agent-pan-1',
    kind: 'agent',
    session: 'agent-pan-1',
    label: 'PAN-1 work',
    issueId: 'PAN-1',
    role: 'work',
    resumeMode: 'auto',
    window: 'weekly',
    headline: "You've hit your weekly limit · resets Dec 6, 8pm (America/New_York)",
    resetsAt: '2026-12-07T01:00:00.000Z',
    resetsAtText: 'Dec 6, 8pm (America/New_York)',
    resetSource: 'pane-text',
    since: '2026-12-02T21:00:00.000Z',
    state: 'blocked',
    lastError: null,
  }],
  run: null,
  autoResumeEnabled: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.validateOrigin.mockReturnValue({ ok: true });
  mocks.getUsageLimitHoldSnapshot.mockReturnValue(SNAPSHOT);
  mocks.startUsageLimitResumeAll.mockReturnValue({ started: true, count: 1 });
});

describe('GET /api/usage-limit-hold', () => {
  it('returns the snapshot', async () => {
    const res = await call('GET', '/api/usage-limit-hold');
    expect(res.status).toBe(200);
    expect(res.json).toEqual(SNAPSHOT);
  });
});

describe('POST /api/usage-limit-hold/resume-all', () => {
  it('starts an operator run and answers 202 with the count', async () => {
    const res = await call('POST', '/api/usage-limit-hold/resume-all');
    expect(res.status).toBe(202);
    expect(res.json).toEqual({ started: true, count: 1 });
    expect(mocks.startUsageLimitResumeAll).toHaveBeenCalledWith('operator');
  });

  it('answers 409 running while a run is in progress', async () => {
    mocks.startUsageLimitResumeAll.mockReturnValue({ started: false, reason: 'running' });
    const res = await call('POST', '/api/usage-limit-hold/resume-all');
    expect(res.status).toBe(409);
    expect(res.json).toEqual({ error: 'Resume all is already running', code: 'running' });
  });

  it('answers 409 nothing-to-resume when nothing is held', async () => {
    mocks.startUsageLimitResumeAll.mockReturnValue({ started: false, reason: 'nothing-to-resume' });
    const res = await call('POST', '/api/usage-limit-hold/resume-all');
    expect(res.status).toBe(409);
    expect(res.json).toEqual({ error: 'No sessions are stopped on a usage limit', code: 'nothing-to-resume' });
  });

  it('answers 403 on a foreign origin and starts nothing', async () => {
    mocks.validateOrigin.mockReturnValue({ ok: false, error: 'Origin not allowed' });
    const res = await call('POST', '/api/usage-limit-hold/resume-all');
    expect(res.status).toBe(403);
    expect(mocks.startUsageLimitResumeAll).not.toHaveBeenCalled();
  });
});

describe('POST /api/usage-limit-hold/stop', () => {
  it('stops a running run', async () => {
    mocks.stopUsageLimitResumeAll.mockReturnValue(true);
    const res = await call('POST', '/api/usage-limit-hold/stop');
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ stopping: true });
  });

  it('answers 409 not-running when no run runs', async () => {
    mocks.stopUsageLimitResumeAll.mockReturnValue(false);
    const res = await call('POST', '/api/usage-limit-hold/stop');
    expect(res.status).toBe(409);
    expect(res.json).toEqual({ error: 'No resume run is in progress', code: 'not-running' });
  });
});

describe('usage-limit hold route scopes', () => {
  it('reads with read:conversations and acts with operate', () => {
    expect(requiredScopeFor('GET', '/api/usage-limit-hold')).toBe('read:conversations');
    expect(requiredScopeFor('POST', '/api/usage-limit-hold/resume-all')).toBe('operate');
    expect(requiredScopeFor('POST', '/api/usage-limit-hold/stop')).toBe('operate');
  });
});
