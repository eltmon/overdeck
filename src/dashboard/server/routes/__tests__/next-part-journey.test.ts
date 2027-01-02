/**
 * PAN-8466: the whole way of a ticket in two parts, from the merge of the first to the work agent of
 * the second, and that a ticket with one part stays as it was. Git, the agent records, the journal,
 * the plan files and the body of `POST /api/agents` are real; the forge, the terminal, the start of
 * the planner and the launch of the work agent are not.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { BackendPane } from '@overdeck/contracts';
import { Effect } from 'effect';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// projects.ts reads OVERDECK_HOME when it loads.
const home = await vi.hoisted(async () => {
  const { mkdtempSync, realpathSync, writeFileSync: write } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = realpathSync(mkdtempSync(`${tmpdir()}/pan-8466-journey-`));
  process.env.OVERDECK_HOME = dir;
  Object.assign(process.env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  });
  write(`${dir}/projects.yaml`, `projects:
  demo:
    name: demo
    path: ${dir}/demo
    issue_prefix: DEMO
    github_repo: o/demo
    workspace:
      docker:
        compose_template: template
`);
  return dir;
});
const world = vi.hoisted(() => ({
  live: new Set<string>(),
  /** Whether the Docker stack of the workspace runs. */
  stack: true,
  mergedPr: 0,
  launch: vi.fn(async (_command: { args: string[] }) => 'activity-1'),
}));

vi.mock('../../../../lib/activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/activity-logger.js')>()),
  emitActivityEntry: vi.fn(), emitActivityTts: vi.fn(), emitFinalFailure: vi.fn(async () => true),
}));
// The terminal: who has a live pane.
vi.mock('../../../../lib/agents/liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents/liveness.js')>()),
  isAlive: async (id: string) => (world.live.has(id) ? { alive: true } : { alive: false, reason: 'no-session' }),
}));
vi.mock('../../../../lib/tmux.js', async (importOriginal) => {
  const { Effect: E } = await import('effect');
  return { ...(await importOriginal<typeof import('../../../../lib/tmux.js')>()), sessionExists: () => E.succeed(false), killSession: () => E.void };
});
// The forge.
vi.mock('../../../../lib/cloister/pr-facts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/cloister/pr-facts.js')>()),
  getPrFacts: async () => ({ merged: true, number: world.mergedPr, changesRequested: false }),
}));
// The host: its model providers, its load and its containers.
vi.mock('../../../../lib/agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents.js')>()),
  determineModel: () => 'claude-sonnet-4-6', getProviderAuthMode: async () => 'api',
}));
vi.mock('../../../../lib/provider-health.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/provider-health.js')>()), validateProviderHealth: async () => undefined,
}));
vi.mock('../../../../lib/codex/subscription-spawn-gate.js', () => ({ codexSubscriptionSpawnBlock: async () => null }));
vi.mock('../../../../lib/cloister/cpu-pressure.js', () => ({ assessCpuPressure: async () => null }));
vi.mock('../../services/system-health-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/system-health-service.js')>()), getSystemHealthSnapshot: async () => ({}),
}));
// The stack gate and the guard of the rebuild are real. Docker's own work begins with the stack lock.
vi.mock('../../../../lib/workspace/stack-restore.js', () => ({
  restoreReclaimedStackForSpawn: async () => null,
  stackLockPath: () => 'lock',
  withStackLock: async () => { world.stack = true; return { success: true }; },
}));
vi.mock('../../../../lib/workspace/disk-cost.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/workspace/disk-cost.js')>()), resolveIssueStackDiskHold: async () => null,
}));
vi.mock('../../../../lib/workspace/stack-health.js', async (importOriginal) => {
  const { Effect: E } = await import('effect');
  return {
    ...(await importOriginal<typeof import('../../../../lib/workspace/stack-health.js')>()),
    getWorkspaceStackHealth: () => E.sync(() => (world.stack ? { healthy: true, reasons: [] } : { healthy: false, reasons: ['No Docker containers found'] })),
  };
});
vi.mock('../agents/shared.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agents/shared.js')>()),
  evaluateSpawnGuardrails: () => ({ blocked: false, requiresAcknowledgement: false, status: 200, warnings: [] }),
  getIssueDataService: () => ({ getIssues: () => [], patchIssue: vi.fn() }),
  invalidateAgentsCache: vi.fn(),
  spawnPanCommandDetached: world.launch,
  updateRegistryForAgentStart: vi.fn(),
}));

