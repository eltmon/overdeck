/** PAN-7866: a review is reserved as one group before any reviewer starts or stops. */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentState } from '../../agents/agent-state-read.js';
import { type BudgetFixture, budgetFixture, type FixtureOptions } from './factory-limits-fixture.js';

const model = 'claude-opus-5-5';
const PARENT = 'agent-demo-1-review';
const RUN = `${PARENT}-abc12345`;
const LANES = ['security', 'correctness', 'performance', 'requirements'].map((lane) => `${PARENT}-${lane}`);
const T0 = Date.parse('2026-12-14T12:00:00.000Z');
const MINUTE = 60_000;

const world = vi.hoisted(() => ({
  live: new Set<string>(),
  saved: new Map<string, Record<string, unknown>>(),
  spawnRun: vi.fn(),
  resumeAgent: vi.fn(),
  stopAgent: vi.fn(),
  wipeAgentStateDirs: vi.fn(),
  removeAgentStateDir: vi.fn(),
  closePane: vi.fn(),
  clearFeedbackFiles: vi.fn(),
  messageAgent: vi.fn(),
}));

vi.mock('../../agents.js', () => ({
  spawnRun: world.spawnRun,
  resumeAgent: world.resumeAgent,
  stopAgent: (id: string) => Effect.sync(() => { world.stopAgent(id); }),
  wipeAgentStateDirs: world.wipeAgentStateDirs,
  saveAgentState: () => Effect.void,
  getAgentState: (id: string) => world.saved.get(id) ?? null,
  getLatestSessionId: (id: string) => (world.saved.has(id) ? 'session-1' : undefined),
  messageAgent: world.messageAgent,
  listAgentStates: () => [],
}));
// Vitest answers all but the first of several concurrent `import('../agents.js')` calls, as the lanes make,
// with the original module. These mocks stand behind it, so that no lane reaches a real launch.
vi.mock('../../agents/spawn.js', () => ({ spawnRun: world.spawnRun }));
vi.mock('../../agents/resume.js', () => ({ resumeAgent: world.resumeAgent }));
vi.mock('../../agents/termination.js', () => ({ stopAgent: (id: string) => Effect.sync(() => { world.stopAgent(id); }) }));
vi.mock('../../agents/messaging.js', () => ({ messageAgent: world.messageAgent }));
vi.mock('../../agents/agent-state.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../agents/agent-state.js')>(),
  getAgentState: (id: string) => world.saved.get(id) ?? null,
}));
vi.mock('../../agents/liveness.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../agents/liveness.js')>(),
  isAlive: async (id: string) => (world.live.has(id) ? { alive: true, paneAlive: true } : { alive: false, reason: 'no-session' }),
}));
vi.mock('../../agents/provider-env.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../agents/provider-env.js')>(),
  determineModel: () => 'claude-opus-5-5',
}));
vi.mock('../../agents/state-dir-removal.js', () => ({ removeAgentStateDir: world.removeAgentStateDir }));
vi.mock('../../config-yaml.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config-yaml.js')>(),
  resolveModel: () => 'claude-opus-5-5',
}));
vi.mock('../../overdeck/agents.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../overdeck/agents.js')>(),
  listAgentIdsByPrefix: () => [...world.live],
}));
vi.mock('../../tmux.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../tmux.js')>(),
  listSessionNames: () => Effect.succeed([]),
}));
vi.mock('../../terminal-backends/launch.js', () => ({
  closeAgentPaneDetailed: world.closePane,
  agentPaneExists: async (id: string) => world.live.has(id),
}));
vi.mock('../../activity-logger.js', () => ({ emitActivityEntry: vi.fn() }));
vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));
vi.mock('../../github-pr-lookup.js', () => ({ branchPullRequestsOnce: () => vi.fn() }));
vi.mock('../../deft/issue-pipeline.js', () => ({ isDeftPipelineIssue: async () => false }));
vi.mock('../../workspace-manager/external-review-worktree.js', () => ({ recheckExternalReviewWorktree: async () => null }));
vi.mock('../issue-closed.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../issue-closed.js')>()),
  askIssueState: async () => 'open' as const,
}));
vi.mock('../merge-verification.js', () => ({ shouldSkipDispatchAsMerged: async () => ({ skip: false }) }));
vi.mock('../review-conflict-check.js', () => ({ conflictDeferral: async () => null }));
vi.mock('../review-context.js', () => ({ buildReviewContext: async () => ({ changedFiles: [] }), formatTier1Summary: () => 'context' }));
vi.mock('../review-run-head.js', () => ({ deriveReviewRunHead8: async () => 'abc12345' }));
vi.mock('../review-rounds.js', () => ({ resolveReviewParentRunState: async (state: unknown) => state }));
vi.mock('../reviewed-heads-record.js', () => ({ recordReviewDispatch: async () => undefined }));
vi.mock('../feedback-writer.js', () => ({ clearFeedbackFiles: world.clearFeedbackFiles }));

