/**
 * The one FR-6 derivation (PAN-3917), shared by `pan show` and the dashboard.
 *
 * The nine-row table itself is pinned in
 * `src/dashboard/server/services/__tests__/derived-issue-state.test.ts`, which
 * exercises the same exports through the server adapter. What matters here is
 * the loader contract: who owns each fact, and what an unanswered tracker read
 * is allowed to mean.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// PAN-4383: a test can point project resolution at a temp project; every
// other test keeps the real resolver.
const projectOverride = vi.hoisted(() => ({ value: null as { projectPath: string } | null }));
vi.mock('../../../../src/lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/projects.js')>();
  return {
    ...actual,
    resolveProjectFromIssueSync: (issueId: string) =>
      projectOverride.value ?? actual.resolveProjectFromIssueSync(issueId),
  };
});
vi.mock('../../../../src/lib/pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));

import {
  checksFromGhRow,
  deriveIssueState,
  getDerivedIssueState,
  loadIssueStateFacts,
  prFromGhRow,
  specExistsFor,
  type GhPrRow,
  type IssueStateFacts,
} from '../../../../src/lib/overdeck/derived-issue-state.js';
import { requestOperatorDecision } from '../../../../src/lib/cloister/operator-decision.js';
import { appendPipelineEntry } from '../../../../src/lib/cloister/pipeline-journal.js';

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

/** Offline loader deps: nothing here may touch a tracker, a forge, or tmux. */
const offline = {
  now: () => NOW,
  panes: [],
  readPr: async () => null,
  readBranch: async () => null,
  readPaneText: async () => '',
  // PAN-4399: readWorkStartFacts opens the overdeck DB by default — stub it
  // out so this file stays offline.
  readWorkStart: () => null,
};

describe('planned or working (PAN-8011)', () => {
  const branch = { name: 'feature/pan-3917', aheadOfMain: 2, pushed: true };
  it.each([
    ['commits nobody looked at', { branch }, 'working'],
    ['planning commits', { branch, onlyPlanning: true }, 'planned'],
    ['a work commit', { branch, onlyPlanning: false }, 'working'],
    ['a work commit on a branch that was only fetched', { onlyPlanning: false }, 'working'],
    ['planning commits and a started plan', { branch, onlyPlanning: true, planStarted: true }, 'working'],
    ['a started plan without commits', { planStarted: true }, 'working'],
    ['a started plan and no tracker answer', { planStarted: true, issueOpen: null }, 'planned'],
    ['planning commits without a plan', { branch, onlyPlanning: true, specExists: false }, 'backlog'],
    ['a started plan of an epic with a merged slice', { labels: ['epic'], prMerged: true, planStarted: true }, 'planned'],
  ] as const)('%s', (_, over, state) => {
    expect(deriveIssueState(facts({ specExists: true, ...over })).state).toBe(state);
  });
});

describe('a parked issue says whether its plan is written (PAN-8026)', () => {
  const branch = { name: 'feature/pan-3917', aheadOfMain: 2, pushed: true };
  it.each([
    ['parked by its label, with a spec', { labels: ['parked'], specExists: true }, 'parked', true],
    ['parked in the list, with a spec on its branch only', { parkedListed: true, specExists: true, branch, onlyPlanning: true }, 'parked', true],
    ['parked without a spec', { labels: ['parked'] }, 'parked', undefined],
    ['planned: the state says it', { specExists: true }, 'planned', undefined],
    ['parked label on work that goes on', { labels: ['parked'], specExists: true, branch, onlyPlanning: false }, 'working', undefined],
  ] as const)('%s', (_, over, state, planWritten) => {
    const derived = deriveIssueState(facts(over));
    expect(derived.state).toBe(state);
    expect(derived.planWritten).toBe(planWritten);
  });
});

