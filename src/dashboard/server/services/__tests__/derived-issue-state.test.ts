import { describe, expect, it, vi } from 'vitest';
import type { BackendPane } from '@overdeck/contracts';

// PAN-7108 (WI-13): loadIssueStateFacts fills `ticket` through mergedTicketFacts,
// never re-deriving the status_owner policy itself.
const mockMergedTicketFacts = vi.hoisted(() => vi.fn(() => null as { tracker: 'jira'; closedOut: boolean; status?: string } | null));
vi.mock('../../../../lib/lifecycle/ticket-close-out.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/lifecycle/ticket-close-out.js')>()),
  mergedTicketFacts: mockMergedTicketFacts,
}));

import {
  DEFAULT_STUCK_AFTER_MS,
  deriveIssueState,
  issueIdFromBranch,
  loadIssueStateFacts,
  mrFromGlabRow,
  toChecksState,
  toChecksStateFromPipeline,
  toReviewState,
  type IssueStateFacts,
} from '../derived-issue-state.js';

const NOW = 1_800_000_000_000;

function facts(overrides: Partial<IssueStateFacts> = {}): IssueStateFacts {
  return {
    issueId: 'PAN-3917',
    issueOpen: true,
    labels: [],
    parkedListed: false,
    specExists: false,
    panes: [],
    prMerged: false,
    apiError: false,
    now: NOW,
    ...overrides,
  };
}

function pane(overrides: Partial<BackendPane> = {}): BackendPane {
  return {
    id: 'w1:p1',
    issue: 'PAN-3917',
    role: 'work',
    harness: 'claude-code',
    model: 'claude-opus-5',
    state: 'working',
    stateSince: NOW,
    ...overrides,
  };
}