import { evaluatePlanIntegrityGate } from '../../../../lib/cloister/plan-integrity-run.js';
import { appendPipelineEntry, readPipelineJournal } from '../../../../lib/cloister/pipeline-journal.js';
import { POST_MERGE_PAUSE_REASON, releaseMergedIssueAgents } from '../../../../lib/cloister/post-merge-agent-release.js';
import { getAgentState, type AgentState } from '../../../../lib/agents/agent-state-read.js';
import { saveAgentStateSync } from '../../../../lib/agents/agent-state.js';
import { deriveIssueState, loadIssueStateFacts, prFromGhRow } from '../../../../lib/overdeck/derived-issue-state.js';
import { requestNextPart } from '../../../../lib/overdeck/next-part-door.js';
import { completePlanningArtifacts, completePlanningAutoSpawn } from '../../../../lib/overdeck/planning-promotion.js';
import { commitCompletePlanningForPolicy } from '../../../../lib/overdeck/planning-workspace-git.js';
import type { GhPrRow } from '../../../../lib/overdeck/pr-listing.js';
import { buildPlanningPrompt, type PlanningIssue } from '../../../../lib/planning/spawn-planning-session.js';
import { appendSessionIdToHistory, readLatestIndexedSessionId } from '../../../../lib/session-history.js';
import { readItemStatuses, setItemStatus } from '../../../../lib/xbrief/continue-state.js';
import { findPlanSync, readPlanSync } from '../../../../lib/xbrief/io.js';
import type { XBriefDocument } from '../../../../lib/xbrief/types.js';
import { ReadModelService } from '../../read-model.js';
import { EventStoreService } from '../../services/domain-services.js';
import { IssueLifecycle } from '../../services/issue-lifecycle.js';
import { spawnIssueAgentForRoute } from '../agents/spawn-issue.js';

const project = join(home, 'demo');
let number = 0;
let issue: string;
let agentId: string;
let ws: string;
let row: GhPrRow;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const requests = () => readPipelineJournal(ws).filter(({ type }) => type === 'part.next-requested');
const planItems = () => readPlanSync(findPlanSync(ws)!).plan.items.map(({ id }) => id);

function planOf(...itemIds: string[]): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.8', created: '2026-01-01T00:00:00Z' },
    plan: {
      id: issue.toLowerCase(), title: 'Two halves', status: 'proposed', edges: [], metadata: { docsJustification: 'Fixture: no documented surface changes' },
      items: itemIds.map((id) => ({
        id, title: `Change ${id}`, status: 'pending',
        narrative: { Action: 'Change the named function so that it returns the right value' },
        metadata: { requiresInspection: false, files_scope: [`src/${id}.ts`], files_scope_confidence: 'high', readiness: 'ready' },
        subItems: [1, 2].map((n) => ({ id: `${id}.ac${n}`, title: `Given input ${n}, it returns the value`, status: 'pending', metadata: { kind: 'acceptance_criterion' } })),
      })),
    },
  } as unknown as XBriefDocument;
}

/** What `pan plan finalize` leads to: the draft becomes the spec, in one commit with its trailer. */
async function finalizePlan(...itemIds: string[]): Promise<void> {
  mkdirSync(join(ws, '.overdeck'), { recursive: true });
  writeFileSync(join(ws, '.overdeck', 'spec.vbrief.json'), JSON.stringify(planOf(...itemIds), null, 2));
  const { proposed } = await completePlanningArtifacts({ projectPath: project, workspacePath: ws, issueId: issue });
  await commitCompletePlanningForPolicy(ws, issue, null, proposed.path, null);
}

/** The work agent builds the items and closes them. */
function build(...itemIds: string[]): void {
  for (const id of itemIds) {
    mkdirSync(join(ws, 'src'), { recursive: true });
    writeFileSync(join(ws, 'src', `${id}.ts`), `export const ${id} = 1;\n`);
    for (const done of [id, `${id}.ac1`, `${id}.ac2`]) setItemStatus(ws, issue, done, 'completed');
  }
  git(ws, 'add', '-A');
  git(ws, 'commit', '-q', '-m', `build ${itemIds.join(', ')}`);
  git(ws, 'push', '-q', 'origin', 'HEAD');
}