describe('the tracker owns closed', () => {
  it('a closed issue is closed even with an open pull request', async () => {
    const derived = await getDerivedIssueState('PAN-3917', {
      ...offline,
      readIssue: async () => ({ open: false, labels: [] }),
      readPr: async () => ({
        url: 'https://example.test/pr/1', number: 1, reviewState: 'review-requested' as const,
        checks: 'pending' as const, mergeable: null, merged: false,
      }),
    });
    expect(derived.state).toBe('closed');
  });

  it('an unresolved tracker read is unknown, never open', async () => {
    const loaded = await loadIssueStateFacts('PAN-3917', { ...offline, readIssue: async () => null });
    expect(loaded.issueOpen).toBeNull();

    const derived = await getDerivedIssueState('PAN-3917', { ...offline, readIssue: async () => null });
    expect(derived.state).not.toBe('closed');
    expect(derived.trackerUnknown).toBe(true);
  });

  it('carries no unknown flag once a tracker has answered', async () => {
    const derived = await getDerivedIssueState('PAN-3917', {
      ...offline,
      readIssue: async () => ({ open: true, labels: [] }),
    });
    expect(derived.trackerUnknown).toBeUndefined();
    expect(deriveIssueState(facts({ issueOpen: true })).trackerUnknown).toBeUndefined();
  });

  it('only a tracker answer of "closed" closes the issue', () => {
    expect(deriveIssueState(facts({ issueOpen: false })).state).toBe('closed');
    expect(deriveIssueState(facts({ issueOpen: null })).state).toBe('backlog');
  });

  it('a closed issue with a merged PR carries pr.merged true (PAN-4290)', async () => {
    const derived = await getDerivedIssueState('PAN-3917', {
      ...offline,
      readIssue: async () => ({ open: false, labels: [] }),
      readPr: async () => ({
        url: 'https://example.test/pr/1', number: 1, reviewState: 'approved' as const,
        checks: 'green' as const, mergeable: true, merged: true,
      }),
    });
    expect(derived.state).toBe('closed');
    expect(derived.pr?.merged).toBe(true);
  });

  it('an open PR carries no merged key on pr (PAN-4290)', async () => {
    const derived = await getDerivedIssueState('PAN-3917', {
      ...offline,
      readIssue: async () => ({ open: true, labels: [] }),
      readPr: async () => ({
        url: 'https://example.test/pr/1', number: 1, reviewState: 'review-requested' as const,
        checks: 'pending' as const, mergeable: null, merged: false,
      }),
    });
    expect(derived.pr).not.toHaveProperty('merged');
  });

  it('a draft PR carries pr.isDraft true (PAN-5934)', async () => {
    const derived = await getDerivedIssueState('PAN-3917', {
      ...offline,
      readIssue: async () => ({ open: true, labels: [] }),
      readPr: async () => ({
        url: 'https://example.test/pr/1', number: 1, reviewState: 'review-requested' as const,
        checks: 'pending' as const, mergeable: null, merged: false, isDraft: true,
      }),
    });
    expect(derived.pr?.isDraft).toBe(true);
    expect(derived.state).toBe('in-review');
    expect(derived.attention).toBeUndefined();
  });

  it('a non-draft PR carries no isDraft key (PAN-5934)', async () => {
    const derived = await getDerivedIssueState('PAN-3917', {
      ...offline,
      readIssue: async () => ({ open: true, labels: [] }),
      readPr: async () => ({
        url: 'https://example.test/pr/1', number: 1, reviewState: 'review-requested' as const,
        checks: 'pending' as const, mergeable: null, merged: false,
      }),
    });
    expect(derived.pr).not.toHaveProperty('isDraft');
  });
});