let fx: BudgetFixture | undefined;
let workspace: string;

/** Starts an agent the way the real launch doors do: past the budget gate, or not at all. */
async function launch(id: string): Promise<void> {
  const { admitAgentRelaunch } = await import('../factory-limits-gate.js');
  await admitAgentRelaunch({ state: { id, role: 'review', workspace }, issueId: 'DEMO-1', model });
  world.live.add(id);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
  vi.setSystemTime(T0);
  vi.clearAllMocks();
  world.live.clear();
  world.saved.clear();
  world.spawnRun.mockImplementation(async (_issue: string, _role: string, options: { subRole?: string }) => {
    const id = options.subRole ? `${PARENT}-${options.subRole}` : PARENT;
    await launch(id);
    return { id, model };
  });
  world.resumeAgent.mockImplementation(async (id: string) => {
    await launch(id);
    return { success: true };
  });
  world.closePane.mockImplementation(async (id: string) => {
    world.live.delete(id);
    return { outcome: 'closed' };
  });
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});

afterEach(() => {
  fx?.cleanup();
  fx = undefined;
  vi.useRealTimers();
});

async function fixture(maxUsd: number, options: FixtureOptions = {}): Promise<BudgetFixture> {
  fx = await budgetFixture({ enforce: true, reserveUsd: 2, projectBudget: { period: 'day', max_usd: maxUsd }, ...options });
  workspace = fx.workspace('DEMO-1');
  await vi.importActual('../../agents.js'); // loaded before the fake clock moves
  return fx;
}

async function review(options: { force?: boolean; reviewMode?: 'full' | 'quick' } = {}) {
  const { spawnReviewRoleForIssue } = await import('../review-agent.js');
  let done = false;
  const run = Effect.runPromise(spawnReviewRoleForIssue({ issueId: 'DEMO-1', workspace, branch: 'feature/demo-1', reviewMode: 'full', ...options }))
    .finally(() => { done = true; });
  // The clock moves only for a waiting timer, never for a module that is still loading.
  while (!done) await (vi.getTimerCount() > 0 ? vi.advanceTimersByTimeAsync(100) : new Promise((resolve) => { setImmediate(resolve); }));
  return run;
}

/** A finished launch of the parent for `runId`, with a session that can be resumed. */
function savedParent(runId = RUN): AgentState {
  const state = { id: PARENT, issueId: 'DEMO-1', role: 'review', status: 'stopped', model, workspace, reviewRunId: runId };
  world.saved.set(PARENT, state);
  return state as unknown as AgentState;
}

function reported(...lanes: string[]): void {
  const dir = join(workspace, '.pan', 'review', RUN);
  mkdirSync(dir, { recursive: true });
  for (const lane of lanes) writeFileSync(join(dir, `${lane}.md`), 'report');
}

function open(fx: BudgetFixture): string[] {
  return (fx.infra.getOverdeckDatabase().prepare("SELECT agent_id AS id FROM budget_launches WHERE status = 'open' ORDER BY rowid").all() as Array<{ id: string }>).map((row) => row.id);
}

function grant(fx: BudgetFixture, usd: number): void {
  fx.infra.getOverdeckDatabase().prepare("INSERT INTO budget_grants VALUES ('g1', ?, 'usd', ?, 'test', 'room', 0)").run(fx.store.listOpenHolds()[0]!.scopeKey, usd);
}

function expectNothingTouched(): void {
  for (const action of [world.spawnRun, world.resumeAgent, world.stopAgent, world.closePane, world.wipeAgentStateDirs, world.removeAgentStateDir, world.clearFeedbackFiles]) {
    expect(action).not.toHaveBeenCalled();
  }
}

