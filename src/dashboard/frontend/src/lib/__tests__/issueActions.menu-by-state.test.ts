/**
 * PAN-4198 · the menu-per-state contract (FR-2, FR-5).
 *
 * One case per row of the PRD's "Expected menu per derived state" table. Each
 * pins the *exact* set `getMenuActions` returns, because the value of the trim
 * is what the operator does NOT see. The ≤10 ceiling is asserted per row and
 * leaves room for the Replan entry that #4203 adds on top of this registry.
 *
 * Contextual entries (pause, recoverAgent, rebuildAndStart, createWorkspace)
 * never appear here — cards invoke them by key, menus do not list them.
 */
import { describe, expect, it } from 'vitest';

import {
  ISSUE_ACTIONS,
  deriveIssueActionPhase,
  getEnabledActions,
  getMenuActions,
  getPhasePrimaryActions,
  type IssueActionKey,
  type IssueActionState,
} from '../issueActions';

const MENU_CEILING = 10;

const workspace = { exists: true, issueId: 'PAN-1', path: '/tmp/feature-pan-1' } as IssueActionState['workspace'];
const noWorkspace = { exists: false, issueId: 'PAN-1' } as IssueActionState['workspace'];

/** Every fixture starts here: order books loaded, nothing queued, no PR. */
function baseState(overrides: Partial<IssueActionState> = {}): IssueActionState {
  return {
    derived: null,
    panes: [],
    agent: null,
    lifecycle: null,
    workspace: noWorkspace,
    hasPlan: false,
    hasTasks: false,
    issueCanonicalState: 'todo',
    isMerged: false,
    hasPr: false,
    prUrl: null,
    orderBooksLoaded: true,
    isInActiveOrderBook: false,
    ...overrides,
  };
}

const PLAN_PANE = [{ id: 'pane-plan', issue: 'PAN-1', role: 'plan' as const, harness: 'claude-code', model: 'claude-opus-5', state: 'working' as const }];
const WORK_PANE = [{ id: 'pane-work', issue: 'PAN-1', role: 'work' as const, harness: 'claude-code', model: 'claude-opus-5', state: 'working' as const }];

const pr = (reviewState: string, checks: 'pending' | 'green' | 'red', mergeable: boolean) =>
  ({ url: 'https://example.test/pr/1', number: 1, reviewState, checks, mergeable });

/** A work agent that has stopped with a session worth resuming. */
const stoppedWork = {
  agent: { status: 'stopped', role: 'work' } as IssueActionState['agent'],
  lifecycle: { canResumeSession: true },
  hasPlan: true,
  hasTasks: true,
  workspace,
  hasPr: true,
  issueCanonicalState: 'in_review',
};

