/**
 * PAN-7128 WI-17: remote starts, swarm and strikes depend on pushing, so they
 * refuse an operator-push issue before any machine, worktree or branch exists.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import type { Ora } from 'ora';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  operator: true,
  startFlyWorkAgent: vi.fn(),
  exitCodes: [] as number[],
}));
vi.mock('../../../lib/projects/push-policy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/projects/push-policy.js')>();
  return {
    ...actual,
    operatorPushWorkflowRefusal: (issueId: string) => (mocks.operator
      ? `push_policy is operator for ${issueId}: only the operator pushes its branch or opens its pull request. Start it with pan start ${issueId} on this machine.`
      : null),
  };
});
vi.mock('../../../dashboard/server/services/fly-work-agent-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../dashboard/server/services/fly-work-agent-service.js')>()),
  startFlyWorkAgent: mocks.startFlyWorkAgent,
}));
vi.mock('../../../dashboard/server/channel-peer.js', () => ({ channelOfRequest: () => null }));
vi.mock('../../../dashboard/server/routes/dashboard-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../dashboard/server/routes/dashboard-auth.js')>()),
  rejectUnsafeDashboardMutationRequest: () => null,
}));
vi.mock('../../exit.js', () => ({ exitCli: async (code: number) => { mocks.exitCodes.push(code); } }));

import { startRemoteWorkAgent, type StartRemoteDeps } from '../start-remote.js';
import { remoteWorkAgentsRouteLayer } from '../../../dashboard/server/routes/remote-work-agents.js';
import { swarmCommand, swarmResetCommand } from '../swarm.js';
import { swarmDispatchCommand } from '../swarm-gates.js';
import { strikeCommand } from '../strike.js';

const REFUSAL = 'push_policy is operator for PAN-1: only the operator pushes its branch or opens its pull request. Start it with pan start PAN-1 on this machine.';

class Exit extends Error {
  constructor(readonly code: number) { super(`exit ${code}`); }
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.operator = true;
  mocks.exitCodes = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('pan start --remote (PAN-7128)', () => {
  it('exits non-zero with the refusal before any push or machine (ac1)', async () => {
    const spinner = { text: '', fail: vi.fn(), succeed: vi.fn(), info: vi.fn() };
    const deps = {
      loadConfig: vi.fn(() => ({ remote: {} })),
      findLegacyWorkspace: vi.fn(() => null),
      hasLocalWorktree: vi.fn(() => true),
      pushBranch: vi.fn(async () => ({ pushed: true })),
      branchOnOrigin: vi.fn(async () => true),
      dashboardBase: () => 'http://localhost:3011',
      post: vi.fn(),
      markInProgress: vi.fn(async () => undefined),
      exit: vi.fn(async (code: number): Promise<never> => { throw new Exit(code); }),
      log: () => {},
    } satisfies StartRemoteDeps;

    await expect(startRemoteWorkAgent('PAN-1', { model: '' }, spinner as unknown as Ora, { projectRoot: '/p' }, deps)).rejects.toMatchObject({ code: 1 });
    expect(spinner.fail).toHaveBeenCalledWith(REFUSAL);
    expect(deps.pushBranch).not.toHaveBeenCalled();
    expect(deps.post).not.toHaveBeenCalled();
  });
});

describe('POST /api/remote/work-agents (PAN-7128)', () => {
  it('answers 409 with the refusal and starts no machine (ac2)', async () => {
    const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/remote/work-agents', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ issueId: 'PAN-1' }),
    }));
    const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(remoteWorkAgentsRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
    const body = JSON.parse(new TextDecoder().decode((response.body as { body: Uint8Array }).body));
    expect(response.status).toBe(409);
    expect(body).toEqual({ error: 'push-policy-operator', message: REFUSAL });
    expect(mocks.startFlyWorkAgent).not.toHaveBeenCalled();
  });
});

describe('pan swarm, swarm dispatch, swarm reset and strike (PAN-7128 ac3)', () => {
  const swarmDeps = () => {
    const errors: string[] = [];
    const deps = {
      console: { error: (line: string) => errors.push(line), log: () => {} },
      ensureWorkspace: vi.fn(),
      resolveProjectFromIssueSync: vi.fn(),
    };
    return { deps, errors };
  };

  it('refuses pan swarm before loading the plan or making a worktree', async () => {
    const { deps, errors } = swarmDeps();
    expect(await swarmCommand('PAN-1', deps as never)).toEqual({ ok: false, actions: [] });
    expect(errors.join('\n')).toContain(REFUSAL);
    expect(deps.ensureWorkspace).not.toHaveBeenCalled();
  });

  it('refuses pan swarm dispatch and pan swarm reset', async () => {
    const dispatch = swarmDeps();
    expect(await swarmDispatchCommand('PAN-1', {}, dispatch.deps as never)).toEqual({ ok: false, actions: [] });
    expect(dispatch.deps.ensureWorkspace).not.toHaveBeenCalled();
    const reset = swarmDeps();
    expect(await swarmResetCommand('PAN-1', {}, reset.deps as never)).toEqual({ ok: false });
    expect(reset.deps.resolveProjectFromIssueSync).not.toHaveBeenCalled();
    expect(reset.errors.join('\n')).toContain(REFUSAL);
  });

  it('refuses pan strike with exit 1', async () => {
    await strikeCommand(['PAN-1']);
    expect(mocks.exitCodes).toEqual([1]);
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain(REFUSAL);
  });
});
