/**
 * deacon-lite's deferred planning hand-off retry (PAN-4155).
 *
 * A spawn guardrail refused the post-planning work-agent start. The retry
 * re-sends it on a backoff read from the pipeline journal, with the same
 * scoped acknowledgement as the first request (PAN-4710), stands down when the
 * operator acted, and gives up after two hours with `planning.failed` and a
 * final failure in the activity feed (PAN-6732).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  notifyPipeline: vi.fn(),
  getInternalToken: vi.fn(() => 'test-internal-token'),
}));

vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: mocks.notifyPipeline }));
vi.mock('../../internal-token.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../internal-token.js')>()),
  getInternalToken: mocks.getInternalToken,
}));

const { appendPipelineEntry, readPipelineJournal } = await import('../pipeline-journal.js');
const { parseSpawnGuardrailAcknowledgement, unacknowledgedSpawnGuardrailWarnings } = await import(
  '../../../dashboard/server/routes/agents/shared.js'
);
const { setCloisterEventStoreProvider } = await import('../event-store-provider.js');
const deferred = await import('../deferred-handoff.js');

const { beginStartHold, heldStart, releaseStartHold, resetStartHoldForTests } = await import('../../network/start-hold.js');

const T0 = Date.parse('2026-09-24T10:00:00.000Z');
const MINUTE = 60_000;
const ISSUE = 'PAN-4155';

let workspace: string;
let spawn: ReturnType<typeof vi.fn>;
let emitActivity: ReturnType<typeof vi.fn>;
let emitFinalFailure: ReturnType<typeof vi.fn>;
let emitFinalRecovery: ReturnType<typeof vi.fn>;
let getAgentState: ReturnType<typeof vi.fn>;
let readConsent: ReturnType<typeof vi.fn>;
let liveAgentInventory: ReturnType<typeof vi.fn>;
let appended: Array<{ type: string; payload: Record<string, unknown> }>;

function deps(): Parameters<typeof deferred.retryDeferredHandoffs>[1] {
  return {
    listWorkspaces: () => [{ id: 'ws1', issueId: ISSUE, path: workspace }] as never,
    liveAgentInventory: liveAgentInventory as never,
    getAgentState: getAgentState as never,
    readConsent: readConsent as never,
    spawn: spawn as never,
    emitActivity: emitActivity as never,
    emitFinalFailure: emitFinalFailure as never,
    emitFinalRecovery: emitFinalRecovery as never,
  };
}

const refused = { spawned: false, skippedReason: 'guardrails', error: 'Agent ceiling reached' };

/** Advance the fake clock one deacon-lite interval and run one pass. */
async function tick(minutes = 1): Promise<string[]> {
  await vi.advanceTimersByTimeAsync(minutes * MINUTE);
  return deferred.retryDeferredHandoffs(Date.now(), deps());
}

function handoffEntries() {
  return readPipelineJournal(workspace).filter((entry) => entry.type.startsWith('handoff.'));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  workspace = mkdtempSync(join(tmpdir(), 'pan-4155-retry-'));
  spawn = vi.fn(async () => refused);
  emitActivity = vi.fn();
  emitFinalFailure = vi.fn(async () => true);
  emitFinalRecovery = vi.fn(async () => true);
  getAgentState = vi.fn(() => null);
  readConsent = vi.fn(async () => true);
  liveAgentInventory = vi.fn(async () => ({ backend: 'herdr', panes: [] }));
  appended = [];
  setCloisterEventStoreProvider(() => ({
    append: (event) => {
      appended.push(event as unknown as { type: string; payload: Record<string, unknown> });
      return appended.length;
    },
  }));
  deferred.recordHandoffDeferred({ workspacePath: workspace, issueId: ISSUE, error: 'Agent ceiling reached', httpStatus: 429 });
});