const cases: ReadonlyArray<readonly [string, IssueActionState, readonly IssueActionKey[]]> = [
  [
    'backlog: plan it, queue it, or drop it',
    baseState({ derived: { issueId: 'PAN-1', state: 'backlog' } }),
    ['plan', 'addToOrderBook', 'cancel', 'runOnDeft'],
  ],
  [
    'parked: same three as backlog',
    baseState({ derived: { issueId: 'PAN-1', state: 'parked' } }),
    ['plan', 'addToOrderBook', 'cancel', 'runOnDeft'],
  ],
  [
    'parked with a written plan: start work, never plan again (PAN-8026)',
    baseState({ derived: { issueId: 'PAN-1', state: 'parked', planWritten: true }, hasPlan: true, hasTasks: true }),
    ['startAgent', 'resetIssue', 'cancel', 'addToOrderBook', 'tasks', 'runOnDeft'],
  ],
  [
    'planning: watch it or talk to it, never queue it',
    baseState({
      derived: { issueId: 'PAN-1', state: 'planned' },
      panes: PLAN_PANE,
      agent: { status: 'running', role: 'plan' },
      workspace,
      issueCanonicalState: 'in_progress',
    }),
    ['watchPlanning', 'tell', 'stopAgent', 'resetIssue', 'cancel', 'open', 'runOnDeft'],
  ],
  [
    'planned: accept the plan and start work',
    baseState({
      derived: { issueId: 'PAN-1', state: 'planned' },
      agent: { status: 'stopped', role: 'plan' },
      lifecycle: { canResumeSession: false },
      hasPlan: true,
      hasTasks: true,
      workspace,
      issueCanonicalState: 'in_progress',
    }),
    ['donePlanning', 'startAgent', 'syncMain', 'resetIssue', 'cancel', 'open', 'addToOrderBook', 'tasks', 'runOnDeft'],
  ],
  [
    'planned, with the plan on its branch only and no workspace: start work, never plan again (PAN-8011)',
    baseState({ derived: { issueId: 'PAN-1', state: 'planned' }, hasPlan: true, hasTasks: true, issueCanonicalState: 'in_progress' }),
    ['startAgent', 'resetIssue', 'cancel', 'addToOrderBook', 'tasks', 'runOnDeft'],
  ],
  [
    'working: steer the agent, no start and no sync',
    baseState({
      derived: { issueId: 'PAN-1', state: 'working' },
      panes: WORK_PANE,
      agent: { status: 'running', role: 'work' },
      hasPlan: true,
      hasTasks: true,
      workspace,
      issueCanonicalState: 'in_progress',
    }),
    ['tell', 'doneWork', 'stopAgent', 'restartAgent', 'resetIssue', 'cancel', 'open', 'tasks', 'runOnDeft'],
  ],
  [
    'in-review: review again, never resume or restart the author',
    baseState({ ...stoppedWork, derived: { issueId: 'PAN-1', state: 'in-review', pr: pr('review-requested', 'pending', true) } }),
    ['restartReview', 'syncMain', 'resetIssue', 'cancel', 'open', 'viewPr', 'tasks', 'runOnDeft'],
  ],
  [
    'changes-requested: the one state that offers Resume and Restart',
    baseState({ ...stoppedWork, derived: { issueId: 'PAN-1', state: 'changes-requested', pr: pr('changes-requested', 'pending', true) } }),
    ['restartReview', 'resumeSession', 'restartAgent', 'syncMain', 'resetIssue', 'cancel', 'open', 'viewPr', 'tasks', 'runOnDeft'],
  ],
  [
    'ready: merge is the next step',
    baseState({ ...stoppedWork, derived: { issueId: 'PAN-1', state: 'ready', pr: pr('approved', 'green', true) } }),
    ['merge', 'syncMain', 'resetIssue', 'cancel', 'open', 'viewPr', 'tasks', 'runOnDeft'],
  ],
  [
    'merged: close out, and nothing that would undo the merge',
    baseState({
      ...stoppedWork,
      derived: { issueId: 'PAN-1', state: 'merged', pr: pr('approved', 'green', true) },
      isMerged: true,
      lifecycle: null,
    }),
    ['closeOut', 'open', 'viewPr', 'tasks'],
  ],
  [
    'closed: reopen it, or reclaim the workspace',
    baseState({
      ...stoppedWork,
      derived: { issueId: 'PAN-1', state: 'closed', pr: pr('approved', 'green', true) },
      lifecycle: null,
      issueCanonicalState: 'done',
    }),
    ['reopen', 'destroyWorkspace', 'open', 'viewPr', 'tasks'],
  ],
  [
    'working on Deft: Back to Overdeck replaces Run on Deft (PAN-4849)',
    baseState({
      derived: { issueId: 'PAN-1', state: 'working' },
      panes: WORK_PANE,
      agent: { status: 'running', role: 'work' },
      hasPlan: true,
      hasTasks: true,
      workspace,
      issueCanonicalState: 'in_progress',
      isDeftPipeline: true,
    }),
    ['tell', 'doneWork', 'stopAgent', 'restartAgent', 'resetIssue', 'cancel', 'open', 'tasks', 'backToOverdeck'],
  ],
];

describe('getMenuActions per derived state', () => {
  it.each(cases)('%s', (_name, state, expected) => {
    const actual = getMenuActions(state).map((action) => action.key);

    expect(new Set(actual)).toEqual(new Set(expected));
    expect(actual).toHaveLength(expected.length);
    expect(actual.length).toBeLessThanOrEqual(MENU_CEILING);
  });

  // PAN-8026: Get help is in every state and says nothing about the state, so the rows and the ceiling leave it out.
  it.each(cases)('%s: and Get help, when the tracker has a page for it', (_name, state, expected) => {
    const actual = getMenuActions({ ...state, helpUrl: 'https://example.test/new' }).map((action) => action.key);
    expect(new Set(actual)).toEqual(new Set([...expected, 'getHelp']));
  });

  // PAN-8191: Send to bot is in every open state, so the rows and the ceiling leave it out as well.
  it.each(cases)('%s: and Send to bot, while the issue is open', (_name, state, expected) => {
    const actual = getMenuActions({ ...state, botTarget: 'https://github.com/example/site/issues/1' }).map((action) => action.key);
    const isOver = state.derived?.state === 'merged' || state.derived?.state === 'closed';
    expect(new Set(actual)).toEqual(new Set([...expected, ...(isOver ? [] : ['sendToBot'])]));
  });

  it('never lists a contextual entry', () => {
    for (const [name, state] of cases) {
      const contextual = getMenuActions(state).filter((action) => action.placement !== 'menu');
      expect(contextual.map((action) => action.key), name).toEqual([]);
    }
  });
});