describe('the review door', () => {
  it.each([{ force: true }, { force: false }])('refuses a review that fits only in part and leaves live reviewers alone (force: $force)', async ({ force }) => {
    const fx = await fixture(7);
    savedParent(`${PARENT}-0ld0head`);
    for (const id of [PARENT, ...LANES]) world.live.add(id);

    const result = await review({ force });

    expect(result).toMatchObject({ success: false, gated: true });
    expect(result.message).toContain('DEMO-1 cannot start the review (5 reviewers): its project budget is $3.00 short (needs $10.00, $7.00 of $7.00 is free)');
    expectNothingTouched();
    expect(fx.count('budget_launches')).toBe(0);
    expect(fx.store.listOpenHolds()).toMatchObject([{ reason: 'reservation-short', detail: { launch: 'the review (5 reviewers)', launchRole: 'review', estimate: 10 } }]);
  });

  it('reserves all five before the first starts, and a lane that retries keeps its reservation', async () => {
    const fx = await fixture(10);
    const spawn = world.spawnRun.getMockImplementation()!;
    let atFirstStart: string[] | undefined;
    let contended = 0;
    world.spawnRun.mockImplementation(async (issue: string, role: string, options: { subRole?: string }) => {
      atFirstStart ??= open(fx);
      const state = await spawn(issue, role, options);
      if (options.subRole === 'security' && contended++ === 0) {
        world.live.delete(state.id);
        throw new Error(`agents-db:${state.id}: database is locked`);
      }
      return state;
    });

    expect(await review()).toMatchObject({ success: true });

    expect(atFirstStart).toEqual([PARENT, ...LANES]);
    expect(world.messageAgent).not.toHaveBeenCalled();
    expect(contended).toBe(2);
    expect(open(fx)).toEqual([PARENT, ...LANES]);
    expect(fx.count('budget_launches')).toBe(5);
    expect(fx.store.listOpenHolds()).toEqual([]);
  });

  it('counts only the parent and the missing lanes when it resumes the same run', async () => {
    const fx = await fixture(6);
    savedParent();
    reported('security', 'correctness');

    expect(await review()).toMatchObject({ success: true });

    expect(world.resumeAgent).toHaveBeenCalledTimes(1);
    expect(open(fx)).toEqual([PARENT, `${PARENT}-performance`, `${PARENT}-requirements`]);
  });

  it('asks for the other lanes before it wipes a parent that could not be resumed', async () => {
    const fx = await fixture(6);
    savedParent();
    reported('security', 'correctness');
    world.resumeAgent.mockResolvedValue({ success: false, error: 'no session' });

    expect(await review()).toMatchObject({ success: false, gated: true });

    expect(world.wipeAgentStateDirs).not.toHaveBeenCalled();
    expect(world.spawnRun).not.toHaveBeenCalled();
    expect(open(fx)).toEqual([]);
  });

  it('gives back the reservations of reviewers that did not start', async () => {
    const fx = await fixture(10);
    world.spawnRun.mockRejectedValue(new Error('stack is unhealthy'));
    expect(await review()).toMatchObject({ success: false, error: 'stack is unhealthy' });
    expect(fx.count('budget_launches', "settle_reason = 'launch-failed'")).toBe(5);
  });

  it('reserves one reviewer in quick mode', async () => {
    const fx = await fixture(2);
    expect(await review({ reviewMode: 'quick' })).toMatchObject({ success: true });
    expect(open(fx)).toEqual([PARENT]);
  });

  it('writes nothing with enforcement off', async () => {
    const fx = await fixture(1, { enforce: undefined });
    expect(await review()).toMatchObject({ success: true });
    expect(world.messageAgent).not.toHaveBeenCalled();
    expect(world.spawnRun).toHaveBeenCalledTimes(5);
    expect(fx.count('budget_launches')).toBe(0);
  });
});