describe('deriveIssueState — the nine FR-6 rows', () => {
  it('backlog: issue open, no spec file', () => {
    expect(deriveIssueState(facts()).state).toBe('backlog');
  });

  it('parked: tracker label `parked`', () => {
    expect(deriveIssueState(facts({ labels: ['parked'], specExists: true })).state).toBe('parked');
  });

  it('parked: listed in .pan/parked.md', () => {
    expect(deriveIssueState(facts({ parkedListed: true })).state).toBe('parked');
  });

  it('planned: spec file exists', () => {
    expect(deriveIssueState(facts({ specExists: true })).state).toBe('planned');
  });

  it('working: a live pane carries this issue token', () => {
    expect(deriveIssueState(facts({ specExists: true, panes: [pane()] })).state).toBe('working');
  });

  it('working: feature branch ahead of main with no PR', () => {
    const state = deriveIssueState(facts({
      specExists: true,
      branch: { name: 'feature/pan-3917', aheadOfMain: 3, pushed: true },
    }));
    expect(state.state).toBe('working');
  });

  it('in-review: PR open with review requested', () => {
    const state = deriveIssueState(facts({
      pr: { url: 'u', number: 12, reviewState: 'review-requested', checks: 'pending', mergeable: null },
    }));
    expect(state.state).toBe('in-review');
  });

  it('in-review: a reviewer pane is live even with no PR review request', () => {
    const state = deriveIssueState(facts({
      panes: [pane({ id: 'w1:p2', role: 'review' })],
      pr: { url: 'u', number: 12, reviewState: 'none', checks: 'pending', mergeable: null },
    }));
    expect(state.state).toBe('in-review');
  });

  it('changes-requested: latest PR review state is CHANGES_REQUESTED', () => {
    const state = deriveIssueState(facts({
      panes: [pane()],
      pr: { url: 'u', number: 12, reviewState: 'changes-requested', checks: 'green', mergeable: true },
    }));
    expect(state.state).toBe('changes-requested');
  });

  it('ready: the merge gate proved the approval at the head, checks green, mergeable true', () => {
    const state = deriveIssueState(facts({
      pr: { url: 'u', number: 12, reviewState: 'approved', checks: 'green', mergeable: true },
      prApprovedAtHead: true,
    }));
    expect(state.state).toBe('ready');
  });

  // #4066 review: `ready` is the merge gate's approval rule, not the forge's
  // reviewDecision, so the Merge button and the door agree both ways.
  it('ready for a marker-approved PR whose forge reviewDecision is empty', () => {
    const state = deriveIssueState(facts({
      pr: { url: 'u', number: 12, reviewState: 'none', checks: 'green', mergeable: true },
      prApprovedAtHead: true,
    }));
    expect(state.state).toBe('ready');
  });

  it('not ready on a stale reviewDecision APPROVED the gate has not proven at this head', () => {
    for (const prApprovedAtHead of [false, undefined]) {
      const state = deriveIssueState(facts({
        pr: { url: 'u', number: 12, reviewState: 'approved', checks: 'green', mergeable: true },
        ...(prApprovedAtHead === undefined ? {} : { prApprovedAtHead }),
      }));
      expect(state.state).toBe('in-review');
    }
  });

  it('not ready while the forge says changes were requested', () => {
    const state = deriveIssueState(facts({
      pr: { url: 'u', number: 12, reviewState: 'changes-requested', checks: 'green', mergeable: true },
      prApprovedAtHead: true,
    }));
    expect(state.state).toBe('changes-requested');
  });

  it('ready needs all three: approved with red checks is not ready', () => {
    const state = deriveIssueState(facts({
      pr: { url: 'u', number: 12, reviewState: 'approved', checks: 'red', mergeable: true },
    }));
    expect(state.state).not.toBe('ready');
  });

  it('merged: PR merged', () => {
    const state = deriveIssueState(facts({
      prMerged: true,
      pr: { url: 'u', number: 12, reviewState: 'none', checks: 'green', mergeable: null },
    }));
    expect(state.state).toBe('merged');
  });

  it('closed: issue closed outranks everything', () => {
    const state = deriveIssueState(facts({
      issueOpen: false,
      prMerged: true,
      panes: [pane()],
      pr: { url: 'u', number: 12, reviewState: 'approved', checks: 'green', mergeable: true },
    }));
    expect(state.state).toBe('closed');
  });

  // PAN-7108 (WI-13, derived-ticket-facts): `ticket` is copied only onto `merged`.
  it('ac1: carries ticket when the PR merged and the ticket is kept', () => {
    const state = deriveIssueState(facts({
      prMerged: true,
      pr: { url: 'u', number: 12, reviewState: 'none', checks: 'green', mergeable: null },
      ticket: { tracker: 'jira', status: 'QA', closedOut: false },
    }));
    expect(state.state).toBe('merged');
    expect(state.ticket).toEqual({ tracker: 'jira', status: 'QA', closedOut: false });
  });

  it('ac2: closedOut true and no ticket-driven attention when the workspace is gone', () => {
    const state = deriveIssueState(facts({
      prMerged: true,
      pr: { url: 'u', number: 12, reviewState: 'none', checks: 'green', mergeable: null },
      ticket: { tracker: 'jira', status: 'QA', closedOut: true },
    }));
    expect(state.ticket?.closedOut).toBe(true);
    expect(state.attention).toBeUndefined();
  });

  it('ac3: omits ticket for an unmerged or closed state even when the facts carry one', () => {
    const working = deriveIssueState(facts({
      specExists: true,
      panes: [pane()],
      ticket: { tracker: 'jira', status: 'QA', closedOut: false },
    }));
    expect(working.state).toBe('working');
    expect(working.ticket).toBeUndefined();

    const closed = deriveIssueState(facts({
      issueOpen: false,
      prMerged: true,
      ticket: { tracker: 'jira', status: 'QA', closedOut: false },
    }));
    expect(closed.state).toBe('closed');
    expect(closed.ticket).toBeUndefined();
  });
});

