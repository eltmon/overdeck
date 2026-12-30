/**
 * PAN-2908 · C-SIMPLE — derive.ts unit tests (joins + bucketing).
 */
import { describe, expect, it } from 'vitest';
import type { AgentSnapshot } from '@overdeck/contracts';
import { bucketSimpleHome, deriveExpectation, deriveSimpleIssue, type PageStart, hasWorkAgent, isBareTurnEnd, isPlanned, isPlanReadyToStart, simplePipelineState } from '../simple/derive';
import { issueStateWords } from '../issueStateWords';
import { simpleStepIndex } from '../simple/phases';
import { startProblem } from '../simple/startProblem';
import type { BackendPane, DerivedIssueState, DerivedIssueStateName, Issue } from '../../types';

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: 'PAN-1',
    identifier: 'PAN-1',
    title: 'Do the thing',
    status: 'In Progress',
    priority: 2,
    labels: [],
    url: '',
    state: 'in_progress',
    ...overrides,
  } as Issue;
}

const agent = (overrides: Partial<AgentSnapshot> = {}): AgentSnapshot => ({
  id: 'agent-1',
  issueId: 'PAN-1',
  status: 'running',
  role: 'work',
  ...overrides,
});

const derived = (state: DerivedIssueStateName, over: Partial<DerivedIssueState> = {}): DerivedIssueState => ({
  issueId: 'PAN-1',
  state,
  ...over,
});

const pane = (role: BackendPane['role'], state: BackendPane['state'] = 'working'): BackendPane => ({
  id: `pane-${role}`,
  issue: 'PAN-1',
  role,
  harness: 'claude-code',
  model: 'claude-opus-5',
  state,
});

/** The page and Home pass the words of the table in. */
const simple = (issue: Issue, agents: AgentSnapshot[], state?: DerivedIssueState, panes: BackendPane[] = [], page?: PageStart) =>
  deriveSimpleIssue(issue, issueStateWords({ derived: state, issue, standing: null, now: Date.now() }), agents, state, panes, page);

const WORK = [pane('work')];
const PLAN = [pane('plan')];
const PLAN_STOPPED = [pane('plan', 'exited')];

describe('a work agent that is live before the state says so (PAN-8028)', () => {
  it.each([['working', 'Building'], ['planned', 'Planned, not started']] as const)('%s: keeps the word and never says that nobody works on it', (state, word) => {
    const { display } = simple(makeIssue({ taskCounts: { completed: 1, total: 4 } }), [agent()], { issueId: 'PAN-1', state }, WORK);
    expect(display).toMatchObject({ title: word, sentence: '1 of 4 tasks are done.', secondaryActions: ['Tell the agent something'] });
  });
});

describe('isBareTurnEnd — turn-end assessment override (PAN-4371)', () => {
  it('a confident asks_operator reading is not a bare turn end', () => {
    const a = agent({ pendingInputKinds: ['agentTurnEnded'], turnEndAssessment: { kind: 'asks_operator', confidence: 0.9, needsAnswer: true, model: 'm' } });
    expect(isBareTurnEnd(a)).toBe(false);
  });

  it('a confident reports_complete reading is still a bare turn end', () => {
    const a = agent({ pendingInputKinds: ['agentTurnEnded'], turnEndAssessment: { kind: 'reports_complete', confidence: 0.9, needsAnswer: false, model: 'm' } });
    expect(isBareTurnEnd(a)).toBe(true);
  });

  it('no assessment keeps today\'s answer', () => {
    const a = agent({ pendingInputKinds: ['agentTurnEnded'] });
    expect(isBareTurnEnd(a)).toBe(true);
  });

  it('isPlanReadyToStart is false for a plan agent with a confident asks_operator reading', () => {
    const issue = makeIssue({ hasPlan: true });
    const planAgent = agent({
      role: 'plan',
      pendingInputKinds: ['agentTurnEnded'],
      turnEndAssessment: { kind: 'asks_operator', confidence: 0.9, needsAnswer: true, model: 'm' },
    });
    expect(isPlanReadyToStart(issue, planAgent, false)).toBe(false);
  });
});