describe('review recoveries', () => {
  it('launches no lane when the missing ones do not all fit', async () => {
    const fx = await fixture(3);
    savedParent();
    reported('security', 'correctness');
    const { recoverMissingConvoyReviewers } = await import('../review-convoy.js');

    expect(await recoverMissingConvoyReviewers('DEMO-1')).toMatchObject({ success: false, budgetHeld: true });

    expectNothingTouched();
    expect(fx.store.listOpenHolds()).toMatchObject([{ detail: { launch: 'the review (2 reviewers)' } }]);
  });

  it('keeps a dead synthesis parent as it is', async () => {
    await fixture(1);
    savedParent();
    const { redispatchReviewSynthesis } = await import('../review-synthesis-recovery.js');
    expect(await redispatchReviewSynthesis('DEMO-1', { workspace, runId: RUN })).toMatchObject({ success: false, held: true });
    expectNothingTouched();
  });

  it('leaves a silent reviewer alone until its whole review fits', async () => {
    const fx = await fixture(7);
    const state = { ...savedParent(), status: 'running', reviewDispatchedAt: new Date(T0 - 20 * MINUTE).toISOString() } as AgentState;
    world.live.add(PARENT);
    const { recoverSilentReviewers } = await import('../silent-reviewer-recovery.js');
    const { readPipelineJournal } = await import('../pipeline-journal.js');
    const { reserveReviewRestart } = await import('../review-budget.js');
    const redispatchParent = vi.fn(async () => ({ success: true, message: 'ok' }));
    const deps = {
      listReviewStates: () => [state], readState: () => state, transcriptActivityMs: async () => null, reportMtimeMs: () => null,
      currentRunId: async () => RUN, stallMs: () => 15 * MINUTE, getIssuePause: () => ({ status: 'unpaused' as const }), resumeGateAllows: () => true,
      reserveBudget: async () => await reserveReviewRestart({ issueId: 'DEMO-1', workspace, runId: RUN, subRole: undefined }, async () => 'full') === null,
      redispatchParent, surfaceNeedsYou: vi.fn(async () => undefined),
    };

    expect(await recoverSilentReviewers(T0, deps)).toEqual([]);
    expect(redispatchParent).not.toHaveBeenCalled();
    expect(readPipelineJournal(workspace)).toEqual([]);

    grant(fx, 3);
    expect(await recoverSilentReviewers(T0 + MINUTE, deps)).toHaveLength(1);
    expect(redispatchParent).toHaveBeenCalledTimes(1);
    expect(open(fx)).toEqual([PARENT, ...LANES]);
  });
});

it('keeps the report of a single reviewer that its budget refuses, and promises no automatic start', async () => {
  const fx = await fixture(1);
  savedParent();
  reported('security');
  const { spawnReviewSubRoleForIssue } = await import('../review-convoy.js');
  const { reviewBudgetHold } = await import('../review-budget.js');
  const result = await spawnReviewSubRoleForIssue({ issueId: 'DEMO-1', workspace, subRole: 'security', runId: RUN });
  expect(result).toMatchObject({ success: false, budgetHeld: true, message: expect.stringContaining('DEMO-1 cannot start the security reviewer: its project budget is $1.00 short') });
  expectNothingTouched();
  expect(existsSync(join(workspace, '.pan', 'review', RUN, 'security.md'))).toBe(true);
  expect(fx.store.listOpenHolds()).toMatchObject([{ detail: { launchRole: 'reviewer' } }]);
  expect(reviewBudgetHold('DEMO-1')).toBeNull();
});

it('reserves with a silent reviewer the other lanes that its recovery starts, and no live one', async () => {
  const fx = await fixture(6);
  reported('requirements');
  world.live.add(LANES[2]!);
  const { reserveReviewRestart } = await import('../review-budget.js');
  expect(await reserveReviewRestart({ issueId: 'DEMO-1', workspace, runId: RUN, subRole: 'security' }, async () => 'full')).toBeNull();
  expect(open(fx)).toEqual([LANES[0], LANES[1]]);
});

describe('reviewBudgetHold', () => {
  it('names an open hold that refuses the review, and no other', async () => {
    const fx = await fixture(1);
    const { reviewBudgetHold } = await import('../review-budget.js');
    const { admitAgentRelaunch } = await import('../factory-limits-gate.js');
    await expect(admitAgentRelaunch({ state: { id: 'agent-demo-1-worker-1', role: 'worker', workspace }, issueId: 'DEMO-1', model })).rejects.toThrow('short');
    expect(reviewBudgetHold('DEMO-1')).toBeNull();

    await review({ reviewMode: 'quick' });
    expect(reviewBudgetHold('DEMO-1')).toContain('reservation-short');
    expect(reviewBudgetHold('DEMO-2')).toBeNull();

    fx.cost('DEMO-2', 1);
    await review({ reviewMode: 'quick' });
    expect(reviewBudgetHold('DEMO-2')).toContain('spend-exhausted');
  });
});
