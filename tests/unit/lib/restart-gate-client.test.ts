/**
 * Restart-gate client (PAN-3729).
 *
 * Every test here drives the poll loop with fake timers and a mocked fetch —
 * no real HTTP, no real delays (repo rule: a 5s poll interval multiplied by a
 * dozen cases is an OOM waiting to happen, not a test).
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  RESTART_GATE_POLL_INTERVAL_MS,
  approveRestartGate,
  claimRestartGate,
  readRestartGate,
  registerRestartGateRequest,
  restartGateRequesterId,
  restartGateWaitLines,
  waitForRestartApproval,
  type RestartGateRequest,
} from '../../../src/lib/restart-gate-client.js';
import type { RestartHold } from '../../../src/lib/restart-hold.js';

const DASHBOARD_URL = 'http://127.0.0.1:3011';

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

function request(overrides: Partial<RestartGateRequest> = {}): RestartGateRequest {
  return {
    requesterId: 'reload:1234',
    kind: 'reload',
    reason: 'pan reload — put the freshly built dashboard live',
    ...overrides,
  };
}

/**
 * A gate server just real enough to exercise the contract: requests upsert and
 * report status, approve opens one epoch, claim is granted exactly once, and a
 * completed restart marks that epoch's requesters satisfied.
 */
function createGate(options: { withdrawRoute?: boolean } = {}) {
  const state = {
    pending: new Set<string>(),
    approved: false,
    claimedBy: null as string | null,
    restarted: false,
    held: null as RestartHold | null,
  };

  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as { requesterId?: string } : {};

    if (url.endsWith('/api/restart-gate/requests')) {
      const requesterId = String(body.requesterId);
      if (state.restarted && state.pending.has(requesterId)) {
        return jsonResponse(200, { status: 'satisfied', mayClaim: false, pendingCount: 0 });
      }
      state.pending.add(requesterId);
      if (state.claimedBy && state.claimedBy !== requesterId) {
        return jsonResponse(200, { status: 'claimed', mayClaim: false, pendingCount: state.pending.size });
      }
      return jsonResponse(200, {
        status: state.approved ? 'approved' : 'pending',
        mayClaim: state.approved && state.claimedBy === null,
        pendingCount: state.pending.size,
      });
    }

    if (url.endsWith('/api/restart-gate/claim')) {
      const requesterId = String(body.requesterId);
      if (state.held) {
        return jsonResponse(200, { granted: false, status: 'approved', restartHold: state.held });
      }
      if (state.claimedBy === null) state.claimedBy = requesterId;
      return jsonResponse(200, {
        granted: state.claimedBy === requesterId,
        status: 'claimed',
      });
    }

    if (url.endsWith('/api/restart-gate/withdraw')) {
      if (options.withdrawRoute === false) return jsonResponse(404, {});
      const withdrawn = !state.approved;
      if (withdrawn) state.pending.delete(String(body.requesterId));
      return jsonResponse(200, { withdrawn });
    }

    if (url.endsWith('/api/restart-gate/approve')) {
      state.approved = true;
      return jsonResponse(200, { approved: true, pendingCount: state.pending.size });
    }

    if (url.endsWith('/api/health')) return jsonResponse(200, { ok: true });

    throw new Error(`unexpected request to ${url}`);
  });

  return { state, fetchImpl };
}

/** Run the poll loop forward by whole poll intervals. */
async function tickPolls(count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await vi.advanceTimersByTimeAsync(RESTART_GATE_POLL_INTERVAL_MS);
  }
}

