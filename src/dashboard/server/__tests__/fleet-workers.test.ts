/** PAN-4651 WI-12 (D-4651-5, D-4651-12): starting a worker on any machine. */
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { BudgetPausedError } from '../../../lib/cloister/factory-limits-gate.js';
import type { MachineLink } from '../../../lib/anywhere/link-store.js';
import { fleetCaller, type FleetCaller, type FleetIssueStartDeps, type FleetWorkerDeps, handleFleetIssueStart, handleFleetWorker, handleFleetWorkerStop } from '../routes/fleet-work.js';
import { jsonResponse } from '../http-helpers.js';
import { readJsonResponse } from '../routes/machines-work.js';
import { WorkspaceCreateError } from '../services/typed-errors.js';
import type { FleetTarget } from '../services/fleet-target.js';

const DESK = { id: 'link-desk', environmentId: 'env-desk', label: 'desk', revokedAt: null } as MachineLink;
const REMOTE: FleetTarget = { ok: true, self: false, link: DESK, environmentId: 'env-desk', label: 'desk', reason: null };

function deps(target: FleetTarget, peer: { status: number; json: unknown } = { status: 200, json: { id: 'agent-pan-9-worker-4', cwd: '/w', branch: null } }) {
  const value: FleetWorkerDeps = {
    resolveTarget: vi.fn(async () => target),
    projectOrigin: () => null,
    thisLabel: async () => 'laptop',
    createLocal: vi.fn(),
    fetchPeer: vi.fn(async () => peer),
    refreshLinked: vi.fn(),
    issueOrigin: async (issueId) => (issueId.toUpperCase().startsWith('PAN-') ? { gitOrigin: 'github.com/eltmon/overdeck', projectKey: 'overdeck' } : null),
    startLocal: vi.fn(async () => ({ id: 'agent-pan-9-worker-1' })),
    allocate: vi.fn(async () => 'agent-pan-9-worker-2'),
    writeStandIn: vi.fn(async () => undefined),
    dropStandIn: vi.fn(async () => undefined),
    follow: vi.fn(),
    now: () => new Date('2026-11-01T12:00:00.000Z'),
  };
  return value;
}

function issueStartDeps(d: FleetWorkerDeps, spawn: FleetIssueStartDeps<never>['spawn'] = () => Effect.succeed(jsonResponse({}))): FleetIssueStartDeps<never> {
  return { ...d, spawn };
}

const startIssue = (issueId: string, raw: unknown, caller: FleetCaller, d: FleetIssueStartDeps<never>) =>
  Effect.runPromise(handleFleetIssueStart(issueId, raw, caller, d));

const BODY = { machine: 'desk', issueId: 'PAN-9', prompt: 'Run the suite.', parentId: 'agent-pan-9', readOnly: true };