describe('loadIssueStateFacts — ticket (PAN-7108, derived-ticket-facts)', () => {
  it('fills ticket from mergedTicketFacts when the PR merged', async () => {
    mockMergedTicketFacts.mockReturnValue({ tracker: 'jira', status: 'QA', closedOut: false });

    const result = await loadIssueStateFacts('PAN-3917', {
      now: () => NOW,
      readIssue: async () => ({ open: true, labels: [] }),
      readPr: async () => ({ url: 'u', number: 12, reviewState: 'none', checks: 'green', mergeable: null, merged: true }),
      readBranch: async () => null,
      readWorkStart: () => null,
    });

    expect(result.ticket).toEqual({ tracker: 'jira', status: 'QA', closedOut: false });
    expect(mockMergedTicketFacts).toHaveBeenCalledWith('PAN-3917', expect.any(String), { open: true, labels: [] });
  });

  it('leaves ticket unset when the PR has not merged', async () => {
    mockMergedTicketFacts.mockReturnValue({ tracker: 'jira', status: 'QA', closedOut: false });

    const result = await loadIssueStateFacts('PAN-3917', {
      now: () => NOW,
      readIssue: async () => ({ open: true, labels: [] }),
      readPr: async () => ({ url: 'u', number: 12, reviewState: 'none', checks: 'pending', mergeable: null }),
      readBranch: async () => null,
      readWorkStart: () => null,
    });

    expect(result.ticket).toBeUndefined();
  });

  it('leaves ticket unset when mergedTicketFacts answers null (not a kept ticket)', async () => {
    mockMergedTicketFacts.mockReturnValue(null);

    const result = await loadIssueStateFacts('PAN-3917', {
      now: () => NOW,
      readIssue: async () => ({ open: true, labels: [] }),
      readPr: async () => ({ url: 'u', number: 12, reviewState: 'none', checks: 'green', mergeable: null, merged: true }),
      readBranch: async () => null,
      readWorkStart: () => null,
    });

    expect(result.ticket).toBeUndefined();
  });
});

describe('deriveIssueState — precedence', () => {
  it('an open PR with a review requested beats the parked label (W1 note)', () => {
    const state = deriveIssueState(facts({
      labels: ['parked'],
      pr: { url: 'u', number: 12, reviewState: 'review-requested', checks: 'pending', mergeable: null },
    }));
    expect(state.state).toBe('in-review');
  });

  it('a live work pane beats parked', () => {
    expect(deriveIssueState(facts({ labels: ['parked'], panes: [pane()] })).state).toBe('working');
  });

  it('an exited pane does not make an issue working', () => {
    const state = deriveIssueState(facts({ specExists: true, panes: [pane({ state: 'exited' })] }));
    expect(state.state).toBe('planned');
  });
});

describe('deriveIssueState — a Herdr `done` pane is live and idle (PAN-5013)', () => {
  it('a work pane in `done` keeps the issue working', () => {
    const state = deriveIssueState(facts({ specExists: true, panes: [pane({ state: 'done' })] }));
    expect(state.state).toBe('working');
  });

  it('a work pane in `unknown` keeps the issue working: unknown is not death', () => {
    const state = deriveIssueState(facts({ specExists: true, panes: [pane({ state: 'unknown' })] }));
    expect(state.state).toBe('working');
  });

  it('a reviewer pane in `done` keeps the issue in review', () => {
    const state = deriveIssueState(facts({ specExists: true, panes: [pane({ role: 'review', state: 'done' })] }));
    expect(state.state).toBe('in-review');
  });

  it('a `done` pane means the backend tells the story — no workStart carried', () => {
    const workStart = { status: 'not-started' as const, at: '2026-09-29T10:00:00.000Z', error: 'gave up' };
    const branch = { name: 'feature/pan-3917', aheadOfMain: 1, pushed: true };
    const state = deriveIssueState(facts({ branch, panes: [pane({ state: 'done' })], workStart }));
    expect(state.workStart).toBeUndefined();
    expect(state.attention).toBeUndefined();
  });

  it('an exited pane still carries the workStart: it is no live agent', () => {
    const workStart = { status: 'not-started' as const, at: '2026-09-29T10:00:00.000Z', error: 'gave up' };
    const branch = { name: 'feature/pan-3917', aheadOfMain: 1, pushed: true };
    const state = deriveIssueState(facts({ branch, panes: [pane({ state: 'exited' })], workStart }));
    expect(state.workStart).toEqual(workStart);
    expect(state.attention).toBe('work-not-started');
  });

  it('stuck: a `done` pane past the threshold with unpushed commits is idle', () => {
    const state = deriveIssueState(facts({
      panes: [pane({ state: 'done', stateSince: NOW - DEFAULT_STUCK_AFTER_MS - 1 })],
      branch: { name: 'feature/pan-3917', aheadOfMain: 2, pushed: false },
    }));
    expect(state.attention).toBe('stuck');
  });

  it('an exited pane past the threshold is never stuck: nothing is waiting', () => {
    const state = deriveIssueState(facts({
      panes: [pane({ state: 'exited', stateSince: NOW - DEFAULT_STUCK_AFTER_MS - 1 })],
      branch: { name: 'feature/pan-3917', aheadOfMain: 2, pushed: false },
    }));
    expect(state.attention).toBeUndefined();
  });
});