describe('restart-gate client (PAN-3729)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('blocks while pending, then claims once the operator approves', async () => {
    const gate = createGate();
    const log = vi.fn();

    const outcome = waitForRestartApproval(request(), {
      dashboardUrl: DASHBOARD_URL,
      fetchImpl: gate.fetchImpl,
      log,
    });

    await tickPolls(3);
    expect(gate.state.claimedBy).toBeNull();

    gate.state.approved = true;
    await tickPolls(1);

    await expect(outcome).resolves.toEqual({
      proceed: true,
      reason: 'claimed',
      detail: 'operator approved and this requester holds the claim',
    });
    expect(gate.state.claimedBy).toBe('reload:1234');
  });

  it('coalesces two requesters: one claims and restarts, the other is satisfied without restarting (AC-4)', async () => {
    const gate = createGate();

    const first = waitForRestartApproval(request({ requesterId: 'reload:1' }), {
      dashboardUrl: DASHBOARD_URL,
      fetchImpl: gate.fetchImpl,
      log: vi.fn(),
    });
    await tickPolls(1);

    const second = waitForRestartApproval(request({ requesterId: 'deploy:PAN-3729:2', kind: 'deploy' }), {
      dashboardUrl: DASHBOARD_URL,
      fetchImpl: gate.fetchImpl,
      log: vi.fn(),
    });
    await tickPolls(1);
    expect(gate.state.pending.size).toBe(2);

    // One operator approval covers both pending requests.
    gate.state.approved = true;
    await tickPolls(2);

    await expect(first).resolves.toMatchObject({ proceed: true, reason: 'claimed' });
    expect(gate.state.claimedBy).toBe('reload:1');

    // The claimant restarted; the new server reports that epoch satisfied.
    gate.state.restarted = true;
    await tickPolls(1);

    await expect(second).resolves.toEqual({
      proceed: false,
      reason: 'satisfied',
      detail: 'another approved requester already restarted the dashboard',
    });
  });

  it('proceeds ungated against a server whose gate endpoints 404, without waiting (AC-5)', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(404, { error: 'not found' }));
    const log = vi.fn();

    const outcome = await waitForRestartApproval(request(), {
      dashboardUrl: DASHBOARD_URL,
      fetchImpl,
      log,
    });

    expect(outcome.proceed).toBe(true);
    expect(outcome.reason).toBe('ungated');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.flat().join(' ')).toContain('no restart gate');
  });

  it('proceeds ungated after 60s of continuous health-endpoint failure, not before', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:3011');
    });

    let settled = false;
    const outcome = waitForRestartApproval(request(), {
      dashboardUrl: DASHBOARD_URL,
      fetchImpl,
      log: vi.fn(),
    }).then((result) => {
      settled = true;
      return result;
    });

    await vi.advanceTimersByTimeAsync(55_000);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(10_000);
    const result = await outcome;
    expect(result).toMatchObject({ proceed: true, reason: 'ungated' });
    expect(result.detail).toContain('health endpoint');
  });

  it('keeps waiting when the gate errors but the dashboard is healthy', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith('/api/health')) return jsonResponse(200, { ok: true });
      return jsonResponse(500, { error: 'gate blew up' });
    });

    let settled = false;
    void waitForRestartApproval(request(), {
      dashboardUrl: DASHBOARD_URL,
      fetchImpl,
      log: vi.fn(),
    }).then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(120_000);
    expect(settled).toBe(false);
  });

  it('names both unblock paths in a message that stands on its own', () => {
    const lines = restartGateWaitLines(request(), 2).join('\n');
    expect(lines).toContain('Waiting for operator approval before restarting the dashboard.');
    expect(lines).toContain('"Restart now"');
    expect(lines).toContain('pan restart --now');
    expect(lines).toContain('One other restart request is waiting too');
    expect(lines).toContain('no timeout');
  });

  it('returns null from every one-shot call when the gate is absent (the --now bypass path)', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(404, { error: 'not found' }));
    const options = { dashboardUrl: DASHBOARD_URL, fetchImpl };

    await expect(registerRestartGateRequest(request(), options)).resolves.toBeNull();
    await expect(approveRestartGate(options)).resolves.toBeNull();
    await expect(claimRestartGate('restart:9', options)).resolves.toBeNull();
    await expect(readRestartGate(options)).resolves.toBeNull();
  });

  it('registers, approves and claims in one pass for the --now bypass', async () => {
    const gate = createGate();
    const options = { dashboardUrl: DASHBOARD_URL, fetchImpl: gate.fetchImpl };
    const requesterId = restartGateRequesterId('restart', undefined, 4242);

    expect(requesterId).toBe('restart:4242');
    await expect(registerRestartGateRequest({ requesterId, kind: 'restart', reason: 'pan restart --now (dashboard)' }, options))
      .resolves.toMatchObject({ status: 'pending', pendingCount: 1 });
    await expect(approveRestartGate(options)).resolves.toEqual({ approved: true, pendingCount: 1 });
    await expect(claimRestartGate(requesterId, options)).resolves.toBe(true);
    expect(gate.state.claimedBy).toBe(requesterId);
  });

  it('reads the gate for display', async () => {
    const snapshot = {
      status: 'pending',
      pending: [{ requesterId: 'deploy:PAN-3729:7', kind: 'deploy', reason: 'post-merge deploy', requestedAt: '2026-08-14T00:00:00.000Z' }],
    };
    const fetchImpl = vi.fn(async () => jsonResponse(200, snapshot));

    await expect(readRestartGate({ dashboardUrl: DASHBOARD_URL, fetchImpl })).resolves.toEqual(snapshot);
  });

  it('keeps polling while a hold refuses the claim, then restarts after release with no second approval (PAN-5057)', async () => {
    const hold: RestartHold = { reason: 'live check', who: 'operator', setAt: '2026-08-14T12:00:00.000Z' };
    const gate = createGate();
    gate.state.approved = true;
    gate.state.held = hold;
    const log = vi.fn();

    const outcome = waitForRestartApproval(request(), {
      dashboardUrl: DASHBOARD_URL,
      fetchImpl: gate.fetchImpl,
      log,
    });

    await tickPolls(3);
    expect(gate.state.claimedBy).toBeNull();
    const holdLines = log.mock.calls.flat().filter((line) => String(line).includes('operator restart hold is active'));
    expect(holdLines).toHaveLength(1);

    const approveCallsBefore = gate.fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/api/restart-gate/approve')).length;
    gate.state.held = null;
    await tickPolls(1);

    await expect(outcome).resolves.toEqual({
      proceed: true,
      reason: 'claimed',
      detail: 'operator approved and this requester holds the claim',
    });
    const approveCallsAfter = gate.fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/api/restart-gate/approve')).length;
    expect(approveCallsAfter).toBe(approveCallsBefore);
  });

  it('heartbeats about the hold, not approval, while held (PAN-5057)', async () => {
    const hold: RestartHold = { reason: 'live check', who: 'operator', setAt: '2026-08-14T12:00:00.000Z' };
    const gate = createGate();
    gate.state.approved = true;
    gate.state.held = hold;
    const log = vi.fn();

    void waitForRestartApproval(request(), {
      dashboardUrl: DASHBOARD_URL,
      fetchImpl: gate.fetchImpl,
      log,
    });

    await tickPolls(13);

    const lines = log.mock.calls.flat().map(String);
    expect(lines.some((line) => line.includes('Still waiting for the operator restart hold to be released'))).toBe(true);
    expect(lines.some((line) => line.includes('Still waiting for operator approval'))).toBe(false);
  });
});