// PAN-5279: an open epic lands in slices; one merged slice is not the epic shipping.
describe('an open epic with a merged slice', () => {
  const epic = baseState({
    derived: {
      issueId: 'PAN-1',
      state: 'planned',
      mergedSlice: { number: 5254, url: 'https://example.test/pr/5254' },
    },
    hasPlan: true,
    hasTasks: true,
    workspace,
    issueCanonicalState: 'in_progress',
    isEpic: true,
    // The membership bucket alone must not turn Close out on.
    isMerged: true,
  });

  it('Close out is not offered for an open epic with a merged slice', () => {
    expect(getMenuActions(epic).map((action) => action.key)).not.toContain('closeOut');
    expect(getEnabledActions(epic).map((action) => action.key)).not.toContain('closeOut');
    expect(deriveIssueActionPhase(epic)).not.toBe('MERGED');
  });

  it('offers no start: its child issues are built instead (PAN-8078)', () => {
    const keys = (state: typeof epic) => getEnabledActions(state).map((action) => action.key);
    for (const key of ['startAgent', 'plan', 'rebuildAndStart']) {
      expect(keys(epic)).not.toContain(key);
      expect(keys({ ...epic, hasPlan: false, hasTasks: false })).not.toContain(key);
    }
  });

  it('still offers Close out for a merged non-epic issue', () => {
    const merged = baseState({ derived: { issueId: 'PAN-1', state: 'merged', pr: pr('approved', 'green', true) }, workspace, hasPr: true });
    expect(getMenuActions(merged).map((action) => action.key)).toContain('closeOut');
    expect(deriveIssueActionPhase(merged)).toBe('MERGED');
  });
});

// PAN-7108 (WI-15, close-out-action-copy.ac1): a kept ticket Overdeck already
// closed out has nothing left to close out.
describe('Close out for a kept, merged ticket (PAN-7108)', () => {
  it('ac1: offers Close out while ticket.closedOut is false', () => {
    const open = baseState({
      derived: { issueId: 'PAN-1', state: 'merged', ticket: { tracker: 'jira', status: 'QA', closedOut: false } },
      workspace,
      isMerged: true,
    });
    expect(getMenuActions(open).map((action) => action.key)).toContain('closeOut');
    expect(getEnabledActions(open).map((action) => action.key)).toContain('closeOut');
  });

  it('ac1: shows Close out as unavailable once ticket.closedOut is true', () => {
    const closedOut = baseState({
      derived: { issueId: 'PAN-1', state: 'merged', ticket: { tracker: 'jira', status: 'QA', closedOut: true } },
      workspace,
      isMerged: true,
    });
    expect(getMenuActions(closedOut).map((action) => action.key)).not.toContain('closeOut');
    expect(getEnabledActions(closedOut).map((action) => action.key)).not.toContain('closeOut');
  });
});

describe('registry copy (FR-5)', () => {
  it('has no planning jargon in any label', () => {
    for (const action of ISSUE_ACTIONS) {
      expect(action.label, action.key).not.toMatch(/done planning|watch planning/i);
    }
  });

  it('describes every action, menu or contextual, in one sentence', () => {
    for (const action of ISSUE_ACTIONS) {
      expect(action.description, action.key).toMatch(/^[^\n]+\.$/);
      expect(action.description, action.key).not.toContain('. ');
    }
  });
});

// PAN-5310: a closed issue's one next move is Reopen — never Plan, Start
// work or Close out, however stale the derived state or the tracker row.
describe('getPhasePrimaryActions for a closed issue (PAN-5310)', () => {
  it('a tracker-done issue with no derived state offers only reopen (ac1)', () => {
    const state = baseState({ derived: null, hasPlan: true, hasTasks: true, issueCanonicalState: 'done' });

    const primary = getPhasePrimaryActions(state, deriveIssueActionPhase(state));

    expect(primary.map((action) => action.key)).toEqual(['reopen']);
    const enabledKeys = new Set(getEnabledActions(state).map((action) => action.key));
    expect(enabledKeys.has('plan')).toBe(false);
    expect(enabledKeys.has('startAgent')).toBe(false);
    expect(enabledKeys.has('closeOut')).toBe(false);
  });

  it('a derived closed state with an open PR offers only reopen, even with a lagging tracker row (ac2)', () => {
    const state = baseState({
      derived: { issueId: 'PAN-1', state: 'closed', pr: pr('review-requested', 'pending', false) },
      issueCanonicalState: 'in_progress',
    });

    const primary = getPhasePrimaryActions(state, deriveIssueActionPhase(state));

    expect(primary.map((action) => action.key)).toEqual(['reopen']);
    expect(getEnabledActions(state).some((action) => action.key === 'reopen')).toBe(true);
  });

  it('a merged issue with an open tracker row keeps closeOut as the primary action (ac3)', () => {
    const state = baseState({
      derived: { issueId: 'PAN-1', state: 'merged' },
      issueCanonicalState: 'in_progress',
    });

    const primary = getPhasePrimaryActions(state, deriveIssueActionPhase(state));

    expect(primary.map((action) => action.key)).toEqual(['closeOut']);
  });
});