describe('POST /api/fleet/workers (D-4651-5)', () => {
  it('a remote target creates a stand-in, calls the worker door and starts following', async () => {
    const d = deps(REMOTE);
    const answer = readJsonResponse(await handleFleetWorker(BODY, { actor: { agentId: 'agent-pan-9' } }, d));
    expect(answer).toEqual({ status: 200, body: { id: 'agent-pan-9-worker-2', machine: { environmentId: 'env-desk', label: 'desk', self: false }, reason: null, remote: true } });
    expect(d.fetchPeer).toHaveBeenCalledWith('env-desk', '/api/machines/work/workers', expect.objectContaining({
      body: { issueId: 'PAN-9', prompt: expect.stringMatching(/^Run the suite\.\n/), readOnly: true, gitOrigin: 'github.com/eltmon/overdeck', parentId: 'agent-pan-9' },
      actor: { agentId: 'agent-pan-9' },
    }));
    expect(d.writeStandIn).toHaveBeenCalledWith('agent-pan-9-worker-2', expect.objectContaining({
      environmentId: 'env-desk', remoteId: 'agent-pan-9-worker-4', parentId: 'agent-pan-9', state: 'running', lastSeq: 0,
    }));
    expect(d.follow).toHaveBeenCalledWith('agent-pan-9-worker-2');
  });

  it('a self target starts the worker locally with its parent', async () => {
    const d = deps({ ok: true, self: true, environmentId: 'env-laptop', label: 'laptop', reason: 'Auto → laptop (CPU pressure 1%, 8 GB free, 0 agents)' });
    const answer = readJsonResponse(await handleFleetWorker({ ...BODY, machine: 'auto' }, { actor: 'operator' }, d));
    expect(answer.body).toMatchObject({ id: 'agent-pan-9-worker-1', remote: false, reason: 'Auto → laptop (CPU pressure 1%, 8 GB free, 0 agents)' });
    expect(d.startLocal).toHaveBeenCalledWith(expect.objectContaining({ issueId: 'PAN-9', parentId: 'agent-pan-9', readOnly: true }));
    expect(d.allocate).not.toHaveBeenCalled();
  });

  it('answers a budget refusal of the local start with 409 (PAN-7866)', async () => {
    const d = deps({ ok: true, self: true, environmentId: 'env-laptop', label: 'laptop', reason: null });
    vi.mocked(d.startLocal).mockRejectedValue(new BudgetPausedError('PAN-1', [{
    holdId: 'h1', kind: 'run', scopeKey: 'run:PAN-1', reason: 'reservation-short',
    detail: { metric: 'usd', settled: 49, inFlight: 0, limit: 50, estimate: 2, launch: 'worker agent-pan-1-worker-2', launchRole: 'worker' },
  }], ['reservation-short']));
    const answer = readJsonResponse(await handleFleetWorker({ ...BODY, machine: 'auto' }, { actor: 'operator' }, d));
    expect(answer).toMatchObject({ status: 409, body: { code: 'budget-paused', holdIds: ['h1'], reasons: ['reservation-short'], error: expect.stringContaining('PAN-1 cannot start worker agent-pan-1-worker-2: its run budget is $1.00 short') } });
  });

  it('a refused door drops the stand-in and passes the refusal through', async () => {
    const d = deps(REMOTE, { status: 404, json: { code: 'project-missing', gitOrigin: 'github.com/eltmon/overdeck', machine: 'desk' } });
    const answer = readJsonResponse(await handleFleetWorker(BODY, { actor: 'operator' }, d));
    expect(answer.status).toBe(404);
    expect(d.dropStandIn).toHaveBeenCalledWith('agent-pan-9-worker-2');
    expect(d.writeStandIn).not.toHaveBeenCalled();
    expect(d.follow).not.toHaveBeenCalled();
  });

  it('stops a stand-in through its owner and marks it stopped; a local id answers 404', async () => {
    const standIn = {
      v: 1 as const, environmentId: 'env-desk', label: 'desk', remoteId: 'agent-pan-9-worker-4', parentId: null, issueId: 'PAN-9', createdAt: 'x',
      state: 'running' as const, lastSeq: 1, lastSeenAt: null, lastAssistantMessage: null, idleAgeMs: null, unreachableSince: null,
    };
    const write = vi.fn(async () => undefined);
    const fetchPeer = vi.fn(async () => ({ status: 200, json: { stopped: true } }));
    const answer = readJsonResponse(await handleFleetWorkerStop('agent-pan-9-worker-2', { actor: 'operator' }, { read: async () => standIn, write, fetchPeer }));
    expect(answer).toEqual({ status: 200, body: { stopped: true } });
    expect(fetchPeer).toHaveBeenCalledWith('env-desk', '/api/workers/agent-pan-9-worker-4/stop', expect.objectContaining({ method: 'POST', actor: 'operator' }));
    expect(write).toHaveBeenCalledWith('agent-pan-9-worker-2', { ...standIn, state: 'stopped' });
    expect(readJsonResponse(await handleFleetWorkerStop('agent-pan-9-worker-1', { actor: 'operator' }, { read: async () => null, write, fetchPeer })).status).toBe(404);
  });

  it('starts an issue on a linked machine through its door; this machine answers use-local-start', async () => {
    const d = deps(REMOTE, { status: 200, json: { issueId: 'PAN-9', agentId: 'agent-pan-9' } });
    const answer = readJsonResponse(await startIssue('PAN-9', { machine: 'desk', model: 'claude-opus-5-5' }, { actor: 'operator' }, issueStartDeps(d)));
    expect(answer).toEqual({ status: 200, body: { issueId: 'PAN-9', agentId: 'agent-pan-9', machine: { environmentId: 'env-desk', label: 'desk', self: false }, reason: null } });
    expect(d.fetchPeer).toHaveBeenCalledWith('env-desk', '/api/machines/work/issues/PAN-9/start', expect.objectContaining({ body: { model: 'claude-opus-5-5', gitOrigin: 'github.com/eltmon/overdeck' } }));
    const self = readJsonResponse(await startIssue('PAN-9', {}, { actor: 'operator' }, issueStartDeps(deps({ ok: true, self: true, environmentId: 'env-laptop', label: 'laptop', reason: null }))));
    expect(self).toMatchObject({ status: 400, body: { code: 'use-local-start' } });
    const missing = readJsonResponse(await startIssue('PAN-9', { machine: 'desk' }, { actor: 'operator' }, issueStartDeps(deps(REMOTE, { status: 404, json: { code: 'project-missing', gitOrigin: 'github.com/eltmon/overdeck' } }))));
    expect((missing.body as { error: string }).error).toBe('desk has no project for github.com/eltmon/overdeck. Add it with: pan machines add-project laptop overdeck --to desk');
  });

  it('a token caller starts an issue on this machine through spawn (PAN-4938 D-8)', async () => {
    const SELF: FleetTarget = { ok: true, self: true, environmentId: 'env-laptop', label: 'laptop', reason: null };
    const spawn = vi.fn((_input: { body: Record<string, unknown>; internalRequest: false }) => Effect.succeed(jsonResponse({ ok: true })));
    const answer = readJsonResponse(await startIssue('PAN-9', { model: 'm' }, { actor: 'operator', viaToken: true }, issueStartDeps(deps(SELF), spawn)));
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith({ body: { issueId: 'PAN-9', model: 'm' }, internalRequest: false });
    expect(answer).toEqual({ status: 200, body: { issueId: 'PAN-9', agentId: 'agent-pan-9', machine: { environmentId: 'env-laptop', label: 'laptop', self: true }, reason: null } });

    const refused = vi.fn(() => Effect.succeed(jsonResponse({ error: 'PAN-9 is not planned' }, { status: 422 })));
    const passed = readJsonResponse(await startIssue('PAN-9', {}, { actor: 'operator', viaToken: true }, issueStartDeps(deps(SELF), refused)));
    expect(passed).toEqual({ status: 422, body: { error: 'PAN-9 is not planned' } });
  });

  it('a dying spawn resolves to a logged 500 with its message (PAN-5489)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const SELF: FleetTarget = { ok: true, self: true, environmentId: 'env-laptop', label: 'laptop', reason: null };
      const dies = () => Effect.die(new Error('workspace boom'));
      const answer = readJsonResponse(await startIssue('PAN-9', {}, { actor: 'operator', viaToken: true }, issueStartDeps(deps(SELF), dies)));
      expect(answer).toEqual({ status: 500, body: { error: 'workspace boom' } });
      expect(errorSpy.mock.calls.some((call) => String(call[0]).includes('workspace boom'))).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('a WorkspaceCreateError from spawn resolves to a logged 500 naming the failed step (PAN-5489)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const SELF: FleetTarget = { ok: true, self: true, environmentId: 'env-laptop', label: 'laptop', reason: null };
      const fails = () => Effect.fail(new WorkspaceCreateError({ id: 'PAN-9', message: 'Hume EVI config setup failed: x' }));
      const answer = readJsonResponse(await startIssue('PAN-9', {}, { actor: 'operator', viaToken: true }, issueStartDeps(deps(SELF), fails)));
      expect(answer.status).toBe(500);
      expect((answer.body as { error: string }).error).toContain('Hume EVI config setup failed: x');
      expect(errorSpy.mock.calls.some((call) => String(call[0]).includes('Hume EVI config setup failed: x'))).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('ac4 (PAN-4743): resolveTarget receives no spawn argument for machine: fly', async () => {
    const dWorker = deps(REMOTE);
    await handleFleetWorker({ ...BODY, machine: 'fly' }, { actor: 'operator' }, dWorker);
    expect(dWorker.resolveTarget).toHaveBeenCalledWith('fly', 'github.com/eltmon/overdeck', []);

    const dIssueStart = deps(REMOTE, { status: 200, json: { issueId: 'PAN-9', agentId: 'agent-pan-9' } });
    await startIssue('PAN-9', { machine: 'fly' }, { actor: 'operator' }, issueStartDeps(dIssueStart));
    expect(dIssueStart.resolveTarget).toHaveBeenCalledWith('fly', 'github.com/eltmon/overdeck', []);
  });
});

describe('fleetCaller (PAN-4938 D-9, D-10)', () => {
  it('an agent-kind token acts as its agent; a plain token as the operator; both carry viaToken', () => {
    expect(fleetCaller({ kind: 'token', tokenId: 'k', scopes: ['operate'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' }, undefined))
      .toMatchObject({ actor: { agentId: 'agent-pan-1' }, ceiling: ['operate'], viaToken: true });
    expect(fleetCaller({ kind: 'token', tokenId: 'k', scopes: ['operate'] }, undefined))
      .toMatchObject({ actor: 'operator', ceiling: ['operate'], viaToken: true });
  });

  it('no credential with an operator sender carries no viaToken', () => {
    const caller = fleetCaller(null, 'conv-operator-123');
    expect(caller).toEqual({ actor: 'operator', mayCreateFly: false });
    expect(caller).not.toHaveProperty('viaToken');
  });
});