describe('deriveIssueState — the three attention states', () => {
  it('needs-you: a blocked pane is an unanswered question or a permission prompt', () => {
    const state = deriveIssueState(facts({ panes: [pane({ state: 'blocked' })] }));
    expect(state.attention).toBe('needs-you');
  });

  it('stuck: idle past the threshold with unpushed commits', () => {
    const state = deriveIssueState(facts({
      panes: [pane({ state: 'idle', stateSince: NOW - DEFAULT_STUCK_AFTER_MS - 1 })],
      branch: { name: 'feature/pan-3917', aheadOfMain: 2, pushed: false },
    }));
    expect(state.attention).toBe('stuck');
  });

  it('stuck needs unpushed work: an idle pane on a pushed branch is not stuck', () => {
    const state = deriveIssueState(facts({
      panes: [pane({ state: 'idle', stateSince: NOW - DEFAULT_STUCK_AFTER_MS - 1 })],
      branch: { name: 'feature/pan-3917', aheadOfMain: 2, pushed: true },
    }));
    expect(state.attention).toBeUndefined();
  });

  it('api-error: provider failure text in a pane', () => {
    const state = deriveIssueState(facts({ panes: [pane()], apiError: true }));
    expect(state.attention).toBe('api-error');
  });

  it('needs-you outranks api-error', () => {
    const state = deriveIssueState(facts({ panes: [pane({ state: 'blocked' })], apiError: true }));
    expect(state.attention).toBe('needs-you');
  });

  it('no attention when nothing is wrong', () => {
    expect(deriveIssueState(facts({ panes: [pane()] })).attention).toBeUndefined();
  });
});

// PAN-4399: a not-started work-start read is its own attention, distinct
// from needs-you/api-error/stuck, and only means anything while no PR and no
// live pane already tell the same story.
describe('deriveIssueState — work-not-started (PAN-4399)', () => {
  const workStart = { status: 'not-started' as const, at: '2026-09-29T10:00:00.000Z', error: 'gave up' };

  it('a not-started workStart with an ahead branch, no PR and no panes is working + work-not-started', () => {
    const branch = { name: 'feature/pan-3917', aheadOfMain: 1, pushed: true };
    const state = deriveIssueState(facts({ branch, workStart }));
    expect(state.state).toBe('working');
    expect(state.attention).toBe('work-not-started');
    expect(state.workStart).toEqual(workStart);
  });

  it('a live pane means the terminal backend already tells the story — no workStart carried', () => {
    const branch = { name: 'feature/pan-3917', aheadOfMain: 1, pushed: true };
    const state = deriveIssueState(facts({ branch, panes: [pane()], workStart }));
    expect(state.workStart).toBeUndefined();
    expect(state.attention).toBeUndefined();
  });

  it('a retrying workStart carries through without becoming an attention', () => {
    const branch = { name: 'feature/pan-3917', aheadOfMain: 1, pushed: true };
    const retrying = { status: 'retrying' as const, at: '2026-09-29T10:00:00.000Z', nextRetryAt: '2026-09-29T10:10:00.000Z' };
    const state = deriveIssueState(facts({ branch, workStart: retrying }));
    expect(state.workStart).toEqual(retrying);
    expect(state.attention).toBeUndefined();
  });

  it('an already-derived attention outranks work-not-started', () => {
    const branch = { name: 'feature/pan-3917', aheadOfMain: 1, pushed: true };
    const state = deriveIssueState(facts({ branch, apiError: true, workStart }));
    expect(state.attention).toBe('api-error');
    expect(state.workStart).toEqual(workStart);
  });

  // review non-blocking #2: a closed issue is never "waiting on you" for a
  // work agent that never started — the tracker already settled it.
  it('a closed issue carries no workStart and no work-not-started attention', () => {
    const branch = { name: 'feature/pan-3917', aheadOfMain: 1, pushed: true };
    const state = deriveIssueState(facts({ branch, issueOpen: false, workStart }));
    expect(state.state).toBe('closed');
    expect(state.workStart).toBeUndefined();
    expect(state.attention).toBeUndefined();
  });
});