describe('restart-gate wait lines name the build (PAN-4888)', () => {
  it('names the build it will put live', () => {
    const lines = restartGateWaitLines(request({ builtSha: '530ee175e8c1d2e3' }), 1);
    expect(lines[1]).toContain('Approving it puts origin/main build 530ee175e8c1 live.');
  });

  it('says nothing about a build when the request has none', () => {
    const lines = restartGateWaitLines(request(), 1);
    expect(lines.join('\n')).not.toContain('origin/main build');
  });
});

describe('restart-gate client step aside (PAN-4888)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  function withdrawCalls(fetchImpl: ReturnType<typeof vi.fn>): unknown[] {
    return fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/api/restart-gate/withdraw'));
  }

  it('steps aside before registering without calling withdraw', async () => {
    const gate = createGate();
    const shouldYield = vi.fn(async () => 'superseded by a newer pan reload (PID 9) that builds origin/main abc');

    const outcome = await waitForRestartApproval(request(), {
      dashboardUrl: DASHBOARD_URL,
      fetchImpl: gate.fetchImpl,
      log: vi.fn(),
      shouldYield,
    });

    expect(outcome).toEqual({
      proceed: false,
      reason: 'superseded',
      detail: 'superseded by a newer pan reload (PID 9) that builds origin/main abc',
    });
    expect(gate.fetchImpl).not.toHaveBeenCalled();
  });

  it('steps aside after a pending poll once the gate withdraws the request', async () => {
    const gate = createGate();
    const shouldYield = vi.fn<() => Promise<string | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValue('superseded by a newer pan reload');
    const log = vi.fn();

    const outcome = waitForRestartApproval(request(), {
      dashboardUrl: DASHBOARD_URL,
      fetchImpl: gate.fetchImpl,
      log,
      shouldYield,
    });

    await tickPolls(1);

    await expect(outcome).resolves.toEqual({ proceed: false, reason: 'superseded', detail: 'superseded by a newer pan reload' });
    expect(withdrawCalls(gate.fetchImpl)).toHaveLength(1);
    expect(JSON.parse(String((withdrawCalls(gate.fetchImpl)[0] as [string, RequestInit])[1].body))).toEqual({ requesterId: 'reload:1234' });
    expect(gate.state.pending.has('reload:1234')).toBe(false);
    expect(log).toHaveBeenCalledWith('Stepping aside — superseded by a newer pan reload.');
  });

  it('claims an approval that landed between polls instead of stepping aside', async () => {
    const gate = createGate();
    const shouldYield = vi.fn<() => Promise<string | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValue('superseded by a newer pan reload');

    const outcome = waitForRestartApproval(request(), {
      dashboardUrl: DASHBOARD_URL,
      fetchImpl: gate.fetchImpl,
      log: vi.fn(),
      shouldYield,
    });

    // The first poll registers the request as pending; the operator approves during the sleep.
    await vi.advanceTimersByTimeAsync(0);
    expect(gate.state.pending.has('reload:1234')).toBe(true);
    gate.state.approved = true;
    await tickPolls(1);

    await expect(outcome).resolves.toEqual({
      proceed: true,
      reason: 'claimed',
      detail: 'operator approved and this requester holds the claim',
    });
    expect(withdrawCalls(gate.fetchImpl)).toHaveLength(1);
    expect(gate.state.claimedBy).toBe('reload:1234');
  });

  it('never asks shouldYield once the request is in an epoch', async () => {
    const gate = createGate();
    gate.state.claimedBy = 'reload:other';
    const shouldYield = vi.fn(async () => null);

    void waitForRestartApproval(request(), {
      dashboardUrl: DASHBOARD_URL,
      fetchImpl: gate.fetchImpl,
      log: vi.fn(),
      shouldYield,
    });

    await tickPolls(3);

    expect(shouldYield).toHaveBeenCalledTimes(1);
    expect(withdrawCalls(gate.fetchImpl)).toHaveLength(0);
  });

  it('steps aside when the gate has no withdraw route', async () => {
    const gate = createGate({ withdrawRoute: false });
    const shouldYield = vi.fn<() => Promise<string | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValue('superseded by a newer pan reload');

    const outcome = waitForRestartApproval(request(), {
      dashboardUrl: DASHBOARD_URL,
      fetchImpl: gate.fetchImpl,
      log: vi.fn(),
      shouldYield,
    });

    await tickPolls(1);

    await expect(outcome).resolves.toMatchObject({ proceed: false, reason: 'superseded' });
    expect(withdrawCalls(gate.fetchImpl)).toHaveLength(1);
  });
});

