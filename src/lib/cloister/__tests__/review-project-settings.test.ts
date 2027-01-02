/**
 * PAN-8154: a review runs on the review settings of the issue's project, wherever the server was
 * started. The loaders and resolvers are the real ones; only the launch doors, the budget gate and
 * the review's surroundings are mocked.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type SpawnOptions = { subRole?: string; model?: string; effort?: string; effortSource?: string };
type Member = { agentId: string; model: string };

const world = vi.hoisted(() => ({
  live: new Set<string>(),
  saved: new Map<string, Record<string, unknown>>(),
  sessions: new Set<string>(),
  enforce: false,
  reserved: [] as Array<{ agentId: string; model: string }>,
  spawnRun: vi.fn(),
  resumeAgent: vi.fn(),
  stopAgent: vi.fn(),
  closePane: vi.fn(),
  wipeAgentStateDirs: vi.fn(),
}));

vi.mock('../../agents.js', () => ({
  spawnRun: world.spawnRun,
  resumeAgent: world.resumeAgent,
  stopAgent: (id: string) => Effect.sync(() => { world.stopAgent(id); }),
  wipeAgentStateDirs: world.wipeAgentStateDirs,
  saveAgentState: () => Effect.void,
  getAgentState: (id: string) => world.saved.get(id) ?? null,
  getLatestSessionId: (id: string) => (world.sessions.has(id) ? 'session-1' : undefined),
  messageAgent: vi.fn(),
  listAgentStates: () => [],
}));
// Behind the mock above, as in review-budget.test.ts: concurrent `import('../agents.js')` calls can get the original.
vi.mock('../../agents/spawn.js', () => ({ spawnRun: world.spawnRun }));
vi.mock('../../agents/resume.js', () => ({ resumeAgent: world.resumeAgent }));
vi.mock('../../agents/termination.js', () => ({ stopAgent: (id: string) => Effect.sync(() => { world.stopAgent(id); }) }));
vi.mock('../../agents/messaging.js', () => ({ messageAgent: vi.fn() }));
vi.mock('../../agents/agent-state.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../agents/agent-state.js')>(),
  getAgentState: (id: string) => world.saved.get(id) ?? null,
}));
vi.mock('../../agents/liveness.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../agents/liveness.js')>(),
  isAlive: async (id: string) => (world.live.has(id) ? { alive: true, paneAlive: true } : { alive: false, reason: 'no-session' }),
}));
vi.mock('../../agents/state-dir-removal.js', () => ({ removeAgentStateDir: vi.fn() }));
vi.mock('../factory-limits-gate.js', () => ({
  admitDelegatedGroup: async ({ members }: { members: Member[] }) => { world.reserved.push(...members); },
  releaseUnlaunched: async () => undefined,
  isBudgetRefusal: () => false,
}));
vi.mock('../factory-limits-scopes.js', () => ({ budgetsEnforced: () => world.enforce, gatherDelegated: () => ({ scopes: [] }) }));
vi.mock('../../overdeck/agents.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../overdeck/agents.js')>(),
  listAgentIdsByPrefix: (prefix: string) => [...world.live].filter((id) => id.startsWith(prefix)),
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
vi.mock('../feedback-writer.js', () => ({ clearFeedbackFiles: vi.fn() }));

interface Settings { model: string; effort: string; lane: string; laneEffort: string }
const ALPHA: Settings = { model: 'claude-sonnet-4-6', effort: 'medium', lane: 'claude-opus-4-7', laneEffort: 'low' };
const BETA: Settings = { model: 'claude-opus-4-8', effort: 'max', lane: 'claude-sonnet-5', laneEffort: 'medium' };
const GLOBAL: Settings = { model: 'claude-opus-5-5', effort: 'low', lane: 'claude-opus-5', laneEffort: 'high' };
const CWD: Settings = { model: 'claude-opus-4-6', effort: 'high', lane: 'claude-fable-5', laneEffort: 'max' };
const LANES = ['security', 'correctness', 'performance', 'requirements'];

const originalCwd = process.cwd();
const originalHome = process.env.OVERDECK_HOME;
let root: string;

const parentOf = (issue: string): string => `agent-${issue.toLowerCase()}-review`;
const runOf = (issue: string): string => `${parentOf(issue)}-abc12345`;
const workspaceOf = (issue: string): string => join(root, issue.split('-')[0]!.toLowerCase(), 'workspaces', `feature-${issue.toLowerCase()}`);

/** JSON is YAML. */
function configText(settings: Settings, review: Record<string, unknown> = {}): string {
  const sub = Object.fromEntries(LANES.map((lane) => [lane, { model: settings.lane, effort: settings.laneEffort }]));
  return JSON.stringify({ roles: { review: { model: settings.model, effort: settings.effort, sub, ...review } } });
}

