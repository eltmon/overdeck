import { describe, expect, it } from 'vitest';
import { derivePipelineState, hasLivePane, isPaneLive } from '../issuePipelineState';
import { issueStateWords } from '../issueStateWords';
import { userFacingDisplay } from '../simple/userFacingState';
import type { BackendPane, DerivedIssueState, DerivedIssueStateName, Issue } from '../../types';

const derived = (state: DerivedIssueStateName, over: Partial<DerivedIssueState> = {}): DerivedIssueState => ({
  issueId: 'PAN-1',
  state,
  ...over,
});

const pane = (role: BackendPane['role'], state: BackendPane['state']): BackendPane => ({
  id: `pane-${role}`,
  issue: 'PAN-1',
  role,
  harness: 'claude-code',
  model: 'claude-opus-5',
  state,
});

describe('isPaneLive / hasLivePane', () => {
  it('counts idle, working and blocked panes as live', () => {
    expect(isPaneLive(pane('work', 'idle'))).toBe(true);
    expect(isPaneLive(pane('work', 'working'))).toBe(true);
    expect(isPaneLive(pane('work', 'blocked'))).toBe(true);
    expect(isPaneLive(pane('work', 'done'))).toBe(false);
    expect(isPaneLive(pane('work', 'exited'))).toBe(false);
    expect(isPaneLive(pane('work', 'unknown'))).toBe(false);
  });

  it('matches by role', () => {
    const panes = [pane('plan', 'working'), pane('work', 'exited')];
    expect(hasLivePane(panes, 'plan')).toBe(true);
    expect(hasLivePane(panes, 'work')).toBe(false);
    expect(hasLivePane(undefined, 'work')).toBe(false);
  });
});

describe('derivePipelineState (PAN-3917)', () => {
  it('planned + a live plan pane → planning_active; without one → awaiting work', () => {
    expect(derivePipelineState({ derived: derived('planned'), panes: [pane('plan', 'working')] })).toBe('planning_active');
    expect(derivePipelineState({ derived: derived('planned'), panes: [pane('plan', 'exited')] })).toBe('planning_done_awaiting_work');
    expect(derivePipelineState({ derived: derived('planned') })).toBe('planning_done_awaiting_work');
  });

  it('working + a live work pane → running; without one → idle', () => {
    expect(derivePipelineState({ derived: derived('working'), panes: [pane('work', 'working')] })).toBe('in_progress_work_running');
    expect(derivePipelineState({ derived: derived('working'), panes: [pane('work', 'exited')] })).toBe('in_progress_work_idle');
  });

  // PAN-4399: a gave-up auto-start with no live work pane reads as awaiting
  // work, same as a plan nobody started — Start work is the right action.
  it('working + attention work-not-started + no live work pane → awaiting work', () => {
    expect(derivePipelineState({ derived: derived('working', { attention: 'work-not-started' }) })).toBe('planning_done_awaiting_work');
  });

  it('working + attention work-not-started + a live work pane → still running', () => {
    expect(derivePipelineState({
      derived: derived('working', { attention: 'work-not-started' }),
      panes: [pane('work', 'working')],
    })).toBe('in_progress_work_running');
  });

  it('a retrying workStart does not change the idle mapping', () => {
    expect(derivePipelineState({
      derived: derived('working', {
        workStart: { status: 'retrying', at: '2026-09-29T10:00:00.000Z' },
      }),
    })).toBe('in_progress_work_idle');
  });

  it('reads the review states off the derived state and the PR review state', () => {
    expect(derivePipelineState({ derived: derived('in-review') })).toBe('in_review_reviewers_running');
    expect(derivePipelineState({
      derived: derived('in-review', { pr: { url: 'u', number: 1, reviewState: 'approved', checks: 'pending', mergeable: true } }),
    })).toBe('in_review_approved');
    expect(derivePipelineState({ derived: derived('changes-requested') })).toBe('in_review_changes_requested');
  });

  it('maps the terminal states', () => {
    expect(derivePipelineState({ derived: derived('ready') })).toBe('ready_to_merge');
    expect(derivePipelineState({ derived: derived('merged') })).toBe('merged');
    expect(derivePipelineState({ derived: derived('closed') })).toBe('done');
    expect(derivePipelineState({ derived: derived('backlog') })).toBe('generic');
    expect(derivePipelineState({})).toBe('generic');
  });

  // PAN-7108 (WI-14, issue-page-both-facts.ac3/ac4): a closed-out kept ticket
  // completes the phase rail; without derived.ticket nothing changes.
  it('merged with ticket.closedOut true completes the phase rail as done', () => {
    expect(derivePipelineState({
      derived: derived('merged', { ticket: { tracker: 'jira', status: 'QA', closedOut: true } }),
    })).toBe('done');
  });

  it('merged with ticket.closedOut false stays merged', () => {
    expect(derivePipelineState({
      derived: derived('merged', { ticket: { tracker: 'jira', status: 'QA', closedOut: false } }),
    })).toBe('merged');
  });

  it('merged with no ticket field renders the same as before', () => {
    expect(derivePipelineState({ derived: derived('merged') })).toBe('merged');
  });

  it('only the tracker separates canceled from done', () => {
    expect(derivePipelineState({ derived: derived('closed'), issueCanonicalState: 'canceled' })).toBe('canceled');
  });

  // PAN-5310: before (or without) a derived state, a tracker-closed issue is
  // done — never "Not started".
  it('falls back to the tracker\'s done when there is no derived state', () => {
    expect(derivePipelineState({ derived: null, issueCanonicalState: 'done' })).toBe('done');
    expect(derivePipelineState({ derived: null, issueCanonicalState: 'Done' })).toBe('done');
    expect(derivePipelineState({ derived: null, issueCanonicalState: 'in_progress' })).toBe('generic');
  });

  it('a derived-less tracker-done issue reads as Closed, not Not started', () => {
    const display = userFacingDisplay({
      words: issueStateWords({ derived: undefined, issue: { state: 'done' } as Issue, standing: null, now: 0 }),
      pipelineState: derivePipelineState({ derived: null, issueCanonicalState: 'done' }),
    });
    expect(display.title).toBe('Closed');
    expect(display.state).toBe('done');
    expect(display.primaryAction).not.toBe('Start work');
  });
});