describe('deriveSimpleIssue', () => {
  it('working issue with a running work agent → working / Building', () => {
    const d = simple(makeIssue(), [agent()], derived('working'), WORK);
    expect(d.display.state).toBe('working');
    expect(d.display.title).toBe('Building');
    expect(d.primaryAgent?.id).toBe('agent-1');
  });

  it('pending question wins over everything → needs-you / question', () => {
    const d = simple(makeIssue(), [
      agent({ pendingAskUserQuestion: { toolUseId: 't', askedAt: '', questions: [] } }),
    ], derived('working'), WORK);
    expect(d.display.state).toBe('needs-you');
    expect(d.display).toMatchObject({ title: 'Building', sentence: 'Work waits until you answer.' });
    expect(d.display.primaryAction).toBe('Answer');
  });

  /**
   * PAN-3070 — an agent parked on a tool-permission prompt used to read as
   * "The agent is writing the code." It is not writing anything and cannot
   * advance a tool call until a human answers. The enrichment now folds the
   * detected prompt into `pendingInputKinds` server-side, which is the evidence
   * this projection reads.
   */
  it('permission prompt → needs-you, never "writing the code"', () => {
    const d = simple(makeIssue(), [
      agent({
        hasPendingQuestion: true,
        pendingQuestionReason: 'tool_permission',
        pendingInputKinds: ['permissionRequest'],
        pendingInputCount: 1,
      }),
    ]);
    expect(d.display.state).toBe('needs-you');
    expect(d.display.sentence).toBe('Work waits until you answer.');
  });

  /**
   * PAN-3330 shape — planning finished, the plan agent went idle and stopped.
   * `computeAgentEnrichment` flags an idle interactive role with the
   * `agentTurnEnded` kind, which used to render as "Question for you" with an
   * answer box pointed at a dead session. Nothing was asked: what this needs
   * is the start button, and the four-step track must not claim "Writing code"
   * before a single line has been written.
   */
  it('finished plan + bare turn-end → the plan is ready, not a question', () => {
    const d = simple(
      makeIssue({ state: 'todo', hasPlan: true, hasTasks: true }),
      [agent({ role: 'plan', status: 'stopped', pendingInputKinds: ['agentTurnEnded'], pendingInputCount: 1 })],
      derived('planned'),
      PLAN_STOPPED,
    );
    expect(d.pipelineState).toBe('planning_done_awaiting_work');
    expect(d.display.state).toBe('needs-you');
    expect(d.display.needsYouReason).toBe('start-work');
    expect(d.display.title).toBe('Planned, not started');
    expect(d.display.primaryAction).toBe('Start work');
    expect(simpleStepIndex(d.pipelineState)).toBe(0);
  });

  it('finished plan + a real question still shows the question', () => {
    const d = simple(
      makeIssue({ state: 'todo', hasPlan: true, hasTasks: true }),
      [agent({
        role: 'plan',
        status: 'stopped',
        pendingAskUserQuestion: { toolUseId: 't', askedAt: '', questions: [] },
        pendingInputKinds: ['askUserQuestion'],
        pendingInputCount: 1,
      })],
    );
    expect(d.display.needsYouReason).toBe('question');
    expect(d.display.primaryAction).toBe('Answer');
  });

  it('mid-planning turn-end (no plan yet) is still a real question', () => {
    const d = simple(
      makeIssue({ state: 'todo', hasPlan: false }),
      [agent({ role: 'plan', status: 'running', pendingInputKinds: ['agentTurnEnded'], pendingInputCount: 1 })],
      derived('planned'),
      PLAN,
    );
    expect(d.pipelineState).toBe('planning_active');
    expect(d.display.needsYouReason).toBe('question');
  });

  /**
   * The observed PAN-3330 render: the plan agent finished hours ago but its
   * tmux session is still alive, so the machine reports `planning_active` and
   * the page claimed "The agent is breaking this down into tasks" — with a
   * question card over it. Process liveness answers "is it alive", never "is it
   * still planning"; the written plan is the honest signal.
   */
  it('live-but-finished plan agent reads as ready to start, not still planning', () => {
    const d = simple(
      makeIssue({ state: 'todo', hasPlan: true, hasTasks: true }),
      [agent({ role: 'plan', status: 'running', pendingInputKinds: ['agentTurnEnded'], pendingInputCount: 1 })],
      derived('planned'),
      PLAN,
    );
    expect(d.pipelineState).toBe('planning_active');
    expect(d.display.needsYouReason).toBe('start-work');
    expect(d.display.title).toBe('Planned, not started');
    expect(d.display.sentence).toBe('The plan is ready. No agent works on it.');
    expect(simpleStepIndex(d.pipelineState)).toBe(0);
  });

  /**
   * PAN-3338 — the no-signal case. Once finalize honestly marks the plan
   * agent `stopped` and the poller no longer resurrects it to `running`,
   * derivePipelineState alone reports `planning_done_awaiting_work` with NO
   * pendingInputKinds at all — there is no `agentTurnEnded` to detect,
   * because the durable status already carries the truth. This locks that
   * path independently of the ephemeral turn-end detection covered above.
   */
  it('stopped signal-less plan agent + a written plan → the plan is ready, not still planning', () => {
    const d = simple(
      makeIssue({ state: 'todo', hasPlan: true, hasTasks: true }),
      [agent({ role: 'plan', status: 'stopped', pendingInputKinds: [], pendingInputCount: 0 })],
      derived('planned'),
      PLAN_STOPPED,
    );
    expect(d.pipelineState).toBe('planning_done_awaiting_work');
    expect(d.display.state).toBe('needs-you');
    expect(d.display.needsYouReason).toBe('start-work');
    expect(d.display.title).toBe('Planned, not started');
    expect(d.display.primaryAction).toBe('Start work');
  });

  it('stopped signal-less plan agent + a written plan buckets into simple-home needs-you as start-work', () => {
    const d = simple(
      makeIssue({ identifier: 'PAN-3330', state: 'todo', hasPlan: true, hasTasks: true }),
      [agent({ role: 'plan', status: 'stopped', pendingInputKinds: [], pendingInputCount: 0 })],
      { ...derived('planned'), issueId: 'PAN-3330' },
      [{ ...pane('plan', 'exited'), issue: 'PAN-3330' }],
    );
    const b = bucketSimpleHome([d], Date.now());
    expect(b.needsYou).toHaveLength(1);
    expect(b.needsYou[0].kind).toBe('start-work');
    expect(b.needsYou[0].derivation.issue.identifier).toBe('PAN-3330');
  });

  it('running plan agent without a written plan renders working / Planning', () => {
    const d = simple(
      makeIssue({ state: 'todo', hasPlan: false }),
      [agent({ role: 'plan', status: 'running', pendingInputKinds: [], pendingInputCount: 0 })],
      derived('planned', { plan: 'planning' }),
      PLAN,
    );
    expect(d.pipelineState).toBe('planning_active');
    expect(d.display.state).toBe('working');
    expect(d.display.title).toBe('Planning');
  });

  it('running plan agent with a written plan (replan in flight) still renders working, not ready-to-start', () => {
    const d = simple(
      makeIssue({ state: 'todo', hasPlan: true, hasTasks: true }),
      [agent({ role: 'plan', status: 'running', pendingInputKinds: [], pendingInputCount: 0 })],
      derived('planned', { plan: 'planning' }),
      PLAN,
    );
    expect(d.pipelineState).toBe('planning_active');
    expect(d.display.state).toBe('working');
    expect(d.display.title).toBe('Planning');
  });

  it('a stuck attention signal → needs-you / stuck', () => {
    const d = simple(makeIssue(), [agent()], derived('working', { attention: 'stuck' }), WORK);
    expect(d.display.state).toBe('needs-you');
    expect(d.display).toMatchObject({ title: 'Building', sentence: 'It makes no progress.', needsYouReason: 'stuck' });
  });

  it('ready → ready with Merge primary action and PR url', () => {
    const d = simple(makeIssue({ state: 'in_review' }), [], derived('ready', {
      pr: { url: 'https://github.com/x/y/pull/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true },
    }));
    expect(d.display.state).toBe('ready');
    expect(d.display.primaryAction).toBe('Merge to main');
    expect(d.prUrl).toBe('https://github.com/x/y/pull/1');
  });

  it('changes requested → needs-you with fix-them action', () => {
    const d = simple(makeIssue({ state: 'in_review' }), [agent({ status: 'stopped' })], derived('changes-requested'));
    expect(d.display.state).toBe('needs-you');
    expect(d.display.primaryAction).toBe('Tell the agent to fix them');
  });

  it('rail reflects the phase (review running → review current)', () => {
    const d = simple(makeIssue({ state: 'in_review' }), [], derived('in-review'));
    expect(d.rail.plan).toBe('done');
    expect(d.rail.work).toBe('done');
    expect(d.rail.review).toBe('current');
    expect(d.rail.ship).toBe('pending');
  });

  // PAN-4399, PAN-7978: work that never started after planning is a failed start; a retrying one is not.
  it('a not-started workStart reads as a failed start', () => {
    const d = simple(makeIssue(), [], derived('working', {
      attention: 'work-not-started',
      workStart: { status: 'not-started', at: '2026-09-29T10:00:00.000Z', error: 'gave up' },
    }));
    expect(d.display).toMatchObject({ state: 'needs-you', title: 'The start failed', primaryAction: 'Start again', needsYouReason: 'start-work', start: 'failed', step: null });
  });

  it('a retrying workStart is no failed start', () => {
    const d = simple(makeIssue(), [agent()], derived('working', {
      workStart: { status: 'retrying', at: '2026-09-29T10:00:00.000Z' },
    }), WORK);
    expect(d.display.title).toBe('Building');
  });

  // PAN-4670 — PAN-4643 showed "The plan is ready / Start work" while its work
  // agent was running: a plan agent idling at a bare turn end overrode a live
  // work agent. These lock the fix: a work agent (live pane, or a pipeline
  // state only work can produce) always outranks that idle planner.
  const IDLE_PLANNER = agent({ id: 'planning-pan-1', role: 'plan', status: 'running', pendingInputKinds: ['agentTurnEnded'], pendingInputCount: 1 });
  const WORKER = agent({ id: 'agent-pan-1', role: 'work', status: 'running' });

  it('PAN-4643 reproduction: idle planner + live work agent → working, not plan-ready', () => {
    const d = simple(
      makeIssue({ hasPlan: true, hasTasks: true }),
      [IDLE_PLANNER, WORKER],
      derived('working'),
      [pane('plan', 'idle'), pane('work', 'working')],
    );
    expect(d.pipelineState).toBe('in_progress_work_running');
    expect(d.display.state).toBe('working');
    expect(d.display.title).toBe('Building');
    expect(d.display.primaryAction).toBeNull();
    expect(d.display.needsYouReason).toBeNull();
    expect(d.pendingInputAgent).toBeUndefined();
    expect(d.primaryAgent?.id).toBe('agent-pan-1');
  });

  it('production shape of a finished plan (branch carries only planning commits) → plan is ready', () => {
    const d = simple(
      makeIssue({ hasPlan: true, hasTasks: true }),
      [IDLE_PLANNER],
      derived('working'),
      [pane('plan', 'idle')],
    );
    expect(d.pipelineState).toBe('in_progress_work_idle');
    // PAN-8028: the word is the one that every list shows; the button says what to do.
    expect(d.display).toMatchObject({ title: 'Building', sentence: 'It was started, but no agent works on it now.' });
    expect(d.display.primaryAction).toBe('Start work');
    expect(d.display.needsYouReason).toBe('start-work');
  });

  it.each([
    ['in-review', derived('in-review')],
    ['ready', derived('ready', { pr: { url: 'https://github.com/x/y/pull/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true } })],
    ['merged', derived('merged')],
  ] as const)('post-work state (%s) + idle planner never offers Start work or a question', (_label, derivedState) => {
    const d = simple(
      makeIssue({ hasPlan: true, hasTasks: true }),
      [IDLE_PLANNER],
      derivedState,
      [pane('plan', 'idle')],
    );
    expect(d.display.primaryAction).not.toBe('Start work');
    expect(d.display.needsYouReason).not.toBe('start-work');
    expect(d.display.needsYouReason).not.toBe('question');
  });

  it('a real question from the work agent still wins over the idle planner', () => {
    const d = simple(
      makeIssue({ hasPlan: true, hasTasks: true }),
      [IDLE_PLANNER, agent({
        id: 'agent-pan-1',
        role: 'work',
        status: 'running',
        pendingAskUserQuestion: { toolUseId: 't', askedAt: '', questions: [] },
        pendingInputKinds: ['askUserQuestion'],
        pendingInputCount: 1,
      })],
      derived('working'),
      [pane('plan', 'idle'), pane('work', 'blocked')],
    );
    expect(d.display.needsYouReason).toBe('question');
    expect(d.pendingInputAgent?.id).toBe('agent-pan-1');
  });

  it.each([undefined, derived('planned')] as const)(
    'a live work pane outranks a lagging derived state (FR-9)',
    (derivedState) => {
      const d = simple(
        makeIssue({ hasPlan: true, hasTasks: true }),
        [IDLE_PLANNER, WORKER],
        derivedState,
        [pane('plan', 'idle'), pane('work', 'working')],
      );
      expect(d.pipelineState).toBe('in_progress_work_running');
      expect(d.display.state).toBe('working');
      expect(d.display.primaryAction).toBeNull();
    },
  );
});

/** PAN-7978: the state × control table of docs/ISSUE-VIEW.md, one line per row. */
describe('the state table of the simple page', () => {
  const PR = { url: 'https://github.com/x/y/pull/1', number: 1, reviewState: 'approved' as const, checks: 'green' as const, mergeable: true };
  const start = (phase: 'preparing' | 'failed', step: 'plan' | 'work' = 'work', reason?: string) => ({ phase, step, at: '2026-12-29T12:00:00.000Z', ...(reason ? { reason } : {}) });
  const planner = agent({ id: 'planning-pan-1', role: 'plan' });
  const stopped = agent({ status: 'stopped' });
  const asks = agent({ pendingAskUserQuestion: { toolUseId: 't', askedAt: '', questions: [] } });
  type Row = [string, Parameters<typeof simple>, string, string | null, number | null];

  it.each<Row>([
    ['not started', [makeIssue({ state: 'todo' }), [], derived('backlog')], 'Not started', 'Plan and start…', null],
    ['no state yet', [makeIssue({ state: 'todo', hasPlan: true }), []], 'Not started', 'Start work', null],
    ['preparing', [makeIssue({ state: 'todo' }), [], derived('backlog', { start: start('preparing', 'plan') })], 'Getting ready', null, 0],
    ['preparing the work beside an idle planner', [makeIssue({ hasPlan: true }), [planner], derived('planned', { start: start('preparing') }), PLAN], 'Getting ready', null, 0],
    ['start failed', [makeIssue({ state: 'todo' }), [], derived('planned', { start: start('failed', 'work', 'Overdeck restarted during the start.') })], 'The start failed', 'Start again', null],
    ['planning', [makeIssue(), [planner], derived('working', { plan: 'planning' }), PLAN], 'Planning', null, 0],
    ['planning, not counted as work', [makeIssue(), [planner], derived('backlog', { plan: 'planning' }), PLAN], 'Not started', null, 0],
    ['plan ready', [makeIssue({ hasPlan: true }), [], derived('planned')], 'Planned, not started', 'Start work', 0],
    ['plan on its branch only', [makeIssue({ hasPlan: false }), [], derived('planned')], 'Planned, not started', 'Start work', 0],
    ['started, and no agent is left', [makeIssue({ hasPlan: true }), [agent({ ...planner, status: 'stopped' })], derived('working')], 'Building', null, 1],
    ['started and stopped, beside a planner at its prompt', [makeIssue({ hasPlan: true }), [agent({ ...planner, pendingInputKinds: ['agentTurnEnded'], pendingInputCount: 1 }), stopped], derived('working')], 'Building', null, 1],
    ['working', [makeIssue(), [agent()], derived('working'), WORK], 'Building', null, 1],
    ['working outranks an open start', [makeIssue(), [agent()], derived('working', { start: start('preparing') }), WORK], 'Building', null, 1],
    ['paused mid-work', [makeIssue({ hasPlan: true }), [stopped], derived('working')], 'Building', null, 1],
    ['question', [makeIssue(), [asks], derived('working'), WORK], 'Building', 'Answer', 1],
    ['question outranks a failed start', [makeIssue(), [asks], derived('working', { start: start('failed') })], 'Building', 'Answer', 1],
    ['stuck', [makeIssue(), [agent()], derived('working', { attention: 'stuck' }), WORK], 'Building', 'Get it unstuck', 1],
    ['stuck without an agent', [makeIssue(), [], derived('working', { attention: 'stuck' })], 'Building', null, 1],
    ['checking', [makeIssue(), [stopped], derived('in-review')], 'In review', null, 2],
    ['almost there', [makeIssue(), [stopped], derived('in-review', { pr: PR })], 'In review', null, 2],
    ['changes requested', [makeIssue(), [stopped], derived('changes-requested')], 'Changes requested', 'Tell the agent to fix them', 2],
    ['changes requested without an agent', [makeIssue(), [], derived('changes-requested')], 'Changes requested', null, 2],
    ['ready to merge', [makeIssue(), [stopped], derived('ready', { pr: PR })], 'Approved, waits for the merge', 'Merge to main', 3],
    ['merged', [makeIssue(), [], derived('merged', { pr: PR })], 'Merged', 'See what changed', 4],
    ['done', [makeIssue(), [], derived('closed')], 'Closed', 'See what changed', 4],
    ['canceled', [makeIssue({ state: 'canceled' as never }), [], derived('closed')], 'Closed', 'See what changed', null],
    ['parked', [makeIssue({ hasPlan: true }), [], derived('parked')], 'Parked', 'Start anyway', null],
    ['parked without a plan', [makeIssue({ hasPlan: false }), [], derived('parked')], 'Parked', 'Plan and start…', null],
    ['parked, with the plan on its branch only', [makeIssue({ hasPlan: false }), [], derived('parked', { planWritten: true })], 'Parked', 'Start anyway', null],
    ['parked by its label', [makeIssue({ hasPlan: true, labels: ['parked'] }), [], derived('planned')], 'Planned, not started', 'Start anyway', null],
    ['vetoed', [makeIssue({ hasPlan: true, labels: ['vetoed', 'parked'] }), [], derived('parked')], 'Parked', null, null],
    ['epic', [makeIssue({ labels: ['epic'] }), [], derived('backlog')], 'Not started', null, null],
    ['blocked', [makeIssue({ hasPlan: true }), [], derived('planned'), [], { pending: false, problem: null, hold: { blockers: ['PAN-2'] } }], 'Planned, not started', null, null],
    ['planned and vetoed', [makeIssue({ labels: ['vetoed'] }), [], derived('planned')], 'Planned, not started', null, null],
    ['epic by its title', [makeIssue({ title: '[EPIC] Maps' }), [], derived('backlog')], 'Not started', null, null],
    ['planned epic', [makeIssue({ labels: ['epic'] }), [], derived('planned')], 'Planned, not started', null, null],
    ['a hold says nothing about work that runs', [makeIssue({ labels: ['vetoed'] }), [agent()], derived('working'), WORK], 'Building', null, 1],
  ])('%s', (_name, input, title, primaryAction, step) => {
    expect(simple(...input).display).toMatchObject({ title, primaryAction, step });
  });

  it('only a start has a title and a sentence of its own (PAN-8028)', () => {
    const issue = makeIssue({ state: 'todo' });
    expect(simple(issue, [], derived('backlog', { start: start('preparing', 'plan') })).display).toMatchObject({ start: 'preparing', title: 'Getting ready' });
    expect(simple(issue, [], derived('backlog', { start: start('failed') })).display).toMatchObject({ start: 'failed', title: 'The start failed' });
    expect(simple(issue, [], derived('backlog')).display).toMatchObject({ start: null, title: 'Not started', sentence: 'It has no plan yet. An agent plans it first.' });
  });

  it('a question that the state does not know yet keeps the word of the lists (PAN-8028)', () => {
    expect(simple(makeIssue(), [asks], derived('working'), WORK).display).toMatchObject({ title: 'Building', sentence: 'Work waits until you answer.' });
    expect(simple(makeIssue(), [asks], derived('working', { attention: 'needs-you' }), WORK).display).toMatchObject({ title: 'Needs you', sentence: 'Work waits until you answer.' });
  });

  it('keeps what the state asks for while the work agent is live and no agent reports a question (PAN-8028)', () => {
    const issue = makeIssue({ taskCounts: { completed: 1, total: 5 } });
    expect(simple(issue, [agent()], derived('working', { attention: 'needs-you' }), WORK).display).toMatchObject({ title: 'Needs you', sentence: 'Work waits until you answer.' });
    expect(simple(issue, [agent()], derived('working', { attention: 'api-error' }), WORK).display).toMatchObject({ title: 'Building', sentence: 'Its model provider answers with errors.', primaryAction: 'Get it unstuck' });
  });

  it('a start of a plan that is on its branch only prepares the work, not a plan (PAN-8011)', () => {
    const { display } = simple(makeIssue({ hasPlan: false }), [], derived('planned'), [], { pending: true, problem: null });
    expect(display.sentence).toBe('Overdeck is preparing the code for the agent that does the work. This can take a few minutes.');
  });

  it('a planned issue that is held back keeps the reason (PAN-8011)', () => {
    const sentence = (labels: string[]) => simple(makeIssue({ labels }), [], derived('planned')).display.sentence;
    expect(sentence(['vetoed'])).toBe('It was decided not to build this. You can change that in Advanced.');
    expect(sentence(['epic'])).toBe('This is a group of tasks. Start the tasks in it instead.');
    expect(simple(makeIssue(), [], derived('planned'), [], { pending: false, problem: null, hold: { blockers: ['PAN-2'] } }).display.sentence).toBe('It waits until this is finished:');
  });

  it('what this tab knows of a start wins over the record', () => {
    const issue = makeIssue({ state: 'todo' });
    expect(simple(issue, [], derived('backlog'), [], { pending: true, problem: null }).display.title).toBe('Getting ready');
    const failed = simple(issue, [], derived('backlog'), [], { pending: false, problem: startProblem(null) });
    expect(failed.display).toMatchObject({ title: 'The start failed', sentence: 'Overdeck did not answer.' });
  });

  it('a request that failed is no failed start while the planner writes the plan', () => {
    const d = simple(makeIssue(), [planner], derived('working', { plan: 'planning' }), PLAN, { pending: false, problem: startProblem(null) });
    expect(d.display.title).toBe('Planning');
  });
});

describe('simplePipelineState', () => {
  it('a live work pane promotes a pre-work state to in_progress_work_running', () => {
    expect(simplePipelineState('generic', [pane('work')])).toBe('in_progress_work_running');
    expect(simplePipelineState('planning_done_awaiting_work', [pane('work')])).toBe('in_progress_work_running');
  });

  it('a post-work state is left alone even with a live work pane', () => {
    expect(simplePipelineState('ready_to_merge', [pane('work')])).toBe('ready_to_merge');
  });

  it('no live work pane leaves the base state alone', () => {
    expect(simplePipelineState('generic', [pane('work', 'exited')])).toBe('generic');
  });
});

describe('isPlanned', () => {
  it('knows the plan of a parked issue that is on its branch only (PAN-8026)', () => {
    const row = makeIssue({ hasPlan: false });
    expect(isPlanned(row, derived('parked', { planWritten: true }))).toBe(true);
    expect(isPlanned(row, derived('parked'))).toBe(false);
  });
});

describe('hasWorkAgent', () => {
  it('an idle work pane state alone proves nothing without a live pane or post-work state', () => {
    expect(hasWorkAgent('in_progress_work_idle', [pane('plan', 'idle')])).toBe(false);
  });

  it('a live work pane always counts', () => {
    expect(hasWorkAgent('in_progress_work_idle', [pane('work', 'idle')])).toBe(true);
  });

  it('a post-work pipeline state counts even with no panes', () => {
    expect(hasWorkAgent('in_review_approved', [])).toBe(true);
  });

  it('a pre-work state with no panes does not count', () => {
    expect(hasWorkAgent('generic', [])).toBe(false);
  });

  it('a pre-work state with only an exited work pane does not count', () => {
    expect(hasWorkAgent('planning_active', [pane('work', 'exited')])).toBe(false);
  });
});

describe('bucketSimpleHome', () => {
  it('buckets by user-facing state; backlog and stale-done excluded', () => {
    const now = Date.now();
    const fresh = new Date(now - 60_000).toISOString();
    const stale = new Date(now - 30 * 24 * 3600 * 1000).toISOString();
    const items = [
      simple(makeIssue({ identifier: 'PAN-1' }), [agent()], derived('working'), WORK), // working
      simple(makeIssue({ identifier: 'PAN-2', state: 'in_review' }), [agent({ lastActivity: fresh })], derived('ready')), // ready
      simple(makeIssue({ identifier: 'PAN-3', state: 'backlog' }), [], derived('backlog')), // backlog → excluded
      simple(makeIssue({ identifier: 'PAN-4', state: 'done' }), [agent({ lastActivity: fresh })], derived('merged')), // finished
      simple(makeIssue({ identifier: 'PAN-5', state: 'done' }), [agent({ lastActivity: stale })], derived('merged')), // old → excluded
    ];
    const b = bucketSimpleHome(items, now);
    expect(b.working.map((d) => d.issue.identifier)).toEqual(['PAN-1']);
    expect(b.ready.map((d) => d.issue.identifier)).toEqual(['PAN-2']);
    expect(b.finished.map((d) => d.issue.identifier)).toEqual(['PAN-4']);
    expect(b.needsYou).toEqual([]);
  });
});

describe('deriveExpectation (C-SIMPLE expectations)', () => {
  it('is null without an agent start time', () => {
    expect(deriveExpectation(undefined, null)).toBeNull();
    expect(deriveExpectation({ id: 'a', issueId: 'PAN-1' } as never, null)).toBeNull();
  });
  it('elapsed only when there is no task basis', () => {
    const agent = { id: 'a', issueId: 'PAN-1', startedAt: new Date(Date.now() - 45 * 60_000).toISOString() } as never;
    expect(deriveExpectation(agent, null)).toBe('started 45m ago');
  });
  it('extrapolates time-to-go from task progress', () => {
    const agent = { id: 'a', issueId: 'PAN-1', startedAt: new Date(Date.now() - 60 * 60_000).toISOString() } as never;
    const out = deriveExpectation(agent, { completed: 3, total: 6 });
    expect(out).toBe('started 1h ago · about 1h to go');
  });
});