function projectConfig(name: string, text: string): void {
  writeFileSync(join(root, name, '.pan.yaml'), text);
}

function expected(issue: string, settings: Settings): Record<string, [string, string]> {
  return Object.fromEntries([
    [parentOf(issue), [settings.model, settings.effort]],
    ...LANES.map((lane) => [`${parentOf(issue)}-${lane}`, [settings.lane, settings.laneEffort]]),
  ]);
}

function launched(issue: string): Record<string, unknown> {
  return Object.fromEntries((world.spawnRun.mock.calls as Array<[string, string, SpawnOptions]>)
    .filter(([id]) => id === issue)
    .map(([id, , options]) => [options.subRole ? `${parentOf(id)}-${options.subRole}` : parentOf(id), [options.model, options.effort]]));
}

async function review(issueId: string, options: { model?: string; force?: boolean; reviewMode?: 'full' | 'quick' } = {}) {
  const { spawnReviewRoleForIssue } = await import('../review-agent.js');
  return Effect.runPromise(spawnReviewRoleForIssue({
    issueId, workspace: workspaceOf(issueId), branch: `feature/${issueId.toLowerCase()}`, reviewMode: 'full', ...options,
  }));
}

function savedParent(issue: string, model: string): void {
  world.saved.set(parentOf(issue), {
    id: parentOf(issue), issueId: issue, role: 'review', status: 'stopped', model, workspace: workspaceOf(issue), reviewRunId: runOf(issue),
  });
}

function reported(issue: string, ...lanes: string[]): void {
  const dir = join(workspaceOf(issue), '.pan', 'review', runOf(issue));
  mkdirSync(dir, { recursive: true });
  for (const lane of lanes) writeFileSync(join(dir, `${lane}.md`), 'report');
}

beforeEach(async () => {
  vi.clearAllMocks();
  world.live.clear();
  world.saved.clear();
  world.sessions.clear();
  world.reserved.length = 0;
  world.enforce = false;
  world.spawnRun.mockImplementation(async (issue: string, _role: string, options: SpawnOptions) => (
    { id: options.subRole ? `${parentOf(issue)}-${options.subRole}` : parentOf(issue), model: options.model }));
  world.resumeAgent.mockResolvedValue({ success: true });
  world.closePane.mockResolvedValue({ outcome: 'closed' });
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});

  root = mkdtempSync(join(tmpdir(), 'pan-8154-review-'));
  for (const name of ['alpha', 'beta', 'gamma', 'cwd']) mkdirSync(join(root, name, '.git'), { recursive: true });
  for (const issue of ['ALPHA-1', 'BETA-1', 'GAMMA-1']) mkdirSync(workspaceOf(issue), { recursive: true });
  writeFileSync(join(root, 'config.yaml'), configText(GLOBAL));
  writeFileSync(join(root, 'projects.yaml'), JSON.stringify({
    projects: Object.fromEntries(['alpha', 'beta', 'gamma'].map((name) => [name, { name, path: join(root, name), issue_prefix: name.toUpperCase() }])),
  }));
  projectConfig('alpha', configText(ALPHA));
  projectConfig('beta', configText(BETA));
  projectConfig('cwd', configText(CWD));
  process.env.OVERDECK_HOME = root;
  process.chdir(join(root, 'cwd'));
  vi.resetModules();
});