describe('the plan home owns the spec', () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'derived-issue-state-'));
  });

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true });
  });

  function writeSpec(root: string, name: string): void {
    const dir = join(root, '.pan', 'specs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), '{}\n', 'utf8');
  }

  it('finds the promoted, dated spec in the main checkout', () => {
    writeSpec(projectPath, '2026-07-28-PAN-1-some-feature.xbrief.json');
    expect(specExistsFor('PAN-1', projectPath)).toBe(true);
  });

  it('finds the legacy .vbrief spec name too', () => {
    writeSpec(projectPath, '2026-01-01-PAN-1-some-feature.vbrief.json');
    expect(specExistsFor('PAN-1', projectPath)).toBe(true);
  });

  it('finds the spec the planning agent wrote in the issue workspace', () => {
    writeSpec(join(projectPath, 'workspaces', 'feature-pan-1'), '2026-07-28-PAN-1-some-feature.xbrief.json');
    expect(specExistsFor('PAN-1', projectPath)).toBe(true);
  });

  it('accepts the bare <ISSUE>.xbrief.json name as well', () => {
    writeSpec(projectPath, 'PAN-1.xbrief.json');
    expect(specExistsFor('PAN-1', projectPath)).toBe(true);
  });

  it('reports no spec when neither plan home has one', () => {
    writeSpec(projectPath, '2026-07-28-PAN-2-another-issue.xbrief.json');
    expect(specExistsFor('PAN-1', projectPath)).toBe(false);
  });
});

// PAN-5279: an epic lands in slices; a merged PR on an open epic is one slice.
describe('an open epic with a merged slice', () => {
  const slicePr = {
    url: 'https://github.com/eltmon/overdeck/pull/5254', number: 5254, reviewState: 'approved' as const,
    checks: 'green' as const, mergeable: null, merged: true,
  };
  const workPane = {
    id: 'w1:p1', issue: 'PAN-3917', role: 'work' as const, harness: 'claude-code',
    model: 'opus', state: 'working' as const, stateSince: NOW, terminalId: 'w1:p1',
  };

  it('open issue labeled epic with a merged PR does not derive merged', () => {
    const derived = deriveIssueState(facts({ labels: ['epic'], prMerged: true, pr: slicePr }));
    expect(derived.state).not.toBe('merged');
    expect(derived.state).toBe('backlog');
    expect(derived.mergedSlice).toEqual({ number: 5254, url: slicePr.url });
    // The slice's review, checks and merge are not the epic's own.
    expect(derived.pr).toBeUndefined();
  });

  it('falls through to planned when the epic has a spec', () => {
    expect(deriveIssueState(facts({ labels: ['epic'], prMerged: true, pr: slicePr, specExists: true })).state).toBe('planned');
  });

  it('ignores the squash-merged branch\'s leftover commits ahead of main', () => {
    const derived = deriveIssueState(facts({
      labels: ['epic'], prMerged: true, pr: slicePr, specExists: true,
      branch: { name: 'feature/pan-3917', aheadOfMain: 7, pushed: true },
    }));
    expect(derived.state).toBe('planned');
  });

  it('open epic with a merged slice and a live work pane derives working', () => {
    expect(deriveIssueState(facts({ labels: ['epic'], prMerged: true, pr: slicePr, panes: [workPane] })).state).toBe('working');
  });

  it('open non-epic issue with a merged PR still derives merged', () => {
    const derived = deriveIssueState(facts({ prMerged: true, pr: slicePr }));
    expect(derived.state).toBe('merged');
    expect(derived.pr).toEqual(slicePr);
    expect(derived.mergedSlice).toBeUndefined();
  });

  it('a closed epic is closed, and an unknown tracker keeps merged', () => {
    expect(deriveIssueState(facts({ issueOpen: false, labels: ['epic'], prMerged: true, pr: slicePr })).state).toBe('closed');
    expect(deriveIssueState(facts({ issueOpen: null, labels: ['epic'], prMerged: true, pr: slicePr })).state).toBe('merged');
  });

  it('the single-issue loader reads the epic label from the tracker', async () => {
    const derived = await getDerivedIssueState('PAN-3917', {
      ...offline,
      readIssue: async () => ({ open: true, labels: ['Epic', 'needs-handoff'] }),
      readPr: async () => slicePr,
      readBranch: async () => ({ name: 'feature/pan-3917', aheadOfMain: 7, pushed: true }),
    });
    expect(derived.state).not.toBe('merged');
    expect(derived.state).not.toBe('working');
    expect(derived.mergedSlice?.number).toBe(5254);
  });
});