/** The pull request is squash-merged, and Overdeck does what it does after each merge. */
async function merge(prNumber: number): Promise<void> {
  git(project, 'merge', '-q', '--squash', `feature/${issue.toLowerCase()}`);
  git(project, 'commit', '-q', '-m', `part (#${prNumber})`);
  git(project, 'push', '-q', 'origin', 'main');
  row = {
    number: prNumber, url: `https://github.com/o/demo/pull/${prNumber}`, state: 'MERGED', mergedAt: '2026-12-27T12:00:00Z',
    headRefName: `feature/${issue.toLowerCase()}`, headRefOid: git(ws, 'rev-parse', 'HEAD'), mergeable: 'UNKNOWN', statusCheckRollup: [],
  } as GhPrRow;
  world.mergedPr = prNumber;
  world.stack = false;
  appendPipelineEntry(ws, { type: 'merge.completed', issueId: issue });
  await releaseMergedIssueAgents(issue, () => undefined);
}

/** What the issue page shows, with the panes that the terminal has. */
async function state() {
  const roleOf = (id: string) => (id.startsWith('planning-') ? 'plan' : 'work');
  const panes = [...world.live].map((id): BackendPane => ({ id, issue, role: roleOf(id), harness: 'claude-code', model: 'test', state: 'working', terminalId: id }));
  const { state: word, mergedSlice } = deriveIssueState(await loadIssueStateFacts(issue, {
    panes, issue: { open: true, labels: [] }, readPr: async () => prFromGhRow(row), readPaneText: async () => '', approvalAtHead: () => undefined,
    isDeftPipeline: async () => false, readPrOutsidePipeline: (async () => undefined) as never,
  }));
  return { word, nextPart: mergedSlice?.nextPart };
}

const prompt = () => buildPlanningPrompt({ id: '1', identifier: issue, title: 'Two halves', description: 'Do both', url: 'https://github.com/o/demo/issues/1', source: 'github' } as PlanningIssue, ws, 'test-model');

/** `POST /api/agents`, as the automatic start after the plan calls it. */
const postAgents = vi.fn(async (_url: unknown, init?: RequestInit) => {
  const response = await Effect.runPromise(spawnIssueAgentForRoute({ body: JSON.parse(String(init?.body)), internalRequest: true }).pipe(
    Effect.provideService(EventStoreService, { append: () => Effect.succeed(1), appendAsync: () => Effect.succeed(1) } as never),
    Effect.provideService(IssueLifecycle, { transitionTo: () => Effect.void } as never),
    Effect.provideService(ReadModelService, {} as never),
  ) as Effect.Effect<{ status: number; body?: unknown }>);
  const payload = response.body as { body?: Uint8Array } | undefined;
  return new Response(payload?.body ? new TextDecoder().decode(payload.body) : '{}', { status: response.status });
});

