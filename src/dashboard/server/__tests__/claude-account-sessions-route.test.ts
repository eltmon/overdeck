/**
 * PAN-6352 WI-7: the account-switch banner's two routes.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MoveStrandedResult, StrandedSessionsStatus } from '../services/claude-account-sessions.js';
import type { StrandedUseOutcome } from '../../../lib/claude-account-use.js';

const service = vi.hoisted(() => {
  class MoveAlreadyRunningErrorStub extends Error {
    constructor() {
      super('A move is already running');
      this.name = 'MoveAlreadyRunningError';
    }
  }
  return {
    listStrandedSessions: vi.fn<() => Promise<StrandedSessionsStatus>>(),
    moveStrandedSessions: vi.fn<() => Promise<MoveStrandedResult>>(),
    moveStrandedSessionForUse: vi.fn<(key: string, trigger: string) => Promise<StrandedUseOutcome>>(),
    MoveAlreadyRunningError: MoveAlreadyRunningErrorStub,
  };
});
vi.mock('../services/claude-account-sessions.js', () => service);

const validateOrigin = vi.hoisted(() => vi.fn(() => ({ ok: true }) as { ok: boolean; error?: string }));
const hasInternalToken = vi.hoisted(() => vi.fn(() => false));
vi.mock('../routes/origin-validation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../routes/origin-validation.js')>()),
  validateOrigin,
  hasInternalToken,
}));

const { claudeAccountSessionsRouteLayer } = await import('../routes/claude-account-sessions.js');

const STATUS: StrandedSessionsStatus = {
  signedIn: true,
  sessions: [
    { key: 'agent-pan-1', kind: 'work', label: 'PAN-1', issueId: 'PAN-1', conversationId: null, agentId: 'agent-pan-1', reason: 'launched-on-old-account', busy: false, lastError: null, live: true, queued: false },
  ],
  checkedAt: '2026-12-09T20:00:00.000Z',
  discoveryAvailable: true,
};

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(claudeAccountSessionsRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) };
}

async function post(path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method: 'POST',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(claudeAccountSessionsRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) };
}

beforeEach(() => {
  service.listStrandedSessions.mockResolvedValue(STATUS);
  service.moveStrandedSessions.mockResolvedValue({ moved: ['agent-pan-1'], busy: [], gone: [], failed: [] });
  service.moveStrandedSessionForUse.mockResolvedValue({ outcome: 'moved' });
});

afterEach(() => {
  vi.clearAllMocks();
  validateOrigin.mockImplementation(() => ({ ok: true }));
  hasInternalToken.mockImplementation(() => false);
});

describe('GET /api/plan-usage/accounts/stranded (ac1)', () => {
  it('answers 200 with the stubbed StrandedSessionsStatus body', async () => {
    const result = await get('/api/plan-usage/accounts/stranded');
    expect(result.status).toBe(200);
    expect(result.body).toEqual(STATUS);
  });
});

describe('POST /api/plan-usage/accounts/move-stranded (ac2)', () => {
  it('refuses 403 without a trusted Origin or internal token', async () => {
    validateOrigin.mockImplementation(() => ({ ok: false, error: 'Origin not allowed' }));
    const result = await post('/api/plan-usage/accounts/move-stranded', { keys: ['agent-pan-1'] });
    expect(result.status).toBe(403);
    expect(service.moveStrandedSessions).not.toHaveBeenCalled();
  });

  it('allows the internal token with no Origin check', async () => {
    hasInternalToken.mockImplementation(() => true);
    validateOrigin.mockImplementation(() => ({ ok: false, error: 'Origin not allowed' }));
    const result = await post('/api/plan-usage/accounts/move-stranded', { keys: ['agent-pan-1'] });
    expect(result.status).toBe(200);
  });

  it('answers 400 for keys that are not exactly one non-empty string', async () => {
    const empty = await post('/api/plan-usage/accounts/move-stranded', { keys: [] });
    expect(empty.status).toBe(400);

    const notStrings = await post('/api/plan-usage/accounts/move-stranded', { keys: [1] });
    expect(notStrings.status).toBe(400);

    const emptyString = await post('/api/plan-usage/accounts/move-stranded', { keys: [''] });
    expect(emptyString.status).toBe(400);

    const two = await post('/api/plan-usage/accounts/move-stranded', { keys: ['agent-pan-1', 'agent-pan-2'] });
    expect(two.status).toBe(400);
    expect(two.body).toEqual({ error: 'Expected { keys: [string] } with exactly one session key' });

    expect(service.moveStrandedSessions).not.toHaveBeenCalled();
  });

  it.each([[undefined], [{}], [null], [['agent-pan-1']]])('answers 400 and moves nothing when keys is absent (body %j)', async (body) => {
    const result = await post('/api/plan-usage/accounts/move-stranded', body);
    expect(result.status).toBe(400);
    expect(service.moveStrandedSessions).not.toHaveBeenCalled();
  });

  it('moves only the given key', async () => {
    const result = await post('/api/plan-usage/accounts/move-stranded', { keys: ['agent-pan-1'] });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ moved: ['agent-pan-1'], busy: [], gone: [], failed: [] });
    expect(service.moveStrandedSessions).toHaveBeenCalledWith(['agent-pan-1']);
  });

  it('answers 409 while a move is already running', async () => {
    service.moveStrandedSessions.mockRejectedValue(new service.MoveAlreadyRunningError());
    const result = await post('/api/plan-usage/accounts/move-stranded', { keys: ['agent-pan-1'] });
    expect(result.status).toBe(409);
    expect(result.body).toEqual({ error: 'A move is already running' });
  });
});

describe('POST /api/plan-usage/accounts/move-for-use (PAN-6360 FR-8)', () => {
  it('answers the use mover\'s outcome for one key and trigger', async () => {
    service.moveStrandedSessionForUse.mockResolvedValue({ outcome: 'failed', error: 'boom' });

    const result = await post('/api/plan-usage/accounts/move-for-use', { key: 'agent-pan-1', trigger: 'message' });

    expect(result).toEqual({ status: 200, body: { outcome: 'failed', error: 'boom' } });
    expect(service.moveStrandedSessionForUse).toHaveBeenCalledWith('agent-pan-1', 'message');
  });

  it('refuses a request without a trusted Origin or the internal token with 403', async () => {
    validateOrigin.mockImplementation(() => ({ ok: false, error: 'Origin not allowed' }));

    const result = await post('/api/plan-usage/accounts/move-for-use', { key: 'agent-pan-1', trigger: 'message' });

    expect(result.status).toBe(403);
    expect(service.moveStrandedSessionForUse).not.toHaveBeenCalled();
  });

  it.each([
    [undefined],
    [{ key: '', trigger: 'message' }],
    [{ key: 'agent-pan-1' }],
    [{ key: 'agent-pan-1', trigger: 'all' }],
    [['agent-pan-1']],
  ])('answers 400 for a bad body %j', async (body) => {
    const result = await post('/api/plan-usage/accounts/move-for-use', body);

    expect(result.status).toBe(400);
    expect(service.moveStrandedSessionForUse).not.toHaveBeenCalled();
  });
});