describe('the backend owns liveness', () => {
  it('a live reviewer pane is in review even with no pull request', () => {
    const pane = {
      id: 'w1:p2', issue: 'PAN-3917', role: 'review' as const, harness: 'claude-code',
      model: 'opus', state: 'working' as const, stateSince: NOW, terminalId: 'w1:p2',
    };
    expect(deriveIssueState(facts({ panes: [pane] })).state).toBe('in-review');
  });

  it('a blocked pane is the operator\'s move', () => {
    const pane = {
      id: 'w1:p1', issue: 'PAN-3917', role: 'work' as const, harness: 'claude-code',
      model: 'opus', state: 'blocked' as const, stateSince: NOW, terminalId: 'w1:p1',
    };
    expect(deriveIssueState(facts({ panes: [pane] })).attention).toBe('needs-you');
  });
});

// PAN-7130: with no tracker answer, leftover commits on a branch ahead of
// main prove nothing — a squash merge leaves that forever — and the
// dashboard needs to tell "a live agent" from "unmerged commits, no agent".
describe('an unknown tracker does not derive working from leftover commits (PAN-7130)', () => {
  const workPane = {
    id: 'w1:p1', issue: 'PAN-3917', role: 'work' as const, harness: 'claude-code',
    model: 'opus', state: 'working' as const, stateSince: NOW, terminalId: 'w1:p1',
  };
  const exitedPane = {
    id: 'w1:p1', issue: 'PAN-3917', role: 'work' as const, harness: 'claude-code',
    model: 'opus', state: 'exited' as const, stateSince: NOW, terminalId: 'w1:p1',
  };
  const branch = { name: 'feature/pan-3917', aheadOfMain: 2, pushed: true };

  it('(ac1) an unknown tracker with a branch ahead of main and no pane is not working', () => {
    const derived = deriveIssueState(facts({ issueOpen: null, branch }));
    expect(derived.state).not.toBe('working');
    expect(derived.trackerUnknown).toBe(true);
  });

  it('(ac2) an open tracker with a branch ahead of main and no pane is working, with no agentLive', () => {
    const derived = deriveIssueState(facts({ issueOpen: true, branch }));
    expect(derived.state).toBe('working');
    expect(derived.agentLive).toBeUndefined();
  });

  it('(ac3) a live work pane is working with agentLive true, whether the tracker is open or unknown', () => {
    expect(deriveIssueState(facts({ issueOpen: true, panes: [workPane] }))).toMatchObject({ state: 'working', agentLive: true });
    expect(deriveIssueState(facts({ issueOpen: null, panes: [workPane] }))).toMatchObject({ state: 'working', agentLive: true });
  });

  it('(ac4) an exited pane carries no agentLive', () => {
    const derived = deriveIssueState(facts({ issueOpen: true, panes: [exitedPane] }));
    expect(derived.agentLive).toBeUndefined();
  });
});