beforeAll(() => {
  git(home, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  mkdirSync(project);
  git(project, 'init', '-q', '-b', 'main');
  writeFileSync(join(project, '.gitignore'), '.overdeck/\nworkspaces/\n');
  git(project, 'add', '.');
  git(project, 'commit', '-q', '-m', 'seed');
  git(project, 'remote', 'add', 'origin', join(home, 'origin.git'));
  git(project, 'push', '-q', '-u', 'origin', 'main');
});
afterAll(() => { rmSync(home, { recursive: true, force: true }); });

beforeEach(async () => {
  vi.clearAllMocks();
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
  number += 1;
  issue = `DEMO-${number}`;
  agentId = `agent-demo-${number}`;
  ws = join(project, 'workspaces', `feature-demo-${number}`);
  git(project, 'worktree', 'add', '-q', '-b', `feature/demo-${number}`, ws, 'main');
  world.live = new Set([agentId]);
  world.stack = true;
  saveAgentStateSync({
    id: agentId, issueId: issue, workspace: ws, role: 'work', model: 'test', harness: 'codex', status: 'running',
    startedAt: '2026-12-27T10:00:00Z', sessionId: 'session-of-part-1', startedBy: 'operator:cli:pan-start',
  } as unknown as AgentState);
  appendSessionIdToHistory(agentId, 'session-of-part-1');
  await finalizePlan('one', 'two');
  build('one', 'two');
  await merge(8420);
});

describe('a ticket in several parts (PAN-8466)', () => {
  it('goes from the merge of part 1 to a new work agent with the plan of part 2', async () => {
    expect(getAgentState(agentId)).toMatchObject({ paused: true, pausedReason: POST_MERGE_PAUSE_REASON });
    expect(await state()).toEqual({ word: 'merged', nextPart: undefined });

    expect(readLatestIndexedSessionId(agentId)).toBe('session-of-part-1');

    // The agent of part 1 asks.
    writeFileSync(join(ws, '.overdeck', 'next-part.md'), 'Build the other half.');
    const planner = `planning-demo-${number}`;
    const answer = await requestNextPart(issue, { callerAgentId: agentId }, {
      isIssueClosed: async () => false,
      readPullRequest: async () => prFromGhRow(row),
      readPullRequestBody: async () => `Part of #${number}: the first half.`,
      stopAgent: async (id) => { world.live.delete(id); saveAgentStateSync({ ...getAgentState(id)!, status: 'stopped' }); },
      startPlanner: async () => { world.live.add(planner); return { ok: true }; },
    });
    expect(answer).toMatchObject({ status: 202, body: { part: 2, mergedPart: 1, mergedPr: 8420 } });
    await answer.finish!();
    expect(requests()).toHaveLength(1);
    expect(getAgentState(agentId)?.paused).not.toBe(true);
    expect(await state()).toEqual({ word: 'working', nextPart: { part: 2, mergedPart: 1, phase: 'planning' } });

    // The planner knows what is merged, and where the proposal is.
    const text = await prompt();
    expect(text).toContain('## This ticket goes on: part 2');
    expect(text).toContain('pull request [#8420](https://github.com/o/demo/pull/8420). Closed items: `one`, `two`');
    expect(text).toContain('.overdeck/part-2-notes.md');
    expect(existsSync(join(ws, '.overdeck', 'part-2-notes.md'))).toBe(true);

    // The second plan takes the place of the first.
    await finalizePlan('three', 'four');
    world.live.delete(planner);
    expect(await evaluatePlanIntegrityGate(issue, ws, [{ dir: ws, targetBranch: 'main' } as never])).toMatchObject({
      failed: false, evidence: expect.stringMatching(/^reference: trailer .*\nspec unchanged/),
    });
    expect((await state()).nextPart).toMatchObject({ phase: 'waiting' });

    // The automatic start gets back the stack that the merge removed, and reaches the launch of a new session.
    expect(world.stack).toBe(false);
    const started = await completePlanningAutoSpawn({ issueId: issue, autoSpawn: true, fetchImpl: postAgents as unknown as typeof fetch, dashboardOrigin: 'http://localhost:1' });
    expect(started).toMatchObject({ workAgentSpawned: true, workAgentSession: agentId });
    expect(world.stack).toBe(true);
    expect(world.launch).toHaveBeenCalledTimes(1);
    expect(world.launch.mock.calls[0]![0].args).toEqual(expect.arrayContaining(['start', issue]));
    expect(readLatestIndexedSessionId(agentId)).toBeNull();
    expect(planItems()).toEqual(['three', 'four']);

    world.live.add(agentId);
    expect((await state()).nextPart).toMatchObject({ phase: 'building' });
    const statuses = readItemStatuses(ws, issue);
    for (const id of ['one', 'two']) expect([id, `${id}.ac1`, `${id}.ac2`].map((key) => statuses[key])).toEqual(['completed', 'completed', 'completed']);
    for (const id of ['three', 'four']) expect(statuses[id]).not.toBe('completed');

    // The merge of part 2 ends it, for the page and for the planner.
    build('three', 'four');
    await merge(8431);
    expect(await state()).toEqual({ word: 'merged', nextPart: undefined });
    expect(await prompt()).not.toContain('This ticket goes on');
  }, 60_000);

  it('leaves a ticket with one part merged, and its agent paused', async () => {
    expect(await state()).toEqual({ word: 'merged', nextPart: undefined });
    expect(getAgentState(agentId)).toMatchObject({ paused: true, pausedReason: POST_MERGE_PAUSE_REASON });
    expect(requests()).toEqual([]);

    const refused = await completePlanningAutoSpawn({ issueId: issue, autoSpawn: true, fetchImpl: postAgents as unknown as typeof fetch, dashboardOrigin: 'http://localhost:1' });
    expect(refused).toMatchObject({ workAgentSpawned: false });
    expect(world.launch).not.toHaveBeenCalled();
    expect(world.stack).toBe(false);
  }, 60_000);
});