describe('deriveIssueState — payload', () => {
  it('carries the PR and branch facts through unchanged', () => {
    const pr = { url: 'https://github.com/o/r/pull/12', number: 12, reviewState: 'approved' as const, checks: 'green' as const, mergeable: true };
    const branch = { name: 'feature/pan-3917', aheadOfMain: 4, pushed: true };
    const state = deriveIssueState(facts({ pr, branch, prApprovedAtHead: true }));
    expect(state).toEqual({ issueId: 'PAN-3917', state: 'ready', pr, branch });
  });
});

describe('forge shape translation', () => {
  it('maps gh reviewDecision to the contract review state', () => {
    expect(toReviewState('APPROVED', false)).toBe('approved');
    expect(toReviewState('CHANGES_REQUESTED', false)).toBe('changes-requested');
    expect(toReviewState('REVIEW_REQUIRED', false)).toBe('review-requested');
    expect(toReviewState(null, true)).toBe('review-requested');
    expect(toReviewState(null, false)).toBe('none');
  });

  it('maps statusCheckRollup to the aggregate check state', () => {
    expect(toChecksState([])).toBe('pending');
    expect(toChecksState([{ status: 'COMPLETED', conclusion: 'SUCCESS' }])).toBe('green');
    expect(toChecksState([{ status: 'COMPLETED', conclusion: 'SKIPPED' }])).toBe('green');
    expect(toChecksState([{ status: 'COMPLETED', conclusion: 'FAILURE' }])).toBe('red');
    expect(toChecksState([{ status: 'IN_PROGRESS' }])).toBe('pending');
  });

  it('honors a commit status row\'s state (PAN-4589)', () => {
    expect(toChecksState([{ state: 'FAILURE' }])).toBe('red');
    expect(toChecksState([{ state: 'ERROR' }])).toBe('red');
    expect(toChecksState([{ state: 'PENDING' }])).toBe('pending');
    expect(toChecksState([{ state: 'SUCCESS' }, { status: 'COMPLETED', conclusion: 'SUCCESS' }])).toBe('green');
  });
});

describe('deriveIssueState — an open PR is always the pipeline\'s move', () => {
  it('an open PR with no review decision and pending checks is in-review, not parked', () => {
    const state = deriveIssueState(facts({
      labels: ['parked'],
      pr: { url: 'u', number: 12, reviewState: 'none', checks: 'pending', mergeable: null },
    }));
    expect(state.state).toBe('in-review');
  });

  it('an open PR with green checks and no approval is still in-review, not planned', () => {
    const state = deriveIssueState(facts({
      specExists: true,
      pr: { url: 'u', number: 12, reviewState: 'commented', checks: 'green', mergeable: true },
    }));
    expect(state.state).toBe('in-review');
  });
});