afterEach(() => {
  setCloisterEventStoreProvider(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(workspace, { recursive: true, force: true });
});

describe('retryDeferredHandoffs', () => {
  it('retries on the backoff and stops once the spawn goes through', async () => {
    await tick(1); // T0+1: backoff not elapsed
    expect(spawn).not.toHaveBeenCalled();

    await tick(1); // T0+2: first retry, refused
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(ISSUE, 'planning-auto-handoff');
    const retried = handoffEntries().at(-1)!;
    expect(retried).toMatchObject({ type: 'handoff.retried', source: 'deacon-lite', data: { attempt: 1, skipReason: 'guardrails' } });
    expect(Date.parse(String(retried.data!['nextRetryAt']))).toBe(T0 + 6 * MINUTE);

    await tick(3); // T0+5: second retry not due yet
    expect(spawn).toHaveBeenCalledTimes(1);

    spawn.mockResolvedValueOnce({ spawned: true, agentId: 'agent-pan-4155' });
    await tick(1); // T0+6: second retry, accepted
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.started', data: { attempt: 2, agentId: 'agent-pan-4155' } });
    expect(emitActivity).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('after the spawn guardrails cleared'),
    }));

    await tick(30);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(appended).toEqual([]);
  });

  it('resumes the schedule from the journal after a restart', async () => {
    await tick(2); // first retry at T0+2, refused
    expect(spawn).toHaveBeenCalledTimes(1);

    // A fresh module instance holds no memory of the earlier pass.
    vi.resetModules();
    const restarted = await import('../deferred-handoff.js');
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    await restarted.retryDeferredHandoffs(Date.now(), deps()); // T0+5: not due
    expect(spawn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await restarted.retryDeferredHandoffs(Date.now(), deps()); // T0+6: due
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('gives up after two hours, records planning.failed and pins a final failure in activity', async () => {
    spawn.mockResolvedValue({ spawned: false, skippedReason: 'guardrails', error: 'Work agent count is at the configured ceiling (10/10).' });
    for (let minute = 0; minute < 125; minute += 1) await tick(1);

    // Retries at 2, 6, 14, 30, 50, 70, 90 and 110 minutes.
    expect(spawn).toHaveBeenCalledTimes(8);
    const abandoned = handoffEntries().at(-1)!;
    expect(abandoned).toMatchObject({ type: 'handoff.abandoned', data: { outcome: 'gave-up', attempt: 8, skipReason: 'guardrails' } });
    expect(handoffEntries().filter((entry) => entry.type === 'handoff.abandoned')).toHaveLength(1);
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({ type: 'planning.failed', payload: { issueId: ISSUE, stage: 'auto-handoff', workAgentSkipReason: 'guardrails' } });
    expect(emitFinalFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      operation: 'agent-start',
      issueId: ISSUE,
      message: expect.stringContaining(`pan start ${ISSUE}`),
    }));
    // PAN-4710: the failure names the last refusal, not the first deferral's error.
    expect(emitFinalFailure).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('Work agent count is at the configured ceiling (10/10).'),
    }));
  });

  it.each([
    ['a live work agent', () => liveAgentInventory.mockResolvedValue({ backend: 'herdr', panes: [{ agentId: 'agent-pan-4155' }] })],
    ['a running work agent the operator started', () => getAgentState.mockImplementation((id: string) => (
      id === 'agent-pan-4155' ? { id, status: 'running', startedAt: new Date(T0 + MINUTE).toISOString() } : null))],
    ['a work agent the operator stopped', () => getAgentState.mockImplementation((id: string) => (
      id === 'agent-pan-4155'
        ? { id, status: 'stopped', startedAt: new Date(T0 - 60 * MINUTE).toISOString(), stoppedAt: new Date(T0 + MINUTE).toISOString() }
        : null))],
    ['a paused issue', () => getAgentState.mockImplementation((id: string) => (
      id === 'agent-pan-4155' ? { id, status: 'stopped', paused: true, startedAt: new Date(T0 - 60 * MINUTE).toISOString() } : null))],
    ['a spent auto-start consent', () => readConsent.mockResolvedValue(false)],
    ['a planning session restarted after the deferral', () => getAgentState.mockImplementation((id: string) => (
      id === 'planning-pan-4155' ? { id, status: 'running', startedAt: new Date(T0 + MINUTE).toISOString() } : null))],
  ])('stands down without retrying for %s', async (_label, arrange) => {
    arrange();
    await tick(2);

    expect(spawn).not.toHaveBeenCalled();
    expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.abandoned', data: { outcome: 'stood-down' } });
    expect(appended).toEqual([]);

    await tick(10);
    expect(handoffEntries().filter((entry) => entry.type === 'handoff.abandoned')).toHaveLength(1);
  });

  it('stands down when the retried spawn reports the agent paused', async () => {
    spawn.mockResolvedValueOnce({ spawned: false, skippedReason: 'paused', error: 'Agent is paused' });
    await tick(2);

    expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.abandoned', data: { outcome: 'stood-down' } });
    expect(appended).toEqual([]);
  });

  it('retries when the planning label still reads running from before the deferral', async () => {
    getAgentState.mockImplementation((id: string) => (
      id === 'planning-pan-4155' ? { id, status: 'running', startedAt: new Date(T0 - 30 * MINUTE).toISOString() } : null));
    await tick(2);

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.retried' });
  });

  it('retries when a work label reads running with no live pane and an older start', async () => {
    getAgentState.mockImplementation((id: string) => (
      id === 'agent-pan-4155' ? { id, status: 'running', startedAt: new Date(T0 - 60 * MINUTE).toISOString() } : null));
    await tick(2);

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.retried' });
  });

  it('does nothing while the backend inventory is unreadable', async () => {
    liveAgentInventory.mockResolvedValue(null);
    await tick(5);

    expect(spawn).not.toHaveBeenCalled();
    expect(handoffEntries().map((entry) => entry.type)).toEqual(['handoff.deferred']);
  });

  // PAN-3634: the retry carries the planning chain's own provenance, not a
  // hardcoded literal — Flywheel-started planning hands off as flywheel:conv-flywheel.
  it('re-sends the spawn with the planning session\'s Flywheel provenance when it was Flywheel-started', async () => {
    getAgentState.mockImplementation((id: string) => (
      id === 'planning-pan-4155' ? { id, startedBy: 'flywheel:conv-flywheel' } : null
    ));

    await tick(2); // T0+2: first retry, refused

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(ISSUE, 'flywheel:conv-flywheel');
  });

  it('re-sends the spawn with the same scoped acknowledgement as the first request (PAN-4710)', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      success: false,
      blocked: true,
      error: 'Agent ceiling reached',
      guardrails: { blocked: true, status: 429 },
    }), { status: 429 }));
    vi.stubGlobal('fetch', fetchMock);
    const { spawn: _unused, ...withoutSpawn } = deps()!;
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await deferred.retryDeferredHandoffs(Date.now(), withoutSpawn);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [unknown, RequestInit])[1].body));
    expect(body).toEqual({
      issueId: ISSUE,
      role: 'work',
      startedBy: 'planning-auto-handoff',
      autoSpawnConsentRequired: true,
      guardrailAcknowledgedWarnings: ['memory_tight', 'agent_count_high'],
    });
    expect(body).not.toHaveProperty('guardrailAcknowledged');
    expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.retried', data: { skipReason: 'guardrails' } });
  });

  // PAN-4710: the retry's body goes through the route's own acknowledgement
  // check. A hand-off deferred at the ceiling must go through once the count
  // drops into the warning band, and must still be refused at the ceiling.
  describe('against the route\'s guardrail acknowledgement check', () => {
    function warning(kind: 'agent_count_high' | 'agent_count_ceiling', message: string) {
      return { severity: 'warning' as const, code: 'agent_capacity' as const, kind, message };
    }

    function routeWithWarning(kind: 'agent_count_high' | 'agent_count_ceiling', message: string) {
      return vi.fn(async (_url: unknown, init: RequestInit) => {
        const decision = {
          blocked: false,
          requiresAcknowledgement: true,
          status: 409,
          warnings: [warning(kind, message)],
          health: {} as never,
        };
        const unacknowledged = unacknowledgedSpawnGuardrailWarnings(
          decision,
          parseSpawnGuardrailAcknowledgement(JSON.parse(String(init.body))),
        );
        if (unacknowledged.length === 0) {
          return new Response(JSON.stringify({ success: true, agentId: 'agent-pan-4155' }), { status: 200 });
        }
        return new Response(JSON.stringify({
          success: false,
          requiresAcknowledgement: true,
          error: unacknowledged[0]!.message,
          guardrails: { warnings: unacknowledged },
        }), { status: 409 });
      });
    }

    async function retryThroughFetch(fetchMock: ReturnType<typeof vi.fn>): Promise<void> {
      vi.stubGlobal('fetch', fetchMock);
      const { spawn: _unused, ...withoutSpawn } = deps()!;
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      await deferred.retryDeferredHandoffs(Date.now(), withoutSpawn);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }

    it('starts the work agent when the count is high but below the ceiling', async () => {
      await retryThroughFetch(routeWithWarning('agent_count_high', 'Work agent count is high (8/10).'));

      expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.started', data: { attempt: 1, agentId: 'agent-pan-4155' } });
      expect(emitActivity).toHaveBeenCalledWith(expect.objectContaining({
        level: 'info',
        message: expect.stringContaining('after the spawn guardrails cleared'),
      }));
    });

    it('is still refused at the ceiling and keeps retrying', async () => {
      await retryThroughFetch(routeWithWarning('agent_count_ceiling', 'Work agent count is at the configured ceiling (10/10).'));

      expect(handoffEntries().at(-1)).toMatchObject({
        type: 'handoff.retried',
        data: { attempt: 1, skipReason: 'guardrails', error: 'Work agent count is at the configured ceiling (10/10).' },
      });
    });
  });

  // PAN-5983: an in-flight claim is another start that may still fail (a remote
  // start that times out), so the retry waits it out instead of abandoning.
  it('keeps retrying while another start holds the in-flight claim, then starts the agent once it clears', async () => {
    const inFlight = new Response(JSON.stringify({
      success: false,
      error: 'Agent agent-pan-4155 is already starting or running.',
      code: 'AGENT_START_IN_FLIGHT',
    }), { status: 409 });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(inFlight)
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, agentId: 'agent-pan-4155' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { spawn: _unused, ...withoutSpawn } = deps()!;
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await deferred.retryDeferredHandoffs(Date.now(), withoutSpawn);

    expect(handoffEntries().at(-1)).toMatchObject({
      type: 'handoff.retried',
      data: { attempt: 1, skipReason: 'start-in-flight' },
    });

    // The in-flight start failed and wrote no agent state, so nothing stands down.
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    await deferred.retryDeferredHandoffs(Date.now(), withoutSpawn);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.started', data: { attempt: 2 } });
    expect(appended).toEqual([]);
  });

  it('stands down after an in-flight refusal once that start brought the agent up', async () => {
    spawn.mockResolvedValueOnce({ spawned: false, skippedReason: 'start-in-flight', error: 'already starting or running' });
    await tick(2);
    expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.retried', data: { skipReason: 'start-in-flight' } });

    liveAgentInventory.mockResolvedValue({ backend: 'herdr', panes: [{ agentId: 'agent-pan-4155' }] });
    await tick(4);

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.abandoned', data: { outcome: 'stood-down' } });
  });

  // PAN-5529: only a missing, spent or revoked consent stands the retry down.
  it('waits on an unreadable consent instead of abandoning, and names it when it gives up', async () => {
    readConsent.mockRejectedValue(new Error('Invalid auto-start consent state for PAN-4155'));

    await tick(2);
    expect(spawn).not.toHaveBeenCalled();
    expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.deferred' });

    for (let minute = 0; minute < 120; minute += 1) await tick(1);
    expect(handoffEntries().at(-1)).toMatchObject({
      type: 'handoff.abandoned',
      data: { outcome: 'gave-up', error: expect.stringContaining('could not be read') },
    });
    expect(appended.map((event) => event.type)).toContain('planning.failed');
  });

  it('waits while a live start holds the consent claim, then retries once it is granted again', async () => {
    readConsent.mockResolvedValue('in-flight');
    await tick(2);
    expect(spawn).not.toHaveBeenCalled();
    expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.deferred' });

    readConsent.mockResolvedValue('granted');
    spawn.mockResolvedValueOnce({ spawned: true, agentId: 'agent-pan-4155' });
    await tick(1);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.started' });
  });

  it('stands down when the consent is gone', async () => {
    readConsent.mockResolvedValue('gone');
    await tick(2);
    expect(spawn).not.toHaveBeenCalled();
    expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.abandoned', data: { outcome: 'stood-down' } });
  });

  // PAN-5529: the container wait of a queued start lives only in the dashboard.
  describe('a queued container start', () => {
    beforeEach(() => {
      appendPipelineEntry(workspace, {
        type: 'handoff.started',
        issueId: ISSUE,
        source: 'complete-planning',
        data: { agentId: 'agent-pan-4155', queued: true, requestedAt: new Date(T0).toISOString() },
      });
    });

    it('re-sends the start when no work agent started within the resume delay', async () => {
      spawn.mockResolvedValueOnce({ spawned: true, agentId: 'agent-pan-4155' });

      await tick(9);
      expect(spawn).not.toHaveBeenCalled();

      await tick(1);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.started', source: 'deacon-lite', data: { attempt: 1 } });
    });

    it('leaves a queued start alone once its work agent started, writing nothing', async () => {
      getAgentState.mockImplementation((id: string) => (id === 'agent-pan-4155'
        ? { id, status: 'running', startedAt: new Date(T0 + 4 * MINUTE).toISOString() }
        : null));
      const before = handoffEntries().length;

      await tick(30);

      expect(spawn).not.toHaveBeenCalled();
      expect(readConsent).not.toHaveBeenCalled();
      expect(handoffEntries()).toHaveLength(before);
    });

    it('gives up two hours after the first request when every retry is queued again and never starts', async () => {
      spawn.mockResolvedValue({ spawned: true, queued: true, agentId: 'agent-pan-4155' });

      for (let minute = 0; minute < 135; minute += 1) await tick(1);

      expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.abandoned', data: { outcome: 'gave-up' } });
      expect(appended.map((event) => event.type)).toContain('planning.failed');
      const callsAtGiveUp = spawn.mock.calls.length;
      await tick(30);
      expect(spawn).toHaveBeenCalledTimes(callsAtGiveUp);
    });

    it('keeps retrying a queued start whose retry is refused, on the usual backoff', async () => {
      await tick(10);
      expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.retried', data: { attempt: 1, reason: 'interrupted' } });
    });
  });

  // PAN-4399: a `stack-unhealthy` deferral carries its reason through every
  // journal entry in the retry chain, distinct from a guardrail refusal.
  describe('a stack-unhealthy deferral', () => {
    beforeEach(() => {
      deferred.recordHandoffDeferred({
        workspacePath: workspace,
        issueId: ISSUE,
        error: 'Docker stack unhealthy',
        reason: 'stack-unhealthy',
      });
    });

    it('retries and carries reason: stack-unhealthy forward on refusal', async () => {
      spawn.mockResolvedValueOnce({ spawned: false, skippedReason: 'stack-unhealthy', error: 'Docker stack unhealthy' });

      await tick(2); // T0+2: first retry, refused

      expect(spawn).toHaveBeenCalledTimes(1);
      const retried = handoffEntries().at(-1)!;
      expect(retried).toMatchObject({
        type: 'handoff.retried',
        data: { attempt: 1, reason: 'stack-unhealthy', skipReason: 'stack-unhealthy' },
      });
      expect(Date.parse(String(retried.data!['nextRetryAt']))).toBeGreaterThan(T0 + 2 * MINUTE);
    });

    it('starts the work agent once the spawn succeeds, journals requestedAt, and names the stack recovery', async () => {
      spawn.mockResolvedValueOnce({ spawned: true, agentId: 'agent-pan-4155' });

      await tick(2); // T0+2: first retry, accepted

      const started = handoffEntries().at(-1)!;
      expect(started).toMatchObject({ type: 'handoff.started', data: { attempt: 1, agentId: 'agent-pan-4155' } });
      expect(typeof started.data!['requestedAt']).toBe('string');
      // PAN-4399 review fix: requestedAt is stamped before the spawn call, so
      // it is no later than the entry's own `at`.
      expect(Date.parse(String(started.data!['requestedAt']))).toBeLessThanOrEqual(Date.parse(started.at));
      expect(emitActivity).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.stringContaining('after the workspace docker stack recovered'),
      }));
    });

    it('gives up after two hours with skipReason stack-unhealthy and says that Overdeck stopped trying', async () => {
      spawn.mockResolvedValue({ spawned: false, skippedReason: 'stack-unhealthy', error: 'Docker stack unhealthy' });

      for (let minute = 0; minute < 125; minute += 1) await tick(1);

      const abandoned = handoffEntries().at(-1)!;
      expect(abandoned).toMatchObject({
        type: 'handoff.abandoned',
        data: { outcome: 'gave-up', skipReason: 'stack-unhealthy' },
      });
      // PAN-8174: one row at the second refusal, and the last word under the same id.
      expect(emitFinalFailure.mock.calls.map(([row]) => row.message)).toEqual([
        `${ISSUE}: Its containers did not come up, so the work has not started. Overdeck keeps trying.`,
        `${ISSUE}: Its containers did not come up, so the work has not started. Overdeck stopped trying. Start it again when there is room.`,
      ]);
      expect(emitFinalFailure).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'agent-start', issueId: ISSUE }));
    });

    describe('Needs you (PAN-8174)', () => {
      const POOL = 'Automatic rebuild failed: all predefined address pools have been fully subnetted';
      const noNetwork = { spawned: false, skippedReason: 'stack-unhealthy', error: POOL };

      beforeEach(() => { spawn.mockResolvedValue(noNetwork); });

      it('writes one row at the second refusal, none before and none after, and goes on retrying', async () => {
        await tick(2);
        expect(emitFinalFailure).not.toHaveBeenCalled();
        await tick(4);
        expect(emitFinalFailure).toHaveBeenCalledExactlyOnceWith({
          operation: 'agent-start',
          issueId: ISSUE,
          message: `${ISSUE}: Docker has no free network for this workspace, so the work has not started. Overdeck keeps trying.`,
          details: POOL,
        });
        expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.retried', data: { attempt: 2, announced: true } });

        await tick(8);
        await tick(16);
        expect(spawn).toHaveBeenCalledTimes(4);
        expect(emitFinalFailure).toHaveBeenCalledOnce();
        expect(handoffEntries().at(-1)).toMatchObject({ data: { attempt: 4, announced: true } });
      });

      it('tries the row again when it was not delivered', async () => {
        emitFinalFailure.mockResolvedValueOnce(false);
        await tick(2);
        await tick(4);
        expect(handoffEntries().at(-1)!.data).not.toHaveProperty('announced');
        await tick(8);
        expect(emitFinalFailure).toHaveBeenCalledTimes(2);
        expect(handoffEntries().at(-1)).toMatchObject({ data: { attempt: 3, announced: true } });
      });

      it.each([
        ['the agent starts', () => { spawn.mockResolvedValue({ spawned: true, agentId: 'agent-pan-4155' }); }, 'work agent started'],
        ['the issue is paused', () => { getAgentState.mockImplementation((id: string) => (id === 'agent-pan-4155' ? { id, status: 'stopped', paused: true } : null)); }, 'the issue is paused'],
        ['the work agent was stopped', () => {
          getAgentState.mockImplementation((id: string) => (id === 'agent-pan-4155' ? { id, status: 'stopped', stoppedAt: new Date(T0 + 7 * MINUTE).toISOString() } : null));
        }, 'was stopped'],
        ['the budget holds the start', () => { spawn.mockResolvedValue({ spawned: false, skippedReason: 'budget-paused', error: 'over budget' }); }, 'budget-paused'],
      ])('takes the row out when %s', async (_name, arrange, text) => {
        await tick(2);
        await tick(4);
        expect(emitFinalRecovery).not.toHaveBeenCalled();
        arrange();
        await tick(8);
        expect(emitFinalRecovery).toHaveBeenCalledExactlyOnceWith({ operation: 'agent-start', issueId: ISSUE, message: expect.stringContaining(text) });
      });

      it('stands down only once the row is out, and starts no agent in between', async () => {
        await tick(2);
        await tick(4);
        getAgentState.mockImplementation((id: string) => (id === 'agent-pan-4155' ? { id, status: 'stopped', paused: true } : null));
        emitFinalRecovery.mockResolvedValueOnce(false);
        await tick(1);
        expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.retried' });
        await tick(1);
        expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.abandoned', data: { outcome: 'stood-down' } });
        expect(emitFinalRecovery).toHaveBeenCalledTimes(2);
        expect(spawn).toHaveBeenCalledTimes(2);
      });

      it('does not blame the containers for a give-up that something else caused', async () => {
        spawn.mockResolvedValue(refused);
        for (let minute = 0; minute < 125; minute += 1) await tick(1);
        expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.abandoned', data: { outcome: 'gave-up' } });
        expect(emitFinalFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining('the work agent never started') }));
      });

      it('writes no row for guardrail refusals', async () => {
        spawn.mockResolvedValue(refused);
        for (const minutes of [2, 4, 8, 16]) await tick(minutes);
        expect(spawn).toHaveBeenCalledTimes(4);
        expect(emitFinalFailure).not.toHaveBeenCalled();
      });

      // PAN-8269: the row follows what refuses the start now.
      const BROKEN = 'Automatic rebuild failed: service "api" exited with code 1';
      const brokenContainers = { spawned: false, skippedReason: 'stack-unhealthy', error: BROKEN };
      const brokenRow = {
        operation: 'agent-start',
        issueId: ISSUE,
        message: `${ISSUE}: Its containers did not come up, so the work has not started. Overdeck keeps trying.`,
        details: BROKEN,
      };
      const lastData = () => handoffEntries().at(-1)!.data;

      /** The first two retries, refused by the full pool: the row is shown. */
      async function showRow(): Promise<void> {
        await tick(2);
        await tick(4);
        expect(emitFinalFailure).toHaveBeenCalledOnce();
      }

      it('replaces the row once when another container fault refuses, and sends nothing for the same one', async () => {
        await showRow();
        expect(lastData()).toMatchObject({ announced: true, announcedReason: 'docker-network' });

        spawn.mockResolvedValue(brokenContainers);
        await tick(8);
        expect(emitFinalFailure).toHaveBeenCalledTimes(2);
        expect(emitFinalFailure).toHaveBeenLastCalledWith(brokenRow);
        expect(lastData()).toMatchObject({ announced: true, announcedReason: 'containers' });

        await tick(16);
        expect(spawn).toHaveBeenCalledTimes(4);
        expect(emitFinalFailure).toHaveBeenCalledTimes(2);
        expect(emitFinalRecovery).not.toHaveBeenCalled();
      });

      it('replaces once the row of an entry that names no reason', async () => {
        appendPipelineEntry(workspace, {
          type: 'handoff.retried',
          issueId: ISSUE,
          source: 'deacon-lite',
          data: {
            deferredAt: new Date(T0).toISOString(),
            attempt: 2,
            nextRetryAt: new Date(T0 + MINUTE).toISOString(),
            reason: 'stack-unhealthy',
            skipReason: 'stack-unhealthy',
            error: POOL,
            announced: true,
          },
        });

        await tick(1);
        expect(emitFinalFailure).toHaveBeenCalledOnce();
        expect(lastData()).toMatchObject({ announced: true, announcedReason: 'docker-network' });

        await tick(16);
        expect(spawn).toHaveBeenCalledTimes(2);
        expect(emitFinalFailure).toHaveBeenCalledOnce();
      });

      it('takes the row out when a guardrail refuses, and writes it again for the next container refusal', async () => {
        await showRow();

        spawn.mockResolvedValue(refused);
        await tick(8);
        expect(emitFinalRecovery).toHaveBeenCalledExactlyOnceWith({
          operation: 'agent-start',
          issueId: ISSUE,
          message: `${ISSUE}: the work-agent start now waits for something other than its containers: Agent ceiling reached`,
        });
        expect(lastData()).not.toHaveProperty('announced');
        expect(lastData()).not.toHaveProperty('announcedReason');

        spawn.mockResolvedValue(noNetwork);
        await tick(16);
        expect(emitFinalFailure).toHaveBeenCalledTimes(2);
        expect(lastData()).toMatchObject({ announced: true, announcedReason: 'docker-network' });
      });

      it.each(['start-in-flight', 'unreachable'])('keeps the row when the retry is refused as %s', async (skippedReason) => {
        await showRow();

        spawn.mockResolvedValue({ spawned: false, skippedReason, error: 'no answer about the containers' });
        await tick(8);
        expect(emitFinalRecovery).not.toHaveBeenCalled();
        expect(emitFinalFailure).toHaveBeenCalledOnce();
        expect(lastData()).toMatchObject({ skipReason: skippedReason, announced: true, announcedReason: 'docker-network' });
      });

      it('sends a replacement that was not delivered again', async () => {
        await showRow();

        spawn.mockResolvedValue(brokenContainers);
        emitFinalFailure.mockResolvedValueOnce(false);
        await tick(8);
        expect(lastData()).toMatchObject({ announced: true, announcedReason: 'docker-network' });
        await tick(16);
        expect(emitFinalFailure).toHaveBeenCalledTimes(3);
        expect(emitFinalFailure).toHaveBeenLastCalledWith(brokenRow);
        expect(lastData()).toMatchObject({ announced: true, announcedReason: 'containers' });
      });

      it('sends a removal that was not delivered again', async () => {
        await showRow();

        spawn.mockResolvedValue(refused);
        emitFinalRecovery.mockResolvedValueOnce(false);
        await tick(8);
        expect(lastData()).toMatchObject({ announced: true, announcedReason: 'docker-network' });
        await tick(16);
        expect(emitFinalRecovery).toHaveBeenCalledTimes(2);
        expect(lastData()).not.toHaveProperty('announced');
      });

      /** A newer request stays the last entry, and the pass 10 minutes later sends its start. */
      async function expectNewerRequestSurvives(): Promise<void> {
        expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.requested' });
        const calls = spawn.mock.calls.length;
        spawn.mockResolvedValue({ spawned: true, agentId: 'agent-pan-4155' });
        await tick(10);
        expect(spawn).toHaveBeenCalledTimes(calls + 1);
        expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.started' });
      }

      it('ends nothing when a newer start is requested while a stand-down takes the row out', async () => {
        await showRow();
        getAgentState.mockImplementation((id: string) => (
          id === 'agent-pan-4155' ? { id, status: 'stopped', stoppedAt: new Date(T0 + 7 * MINUTE).toISOString() } : null));
        emitFinalRecovery.mockImplementationOnce(async () => {
          deferred.recordHandoffRequested({ workspacePath: workspace, issueId: ISSUE });
          return true;
        });

        await expect(tick(8)).resolves.toEqual([`retryDeferredHandoffs: ${ISSUE} left a newer hand-off request alone`]);
        await expectNewerRequestSurvives();
      });

      it('appends nothing after a newer start requested while the retried spawn is refused', async () => {
        spawn.mockImplementationOnce(async () => {
          deferred.recordHandoffRequested({ workspacePath: workspace, issueId: ISSUE });
          return noNetwork;
        });

        await tick(2);
        await expectNewerRequestSurvives();
      });
    });
  });

  // PAN-6320: complete-planning defers a start-gate refusal over a live pane
  // with no running record. deacon-lite carries the reason, starts the agent
  // once the pane clears, and a give-up is still a visible stall.
  describe('a start-blocked deferral', () => {
    beforeEach(() => {
      deferred.recordHandoffDeferred({
        workspacePath: workspace,
        issueId: ISSUE,
        error: 'Agent agent-pan-4155 cannot start fresh: its pane is still live (no agent record).',
        httpStatus: 409,
        reason: 'start-blocked',
      });
    });

    it('starts the work agent once the live pane clears and names it', async () => {
      spawn.mockResolvedValueOnce({ spawned: true, agentId: 'agent-pan-4155' });

      await tick(2);

      expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.started', data: { attempt: 1 } });
      expect(emitActivity).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.stringContaining('after the live pane that blocked it cleared'),
      }));
    });

    // The deferral exists because agent-<issue> has a live pane with no
    // running record, so the inventory listing that pane must not end it.
    it('keeps retrying while the inventory lists agent-<issue> and no record says running', async () => {
      liveAgentInventory.mockResolvedValue({ backend: 'herdr', panes: [{ agentId: 'agent-pan-4155' }] });

      await tick(2);

      expect(spawn).toHaveBeenCalledTimes(1);
      expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.retried', data: { attempt: 1, reason: 'start-blocked' } });
    });

    it('stands down when the inventory lists the pane and the record says running', async () => {
      liveAgentInventory.mockResolvedValue({ backend: 'herdr', panes: [{ agentId: 'agent-pan-4155' }] });
      getAgentState.mockImplementation((id: string) => (id === 'agent-pan-4155' ? { id, status: 'running', startedAt: '2026-09-24T09:00:00.000Z' } : null));

      await tick(2);

      expect(spawn).not.toHaveBeenCalled();
      expect(handoffEntries().at(-1)).toMatchObject({ type: 'handoff.abandoned', data: { outcome: 'stood-down' } });
    });

    it('gives up after two hours as gave-up, even with the pane listed the whole time', async () => {
      liveAgentInventory.mockResolvedValue({ backend: 'herdr', panes: [{ agentId: 'agent-pan-4155' }] });
      spawn.mockResolvedValue({ spawned: false, skippedReason: 'guardrails', error: 'its pane is still live' });

      for (let minute = 0; minute < 125; minute += 1) await tick(1);

      const abandoned = handoffEntries().at(-1)!;
      expect(abandoned).toMatchObject({ type: 'handoff.abandoned', data: { outcome: 'gave-up' } });
      expect(appended.map((event) => event.type)).toContain('planning.failed');
    });
  });
});

describe('after a start in low-data mode (PAN-7396)', () => {
  beforeEach(() => beginStartHold('iPhone hotspot', T0 + 1));
  afterEach(() => resetStartHoldForTests());

  it('holds the hand-off past its window, then starts it once after the release', async () => {
    for (let hour = 0; hour < 4; hour += 1) await tick(60);
    expect(spawn).not.toHaveBeenCalled();
    expect(emitFinalFailure).not.toHaveBeenCalled();
    expect(heldStart()?.items).toEqual([{ kind: 'handoff', id: ISSUE, label: `Start the work agent of ${ISSUE}`, issueId: ISSUE }]);

    releaseStartHold();
    spawn.mockResolvedValue({ spawned: true, agentId: 'agent-pan-4155' });
    await tick();
    await tick();
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});