// PAN-7130: the stored-merged-PR fallback, for the single-issue loader. The
// batch door's wiring (and the ac5 call-count test) lives in
// derived-issue-state-batch.test.ts, beside loadIssueStatesForProject's other tests.
describe('the stored-merged-PR fallback (PAN-7130)', () => {
  const storedPr = {
    url: 'https://github.com/eltmon/overdeck/pull/99', number: 99, reviewState: 'none' as const,
    checks: 'green' as const, mergeable: null, merged: true, headRef: 'feature/pan-3917',
  };

  it('(ac1) derives merged from a stored merged PR when the tracker is unknown and no PR is listed', async () => {
    const derived = await getDerivedIssueState('PAN-3917', {
      ...offline,
      readIssue: async () => null,
      readStoredMergedPrs: async () => new Map([['PAN-3917', { pr: storedPr, title: 'Stored title' }]]),
    });
    expect(derived.state).toBe('merged');
    expect(derived.pr?.merged).toBe(true);
  });

  it('(ac2) does not use the stored PR for an open issue', async () => {
    const derived = await getDerivedIssueState('PAN-3917', {
      ...offline,
      readIssue: async () => ({ open: true, labels: [] }),
      readStoredMergedPrs: async () => new Map([['PAN-3917', { pr: storedPr, title: 'Stored title' }]]),
    });
    expect(derived.state).not.toBe('merged');
    expect(derived.pr).toBeUndefined();
  });
});

// PAN-4383: an open `pan ask` decision is the operator's move.
describe('the pipeline journal owns an open operator decision', () => {
  const idleWithUnpushedWork = {
    panes: [{
      id: 'w1:p1', issue: 'PAN-3917', role: 'work' as const, harness: 'claude-code',
      model: 'opus', state: 'idle' as const, stateSince: NOW - 17 * 60 * 60_000, terminalId: 'w1:p1',
    }],
    branch: { name: 'feature/pan-3917', aheadOfMain: 3, pushed: false },
  };

  it('needs you when a decision is open, even where the agent would otherwise be stuck', () => {
    expect(deriveIssueState(facts({ ...idleWithUnpushedWork, operatorDecisionOpen: true })).attention).toBe('needs-you');
  });

  it('needs you for a deferred verification that needs the operator, until the PR merges or the issue closes (PAN-5762)', () => {
    expect(deriveIssueState(facts({ verificationDeferralNeedsYou: true })).attention).toBe('needs-you');
    expect(deriveIssueState(facts({ verificationDeferralNeedsYou: true, prMerged: true })).attention).toBeUndefined();
    expect(deriveIssueState(facts({ verificationDeferralNeedsYou: true, issueOpen: false })).attention).toBeUndefined();
  });

  it('keeps the old result when no decision is open', () => {
    expect(deriveIssueState(facts({ ...idleWithUnpushedWork, operatorDecisionOpen: false })).attention).toBe('stuck');
    expect(deriveIssueState(facts({ operatorDecisionOpen: false })).attention).toBeUndefined();
  });
});

describe('the loader reads an open operator decision from the workspace journal (PAN-4383)', () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'derived-issue-state-decision-'));
    projectOverride.value = { projectPath };
  });

  afterEach(() => {
    projectOverride.value = null;
    rmSync(projectPath, { recursive: true, force: true });
  });

  it('carries operatorDecisionOpen true while the issue workspace has an open decision', async () => {
    const workspace = join(projectPath, 'workspaces', 'feature-pan-3917');
    mkdirSync(workspace, { recursive: true });
    requestOperatorDecision(workspace, {
      issueId: 'PAN-3917', agentId: 'agent-pan-3917', question: 'Rotate the token?', options: ['Yes', 'No'],
    });

    const loaded = await loadIssueStateFacts('PAN-3917', { ...offline, readIssue: async () => ({ open: true, labels: [] }) });

    expect(loaded.operatorDecisionOpen).toBe(true);
    expect(deriveIssueState(loaded).attention).toBe('needs-you');
  });

  it('carries operatorDecisionOpen false when the workspace journal has none', async () => {
    const loaded = await loadIssueStateFacts('PAN-3917', { ...offline, readIssue: async () => ({ open: true, labels: [] }) });

    expect(loaded.operatorDecisionOpen).toBe(false);
  });

  it('derives needs-you from a deferred verification at the cap, and drops it when a new run starts (PAN-5762)', async () => {
    const workspace = join(projectPath, 'workspaces', 'feature-pan-3917');
    mkdirSync(workspace, { recursive: true });
    const deferral = () => appendPipelineEntry(workspace, {
      type: 'verification.deferred', issueId: 'PAN-3917', source: 'request-review',
      data: { failedCheck: 'api-build', reason: 'container is not running', head: 'abcd1234' },
    });
    const load = () => loadIssueStateFacts('PAN-3917', { ...offline, readIssue: async () => ({ open: true, labels: [] }) });

    deferral();
    deferral();
    expect((await load()).verificationDeferralNeedsYou).toBeUndefined();
    deferral();
    const capped = await load();
    expect(capped.verificationDeferralNeedsYou).toBe(true);
    expect(deriveIssueState(capped).attention).toBe('needs-you');

    // The operator fixed the stack and requested review: a new run is under way.
    appendPipelineEntry(workspace, { type: 'verification.started', issueId: 'PAN-3917', source: 'request-review', data: { head: 'abcd1234' } });
    expect(deriveIssueState(await load()).attention).toBeUndefined();
  });
});