describe('forge shape translation — GitLab', () => {
  it('maps a pipeline status to the aggregate check state', () => {
    expect(toChecksStateFromPipeline('success')).toBe('green');
    expect(toChecksStateFromPipeline('skipped')).toBe('green');
    expect(toChecksStateFromPipeline('failed')).toBe('red');
    expect(toChecksStateFromPipeline('running')).toBe('pending');
    expect(toChecksStateFromPipeline(undefined)).toBe('pending');
  });

  it('maps an open merge request, conflicts and all', () => {
    expect(mrFromGlabRow({
      iid: 7, web_url: 'https://gitlab.com/g/r/-/merge_requests/7', state: 'opened',
      detailed_merge_status: 'mergeable', approved: true, head_pipeline: { status: 'success' },
    })).toEqual({
      url: 'https://gitlab.com/g/r/-/merge_requests/7', number: 7,
      reviewState: 'approved', checks: 'green', mergeable: true, merged: false, headSha: null, isDraft: false,
    });
    expect(mrFromGlabRow({ iid: 7, state: 'opened', has_conflicts: true })?.mergeable).toBe(false);
    expect(mrFromGlabRow({ iid: 7, state: 'merged' })?.merged).toBe(true);
    // A closed-unmerged MR is not this issue's MR any more.
    expect(mrFromGlabRow({ iid: 7, state: 'closed' })).toBeNull();
  });
});

describe('issueIdFromBranch', () => {
  it('reads the issue out of a feature branch and nothing else', () => {
    expect(issueIdFromBranch('feature/pan-3917')).toBe('PAN-3917');
    expect(issueIdFromBranch('feature/min-1039')).toBe('MIN-1039');
    expect(issueIdFromBranch('main')).toBeNull();
    expect(issueIdFromBranch(undefined)).toBeNull();
  });
});

describe('api-error pane capture', () => {
  it('skips a Herdr pane rather than shelling out to tmux for a session that is not there', async () => {
    // No readPaneText dep, so the production default runs. A Herdr pane's
    // terminalId differs from its id, which is the gate.
    const facts = await loadIssueStateFacts('PAN-3917', {
      now: () => NOW,
      panes: [{
        id: 'w1:p1', issue: 'PAN-3917', role: 'work', harness: 'h', model: 'm',
        state: 'working', terminalId: 'term-w1p1',
      }],
      readIssue: async () => ({ open: true, labels: [] }),
      readPr: async () => null,
      readBranch: async () => null,
      readWorkStart: () => null,
    });
    expect(facts.apiError).toBe(false);
  });

  it('flags provider-failure text and stops at the first pane that shows it', async () => {
    const reads: string[] = [];
    const facts = await loadIssueStateFacts('PAN-3917', {
      now: () => NOW,
      panes: [
        { id: 'agent-pan-3917', issue: 'PAN-3917', role: 'work', harness: 'h', model: 'm', state: 'working', terminalId: 'agent-pan-3917' },
        { id: 'agent-pan-3917-review', issue: 'PAN-3917', role: 'review', harness: 'h', model: 'm', state: 'working', terminalId: 'agent-pan-3917-review' },
      ],
      readIssue: async () => ({ open: true, labels: [] }),
      readPr: async () => null,
      readBranch: async () => null,
      readPaneText: async (pane) => { reads.push(pane.id); return 'API Error: 429 rate limit'; },
      readWorkStart: () => null,
    });
    expect(facts.apiError).toBe(true);
    expect(reads).toEqual(['agent-pan-3917']);
  });

  it('never reads an exited pane', async () => {
    const reads: string[] = [];
    await loadIssueStateFacts('PAN-3917', {
      now: () => NOW,
      panes: [{ id: 'agent-pan-3917', issue: 'PAN-3917', role: 'work', harness: 'h', model: 'm', state: 'exited', terminalId: 'agent-pan-3917' }],
      readIssue: async () => ({ open: true, labels: [] }),
      readPr: async () => null,
      readBranch: async () => null,
      readPaneText: async (pane) => { reads.push(pane.id); return '429'; },
      readWorkStart: () => null,
    });
    expect(reads).toEqual([]);
  });
});