describe('a bounded approval wait (PAN-7054, pan restart --full)', () => {
  const FULL = request({ requesterId: 'restart:7', kind: 'restart', reason: 'pan restart --full' });
  const LIMIT = { maxWaitMs: 10 * 60_000 };

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function wait(fetchImpl: unknown) {
    const log: string[] = [];
    const outcome = waitForRestartApproval(FULL, {
      dashboardUrl: DASHBOARD_URL, fetchImpl: fetchImpl as typeof fetch, log: (line) => log.push(line), ...LIMIT,
    });
    return { log, outcome };
  }

  it('gives up after the limit and withdraws the request', async () => {
    const urls: string[] = [];
    const { log, outcome } = wait(async (url: string) => {
      urls.push(url);
      return url.endsWith('/withdraw')
        ? jsonResponse(200, { withdrawn: true })
        : jsonResponse(200, { status: 'pending', mayClaim: false, pendingCount: 1 });
    });
    await vi.advanceTimersByTimeAsync(LIMIT.maxWaitMs - RESTART_GATE_POLL_INTERVAL_MS);
    expect(urls.some((url) => url.endsWith('/withdraw'))).toBe(false);
    await vi.advanceTimersByTimeAsync(2 * RESTART_GATE_POLL_INTERVAL_MS);
    await expect(outcome).resolves.toEqual({
      proceed: false, reason: 'timed-out', detail: 'nobody approved the restart within 10 minutes',
    });
    expect(urls.at(-1)).toContain('/withdraw');
    expect(log.join('\n')).toContain('gives up after 10 minutes');
  });

  it('restarts when an approval landed right at the limit', async () => {
    let approved = false;
    const { outcome } = wait(async (url: string) => {
      if (url.endsWith('/withdraw')) {
        approved = true; // the approval reached the gate just before the withdrawal
        return jsonResponse(200, { withdrawn: false });
      }
      if (url.endsWith('/claim')) return jsonResponse(200, { granted: true });
      return jsonResponse(200, { status: approved ? 'approved' : 'pending', mayClaim: approved, pendingCount: 1 });
    });
    await vi.advanceTimersByTimeAsync(LIMIT.maxWaitMs + RESTART_GATE_POLL_INTERVAL_MS);
    await expect(outcome).resolves.toMatchObject({ proceed: true, reason: 'claimed' });
  });

  it('reports a restart another requester finished right before the final limit as satisfied', async () => {
    let polls = 0;
    const { outcome } = wait(async (url: string) => {
      if (url.endsWith('/withdraw')) return jsonResponse(200, { withdrawn: false });
      polls += 1;
      // The poll at 16 minutes is the last one: 192 polls at 5 s come before it.
      return jsonResponse(200, { status: polls > 192 ? 'satisfied' : 'claimed', mayClaim: false, pendingCount: 1 });
    });
    await vi.advanceTimersByTimeAsync(LIMIT.maxWaitMs + 6 * 60_000);
    await expect(outcome).resolves.toMatchObject({ proceed: false, reason: 'satisfied' });
  });

  it('ends even when a restart hold keeps an approved restart from running', async () => {
    const restartHold = { reason: 'demo', who: 'op', setAt: '2026-12-22T00:00:00.000Z' };
    const { outcome } = wait(async (url: string) => {
      if (url.endsWith('/withdraw')) return jsonResponse(200, { withdrawn: false });
      if (url.endsWith('/claim')) return jsonResponse(200, { granted: false, restartHold });
      return jsonResponse(200, { status: 'approved', mayClaim: true, pendingCount: 1 });
    });
    await vi.advanceTimersByTimeAsync(LIMIT.maxWaitMs + 7 * 60_000);
    await expect(outcome).resolves.toMatchObject({ proceed: false, reason: 'timed-out', detail: expect.stringContaining('demo') });
  });

  it('says once that a healthy dashboard does not take the request, and still ends', async () => {
    const { log, outcome } = wait(async (url: string) =>
      (url.endsWith('/api/health') ? jsonResponse(200, {}) : jsonResponse(500, {})));
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toHaveLength(1);
    expect(log[0]).toContain('/api/restart-gate/requests answered HTTP 500');
    await vi.advanceTimersByTimeAsync(LIMIT.maxWaitMs + RESTART_GATE_POLL_INTERVAL_MS);
    await expect(outcome).resolves.toMatchObject({
      proceed: false, reason: 'timed-out', detail: 'the dashboard did not take the restart request within 10 minutes',
    });
    expect(log).toHaveLength(1);
  });
});