// PAN-4605: an open PR on the pipeline branch that no pipeline workspace picked up.
describe('an outside PR is the operator\'s move', () => {
  const outside = { prNumber: 7, fix: 'Run `pan review request PAN-3917`.', worktreePath: '/home/me/hoff' };

  it('derives the attention and copies the detail for an open issue', () => {
    const derived = deriveIssueState(facts({ prOutsidePipeline: outside }));
    expect(derived.attention).toBe('pr-outside-pipeline');
    expect(derived.prOutsidePipeline).toEqual(outside);
  });

  it('derives no attention while a conversation works on the branch (PAN-6824)', () => {
    const working = { ...outside, workingConversation: '20261219-6193' };
    const derived = deriveIssueState(facts({ prOutsidePipeline: working }));
    expect(derived.attention).toBeUndefined();
    expect(derived.prOutsidePipeline).toEqual(working);
  });

  it('derives neither for a closed issue', () => {
    const derived = deriveIssueState(facts({ issueOpen: false, prOutsidePipeline: outside }));
    expect(derived.attention).toBeUndefined();
    expect(derived.prOutsidePipeline).toBeUndefined();
  });

  it('a blocked live pane still wins', () => {
    const pane = {
      id: 'w1:p1', issue: 'PAN-3917', role: 'work' as const, harness: 'claude-code',
      model: 'opus', state: 'blocked' as const, stateSince: NOW, terminalId: 'w1:p1',
    };
    expect(deriveIssueState(facts({ panes: [pane], prOutsidePipeline: outside })).attention).toBe('needs-you');
  });
});

describe('checksFromGhRow (PAN-5042: the closed listing never fetches statusCheckRollup)', () => {
  it('reports green for a merged row with no rollup', () => {
    expect(checksFromGhRow({ state: 'MERGED', mergedAt: '2026-11-04T00:00:00Z' })).toBe('green');
    expect(prFromGhRow({ number: 5, state: 'MERGED', mergedAt: '2026-11-04T00:00:00Z' })).toEqual(
      expect.objectContaining({ checks: 'green', merged: true }),
    );
  });

  it('still reports the real rollup state for a merged row that carries one', () => {
    const row: GhPrRow = {
      number: 6, state: 'MERGED', mergedAt: '2026-11-04T00:00:00Z',
      statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }],
    };
    expect(checksFromGhRow(row)).toBe('red');
    expect(prFromGhRow(row)).toEqual(expect.objectContaining({ checks: 'red' }));
  });

  it('reports pending for an open row with no rollup, and for one with an empty rollup', () => {
    expect(checksFromGhRow({ state: 'OPEN', mergedAt: null })).toBe('pending');
    expect(checksFromGhRow({ state: 'OPEN', mergedAt: null, statusCheckRollup: [] })).toBe('pending');
  });
});