afterEach(async () => {
  (await import('../../overdeck/infra.js')).closeOverdeckDatabase();
  process.chdir(originalCwd);
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('a review dispatch (PAN-8154)', () => {
  it("uses the project's model and effort for parent and lanes", async () => {
    expect(await review('ALPHA-1')).toMatchObject({ success: true });
    expect(launched('ALPHA-1')).toEqual(expected('ALPHA-1', ALPHA));
  });

  it('keeps the global defaults without a project file', async () => {
    expect(await review('GAMMA-1')).toMatchObject({ success: true });
    expect(launched('GAMMA-1')).toEqual(expected('GAMMA-1', GLOBAL));
  });

  it('two projects at once keep their own settings', async () => {
    const results = await Promise.all(['ALPHA-1', 'BETA-1', 'GAMMA-1'].map((issue) => review(issue)));

    expect(results.map((result) => result.success)).toEqual([true, true, true]);
    expect(launched('ALPHA-1')).toEqual(expected('ALPHA-1', ALPHA));
    expect(launched('BETA-1')).toEqual(expected('BETA-1', BETA));
    expect(launched('GAMMA-1')).toEqual(expected('GAMMA-1', GLOBAL));
  });

  it('an explicit model wins', async () => {
    expect(await review('ALPHA-1', { model: 'claude-haiku-4-5' })).toMatchObject({ success: true });

    expect(Object.values(launched('ALPHA-1')).map((pair) => (pair as string[])[0])).toEqual(Array(5).fill('claude-haiku-4-5'));
  });

  it('resumes a saved parent on its saved model when no model is given', async () => {
    savedParent('ALPHA-1', 'claude-opus-4-8');
    world.sessions.add(parentOf('ALPHA-1'));
    world.enforce = true;

    expect(await review('ALPHA-1', { reviewMode: 'quick' })).toMatchObject({ success: true });

    expect(world.resumeAgent).toHaveBeenCalledWith(parentOf('ALPHA-1'), expect.any(String));
    expect(world.spawnRun).not.toHaveBeenCalled();
    expect(world.wipeAgentStateDirs).not.toHaveBeenCalled();
    expect(world.reserved).toMatchObject([{ agentId: parentOf('ALPHA-1'), model: 'claude-opus-4-8' }]);
  });

  it.each([
    { name: 'one model', model: ALPHA.model },
    { name: 'a weighted list', model: [{ model: 'claude-sonnet-4-6', weight: 50 }, { model: 'claude-opus-4-8', weight: 50 }] },
  ])('reserves the models it launches: $name', async ({ model }) => {
    projectConfig('alpha', configText(ALPHA, { model }));
    world.enforce = true;

    expect(await review('ALPHA-1')).toMatchObject({ success: true });

    const reserved = Object.fromEntries(world.reserved.map((member) => [member.agentId, member.model]));
    expect(Object.keys(reserved)).toHaveLength(5);
    expect(reserved).toEqual(Object.fromEntries(Object.entries(launched('ALPHA-1')).map(([id, pair]) => [id, (pair as string[])[0]])));
    expect(['claude-sonnet-4-6', 'claude-opus-4-8']).toContain(reserved[parentOf('ALPHA-1')]);
  });

  it('ignores a .pan.yaml in the issue workspace', async () => {
    writeFileSync(join(workspaceOf('ALPHA-1'), '.git'), 'gitdir: elsewhere');
    writeFileSync(join(workspaceOf('ALPHA-1'), '.pan.yaml'), configText(CWD));

    expect(await review('ALPHA-1')).toMatchObject({ success: true });
    expect(launched('ALPHA-1')).toEqual(expected('ALPHA-1', ALPHA));
  });
});

describe('the review mode and the stall time (PAN-8154)', () => {
  const rule = async (issue: string): Promise<unknown> => (await import('../../overdeck/infra.js')).getOverdeckDatabase()
    .prepare('SELECT mode, rule FROM review_route_decisions WHERE issue_id = ? ORDER BY id DESC').get(issue);

  beforeEach(() => {
    writeFileSync(join(root, 'config.yaml'), configText(GLOBAL, { mode: 'quick' }));
    projectConfig('alpha', configText(ALPHA, { mode: 'full', stallMinutes: 5 }));
    projectConfig('beta', configText(BETA, { stallMinutes: 30 }));
    projectConfig('cwd', configText(CWD, { mode: 'none' }));
  });

  it("the mode comes from the issue's project and the recorded rule is project-config", async () => {
    expect(await review('ALPHA-1', { reviewMode: undefined })).toMatchObject({ success: true });
    expect(launched('ALPHA-1')).toEqual(expected('ALPHA-1', ALPHA));
    expect(await rule('ALPHA-1')).toEqual({ mode: 'full', rule: 'project-config' });

    expect(await review('BETA-1', { reviewMode: undefined })).toMatchObject({ success: true });
    expect(launched('BETA-1')).toEqual({ [parentOf('BETA-1')]: [BETA.model, BETA.effort] });
    expect(await rule('BETA-1')).toEqual({ mode: 'quick', rule: 'global-config' });
  });

  it('a requested mode still wins', async () => {
    expect(await review('ALPHA-1', { reviewMode: 'quick' })).toMatchObject({ success: true });
    expect(launched('ALPHA-1')).toEqual({ [parentOf('ALPHA-1')]: [ALPHA.model, ALPHA.effort] });
    expect(await rule('ALPHA-1')).toEqual({ mode: 'quick', rule: 'request' });
  });

  it("judges each silent reviewer by its own project's stall time, also beside an invalid config", async () => {
    projectConfig('gamma', configText(ALPHA, { effort: 'turbo' }));
    const now = Date.now();
    const states = ['GAMMA-1', 'ALPHA-1', 'BETA-1'].map((issueId) => ({
      id: parentOf(issueId), issueId, role: 'review', status: 'running', workspace: workspaceOf(issueId), reviewRunId: runOf(issueId),
      reviewDispatchedAt: new Date(now - 10 * 60_000).toISOString(),
    }));
    const redispatchParent = vi.fn(async (_issueId: string) => ({ success: true, message: 'ok' }));
    const { recoverSilentReviewers } = await import('../silent-reviewer-recovery.js');

    await recoverSilentReviewers(now, {
      listReviewStates: () => states as never, readState: (id) => (states.find((state) => state.id === id) ?? null) as never,
      isAlive: async () => ({ alive: true, paneAlive: true }) as never, transcriptActivityMs: async () => null,
      getIssuePause: () => ({ status: 'unpaused' as const }), resumeGateAllows: () => true, reserveBudget: async () => true,
      redispatchParent, surfaceNeedsYou: async () => undefined,
    });

    expect(redispatchParent.mock.calls.map(([issueId]) => issueId)).toEqual(['ALPHA-1']);
  });
});

describe('a reviewer that is started again (PAN-8154)', () => {
  it('recovered lanes and synthesis use the project', async () => {
    savedParent('ALPHA-1', ALPHA.model);
    reported('ALPHA-1', 'security', 'correctness');
    const { recoverMissingConvoyReviewers } = await import('../review-convoy.js');
    expect(await recoverMissingConvoyReviewers('ALPHA-1')).toMatchObject({ success: true, launched: 2 });
    const all = expected('ALPHA-1', ALPHA);
    const lanes = [`${parentOf('ALPHA-1')}-performance`, `${parentOf('ALPHA-1')}-requirements`];
    expect(launched('ALPHA-1')).toEqual(Object.fromEntries(lanes.map((id) => [id, all[id]])));

    world.spawnRun.mockClear();
    const { redispatchReviewSynthesis } = await import('../review-synthesis-recovery.js');
    expect(await redispatchReviewSynthesis('ALPHA-1', { workspace: workspaceOf('ALPHA-1'), runId: runOf('ALPHA-1') })).toMatchObject({ success: true });
    expect(launched('ALPHA-1')).toEqual({ [parentOf('ALPHA-1')]: [ALPHA.model, ALPHA.effort] });
  });

  it('a saved reviewer without a recorded effort uses the project', async () => {
    const { resolveRelaunchEffort } = await import('../../agents/relaunch-effort.js');
    const saved = { effort: undefined, effortSource: undefined, role: 'review' as const, reviewSubRole: undefined, issueId: 'ALPHA-1', model: ALPHA.model, harness: 'claude-code' as const };

    expect(resolveRelaunchEffort(saved)).toMatchObject({ effort: ALPHA.effort, source: 'role' });
    expect(resolveRelaunchEffort({ ...saved, reviewSubRole: 'security', model: ALPHA.lane })).toMatchObject({ effort: ALPHA.laneEffort, source: 'sub-role' });
    expect(resolveRelaunchEffort({ ...saved, effort: 'high', effortSource: 'role' })).toMatchObject({ effort: 'high' });
  });
});

describe('an invalid project config (PAN-8154)', () => {
  const nothingTouched = (): void => {
    for (const action of [world.spawnRun, world.resumeAgent, world.stopAgent, world.closePane, world.wipeAgentStateDirs]) expect(action).not.toHaveBeenCalled();
    expect(world.reserved).toEqual([]);
  };

  beforeEach(() => {
    projectConfig('alpha', configText(ALPHA, { effort: 'turbo' }));
    world.enforce = true;
  });

  it('refuses the review and leaves reviewers running', async () => {
    savedParent('ALPHA-1', ALPHA.model);
    for (const id of [parentOf('ALPHA-1'), ...LANES.map((lane) => `${parentOf('ALPHA-1')}-${lane}`)]) world.live.add(id);

    const result = await review('ALPHA-1', { force: true });

    expect(result).toMatchObject({ success: false, message: expect.stringContaining('Review not dispatched for ALPHA-1: ') });
    expect(result.error).toContain(join(root, 'alpha'));
    expect(result.error).toContain('roles.review.effort');
    nothingTouched();

    expect(await review('BETA-1')).toMatchObject({ success: true });
    expect(launched('BETA-1')).toEqual(expected('BETA-1', BETA));
  });

  it('refuses the recovery of lanes and of a synthesis', async () => {
    savedParent('ALPHA-1', ALPHA.model);
    const { recoverMissingConvoyReviewers } = await import('../review-convoy.js');
    expect(await recoverMissingConvoyReviewers('ALPHA-1')).toMatchObject({ success: false, message: expect.stringContaining('roles.review.effort') });

    const { redispatchReviewSynthesis } = await import('../review-synthesis-recovery.js');
    expect(await redispatchReviewSynthesis('ALPHA-1', { workspace: workspaceOf('ALPHA-1'), runId: runOf('ALPHA-1') }))
      .toMatchObject({ success: false, held: true, message: expect.stringContaining('roles.review.effort') });
    nothingTouched();
  });
});
