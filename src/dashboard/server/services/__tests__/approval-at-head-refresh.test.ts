/**
 * PAN-4597: the approval refresher keeps an approved, green, mergeable PR
 * `ready` past the merge gate answer's TTL, without a forge read on the
 * request path and without re-asking the gate every tick.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GATE_ANSWER_REFRESH_AFTER_MS,
  GATE_ANSWER_TTL_MS,
  approvalAtHeadNeedsRefresh,
  cachedApprovalAtHead,
  recordApprovalAtHead,
  resetApprovalAtHeadCache,
} from '../../../../lib/cloister/approval-at-head.js';
import { loadIssueStatesForProject, mrFromGlabRow, prFromGhRow, type GhPrRow, type GlabMrRow, type LoadedPr } from '../../../../lib/overdeck/derived-issue-state.js';
import { evaluateMemberPrApprovalAtHead } from '../../../../lib/cloister/merge-gate.js';
import { emptyPrFacts, type GitHubReviewsAtHead, type PrFacts } from '../../../../lib/cloister/pr-facts.js';
import { resetApprovalAtHeadRefresh, runApprovalAtHeadRefreshTick } from '../approval-at-head-refresh.js';

const PROJECT = '/nonexistent/pan-4597-project';
const HEAD = 'fe54b029'.padEnd(40, '0');

function row(overrides: Partial<GhPrRow> = {}): GhPrRow {
  return {
    number: 4587,
    url: 'https://github.com/eltmon/overdeck/pull/4587',
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    reviewDecision: 'APPROVED',
    statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
    headRefName: 'feature/pan-4583',
    headRefOid: HEAD,
    isDraft: false,
    ...overrides,
  };
}

function openPrs(rows: GhPrRow[]): Array<{ issueId: string; pr: LoadedPr }> {
  return rows.map((r) => ({ issueId: r.headRefName!.replace('feature/', '').toUpperCase(), pr: prFromGhRow(r)! }));
}

/** A gate that approves at the head, recording its answer as the real gate does. */
function approvingGate(head = HEAD) {
  return vi.fn(async (issueId: string) => {
    recordApprovalAtHead({
      issueId, headSha: head, open: true, draft: false, exists: true,
      forge: 'github', approved: true, approvedAtHead: true, changesRequested: false,
    });
  });
}

async function derivedState(rows: GhPrRow[]): Promise<string | undefined> {
  const states = await loadIssueStatesForProject(PROJECT, ['PAN-4583'], {
    listPullRequests: async () => rows,
    panes: [],
    readWorkStart: () => null,
  });
  return states.get('PAN-4583')?.state;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-24T08:20:00.000Z'));
  resetApprovalAtHeadCache();
  resetApprovalAtHeadRefresh();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('approval-at-head refresher (PAN-4597)', () => {
  it('without a refresh, the gate answer expires and the PR decays to in-review (the bug)', async () => {
    const rows = [row()];
    await approvingGate()('PAN-4583');
    expect(await derivedState(rows)).toBe('ready');

    vi.advanceTimersByTime(GATE_ANSWER_TTL_MS + 1_000);
    expect(await derivedState(rows)).toBe('in-review');
  });

  it('keeps the PR ready past GATE_ANSWER_TTL_MS when the tick runs', async () => {
    const rows = [row()];
    const evaluateGate = approvingGate();
    const deps = { listProjectPaths: () => [PROJECT], listOpenPullRequests: async () => openPrs(rows), evaluateGate };

    // First tick: no answer yet, so the gate runs and the PR derives ready.
    expect(await runApprovalAtHeadRefreshTick(deps)).toEqual(['PAN-4583']);
    expect(await derivedState(rows)).toBe('ready');

    // Ticks every minute, as the reconciler runs them.
    for (let minute = 1; minute <= 12; minute += 1) {
      vi.advanceTimersByTime(60_000);
      await runApprovalAtHeadRefreshTick(deps);
      expect(await derivedState(rows), `minute ${minute}`).toBe('ready');
    }
    // Past the first answer's TTL, refreshed roughly once per refresh window.
    expect(12 * 60_000).toBeGreaterThan(GATE_ANSWER_TTL_MS);
    expect(evaluateGate.mock.calls.length).toBeLessThanOrEqual(1 + Math.ceil((12 * 60_000) / GATE_ANSWER_REFRESH_AFTER_MS));
    expect(evaluateGate.mock.calls.length).toBeGreaterThan(1);
  });

  it('asks the gate once per head inside the refresh window, and at once for a new head', async () => {
    let rows = [row()];
    const evaluateGate = approvingGate();
    const deps = { listProjectPaths: () => [PROJECT], listOpenPullRequests: async () => openPrs(rows), evaluateGate };

    await runApprovalAtHeadRefreshTick(deps);
    vi.advanceTimersByTime(60_000);
    expect(await runApprovalAtHeadRefreshTick(deps)).toEqual([]);
    expect(evaluateGate).toHaveBeenCalledTimes(1);

    // A push moves the head: the old answer no longer applies, so the gate runs now.
    const newHead = 'abc12345'.padEnd(40, '0');
    rows = [row({ headRefOid: newHead })];
    evaluateGate.mockImplementation(approvingGate(newHead));
    expect(await runApprovalAtHeadRefreshTick(deps)).toEqual(['PAN-4583']);
    expect(cachedApprovalAtHead('PAN-4583', newHead)).toBe(true);
  });

  it('does not re-ask every tick when the gate records nothing (a failing read)', async () => {
    const rows = [row()];
    const evaluateGate = vi.fn(async () => undefined);
    const deps = { listProjectPaths: () => [PROJECT], listOpenPullRequests: async () => openPrs(rows), evaluateGate };

    await runApprovalAtHeadRefreshTick(deps);
    vi.advanceTimersByTime(60_000);
    await runApprovalAtHeadRefreshTick(deps);
    expect(evaluateGate).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(GATE_ANSWER_REFRESH_AFTER_MS);
    await runApprovalAtHeadRefreshTick(deps);
    expect(evaluateGate).toHaveBeenCalledTimes(2);
  });

  it('only PRs the forge reports approved, green and mergeable are candidates', async () => {
    const rows = [
      row({ headRefName: 'feature/pan-1', reviewDecision: 'REVIEW_REQUIRED' }),
      row({ headRefName: 'feature/pan-2', statusCheckRollup: [{ status: 'IN_PROGRESS', conclusion: null }] }),
      row({ headRefName: 'feature/pan-3', mergeable: 'CONFLICTING' }),
      row({ headRefName: 'feature/pan-4', reviewDecision: 'CHANGES_REQUESTED' }),
      row({ headRefName: 'feature/pan-5' }),
    ];
    const evaluateGate = vi.fn(async () => undefined);
    const refreshed = await runApprovalAtHeadRefreshTick({
      listProjectPaths: () => [PROJECT], listOpenPullRequests: async () => openPrs(rows), evaluateGate,
    });
    expect(refreshed).toEqual(['PAN-5']);
  });

  it('asks the gate at most once per issue per tick, even with a non-candidate row first (ac1, PAN-5789 WI-6)', async () => {
    const rows = [
      row({ headRefName: 'feature/pan-9', reviewDecision: 'REVIEW_REQUIRED' }),
      row({ headRefName: 'feature/pan-9' }),
    ];
    const evaluateGate = vi.fn(async () => undefined);
    const refreshed = await runApprovalAtHeadRefreshTick({
      listProjectPaths: () => [PROJECT], listOpenPullRequests: async () => openPrs(rows), evaluateGate,
    });
    expect(refreshed).toEqual(['PAN-9']);
    expect(evaluateGate).toHaveBeenCalledTimes(1);
  });

  it('two candidate heads of one issue: ticks at +0, +1, +2 and +3 minutes call the gate 1, 1, 0, 1 times (ac2, PAN-5789 WI-6)', async () => {
    const headA = 'aaaaaaaa'.padEnd(40, '0');
    const headB = 'bbbbbbbb'.padEnd(40, '0');
    const rows = [
      row({ headRefName: 'feature/pan-9', headRefOid: headA }),
      row({ headRefName: 'feature/pan-9', headRefOid: headB }),
    ];
    const evaluateGate = vi.fn(async () => undefined);
    const deps = {
      listProjectPaths: () => [PROJECT], listOpenPullRequests: async () => openPrs(rows), evaluateGate,
      needsRefresh: () => true,
    };

    await runApprovalAtHeadRefreshTick(deps);
    expect(evaluateGate).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(60_000);
    await runApprovalAtHeadRefreshTick(deps);
    expect(evaluateGate).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(60_000);
    await runApprovalAtHeadRefreshTick(deps);
    expect(evaluateGate).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(60_000);
    await runApprovalAtHeadRefreshTick(deps);
    expect(evaluateGate).toHaveBeenCalledTimes(3);
  });

  it('a failed listing or gate is logged and the pass continues', async () => {
    const log = vi.fn();
    const evaluateGate = vi.fn(async (issueId: string) => {
      if (issueId === 'PAN-1') throw new Error('gh exploded');
    });
    const refreshed = await runApprovalAtHeadRefreshTick({
      listProjectPaths: () => ['/broken', PROJECT],
      listOpenPullRequests: async (path) => {
        if (path === '/broken') throw new Error('listing failed');
        return openPrs([row({ headRefName: 'feature/pan-1' }), row({ headRefName: 'feature/pan-2' })]);
      },
      evaluateGate,
      log,
    });
    expect(refreshed).toEqual(['PAN-2']);
    expect(log.mock.calls.map(([m]) => m).join('\n')).toMatch(/listing for \/broken failed[\s\S]*gate for PAN-1 failed/);
  });
});

describe('GitLab MRs as refresh candidates (#5792)', () => {
  const MR_HEAD = 'ab12cd34'.padEnd(40, '0');

  /** A GitLab list row: no `approved`, no `head_pipeline`. */
  function mrRow(iid: number, overrides: Partial<GlabMrRow> = {}): GlabMrRow {
    return {
      iid, web_url: `https://gitlab.com/me/api/-/merge_requests/${iid}`, state: 'opened',
      source_branch: `feature/min-${iid}`, detailed_merge_status: 'mergeable', sha: MR_HEAD, ...overrides,
    };
  }

  function openMrs(rows: GlabMrRow[], { ciNone = false, repoPath = PROJECT } = {}) {
    return rows.map((r) => ({
      issueId: `MIN-${r.iid}`, pr: mrFromGlabRow(r)!, glabRow: r,
      repo: { repoPath, ...(ciNone ? { ciNone: true } : {}) },
    }));
  }

  function facts(overrides: Partial<PrFacts>): PrFacts {
    return {
      issueId: 'MIN-1', forge: 'gitlab', url: null, number: null, exists: true, open: true, merged: false, closed: false,
      draft: false, headSha: MR_HEAD, headBranch: null, reviewDecision: 'APPROVED', approved: true,
      changesRequested: false, mergeable: true, mergeableState: 'mergeable', checks: 'green', testChecks: 'none',
      ...overrides,
    } as PrFacts;
  }

  it('asks the gate for a GitLab MR whose own facts are approved, green and mergeable, though its list row shows neither', async () => {
    const rows = [mrRow(1), mrRow(2), mrRow(3), mrRow(4), mrRow(5, { has_conflicts: true }), mrRow(6, { draft: true })];
    expect(mrFromGlabRow(rows[0]!)).toMatchObject({ reviewState: 'none', checks: 'pending' });
    const byIid: Record<number, Partial<PrFacts>> = {
      1: {},
      2: { approved: false },
      3: { checks: 'pending' },
      4: { error: 'GitLab MR view failed for !4: HTTP 429' },
    };
    const gitlabMrFacts = vi.fn(async (_repoPath: string, _issueId: string, r: GlabMrRow) => facts(byIid[r.iid!] ?? {}));
    const evaluateGate = vi.fn(async () => undefined);

    const refreshed = await runApprovalAtHeadRefreshTick({
      listProjectPaths: () => [PROJECT], listOpenPullRequests: async () => openMrs(rows), evaluateGate, gitlabMrFacts,
    });

    expect(refreshed).toEqual(['MIN-1']);
    expect(evaluateGate.mock.calls).toEqual([['MIN-1']]);
    // A conflicted or draft MR is ruled out by its row, before any facts read.
    expect(gitlabMrFacts.mock.calls.map(([, , r]) => r.iid)).toEqual([1, 2, 3, 4]);
  });

  // #6818: the one-PR gate reads only the first GitLab member with an open MR.
  it("records a polyrepo member MR's answer from its own facts, never through the one-PR gate", async () => {
    const gitlabMrFacts = vi.fn(async () => facts({ issueId: 'MIN-9' }));
    const evaluateGate = vi.fn(async () => undefined);

    const refreshed = await runApprovalAtHeadRefreshTick({
      listProjectPaths: () => [PROJECT], evaluateGate, gitlabMrFacts,
      listOpenPullRequests: async () => openMrs([mrRow(9)], { repoPath: `${PROJECT}/api` }),
    });

    expect(refreshed).toEqual(['MIN-9']);
    expect(evaluateGate).not.toHaveBeenCalled();
    expect(cachedApprovalAtHead('MIN-9', MR_HEAD)).toBe(true);
  });

  it('a member that declares ci: none is a candidate with no pipeline', async () => {
    const gitlabMrFacts = vi.fn(async () => facts({ checks: 'none' }));
    const evaluateGate = vi.fn(async () => undefined);

    const refreshed = await runApprovalAtHeadRefreshTick({
      listProjectPaths: () => [PROJECT], listOpenPullRequests: async () => openMrs([mrRow(7)], { ciNone: true }), evaluateGate, gitlabMrFacts,
    });

    expect(refreshed).toEqual(['MIN-7']);
  });

  it('a fresh gate answer for the head skips the facts read entirely', async () => {
    recordApprovalAtHead({
      issueId: 'MIN-8', headSha: MR_HEAD, open: true, draft: false, exists: true,
      forge: 'gitlab', approved: true, changesRequested: false,
    });
    const gitlabMrFacts = vi.fn(async () => facts({}));
    const evaluateGate = vi.fn(async () => undefined);

    await runApprovalAtHeadRefreshTick({
      listProjectPaths: () => [PROJECT], listOpenPullRequests: async () => openMrs([mrRow(8)]), evaluateGate, gitlabMrFacts,
    });

    expect(gitlabMrFacts).not.toHaveBeenCalled();
    expect(evaluateGate).not.toHaveBeenCalled();
  });
});

describe('polyrepo GitHub member rows (PAN-5794)', () => {
  const MEMBER_HEAD = 'cccc333300000000000000000000000000000000';
  const MEMBER_URL = 'https://github.com/mindyournow/myn-skills/pull/9';
  const GITLAB_URL = 'https://gitlab.com/mindyournow/api/-/merge_requests/1';
  const MR_HEAD = 'ab12cd34'.padEnd(40, '0');

  function memberFacts(overrides: Partial<PrFacts> = {}): PrFacts {
    return {
      ...emptyPrFacts('MIN-5'),
      forge: 'github', url: MEMBER_URL, number: 9, exists: true, open: true, draft: false,
      headSha: MEMBER_HEAD, reviewDecision: 'APPROVED', approved: true, approvedAtHead: false,
      changesRequested: false, mergeable: true, checks: 'green',
      ...overrides,
    };
  }

  function memberRow() {
    return [{
      issueId: 'MIN-5',
      pr: prFromGhRow(row({ url: MEMBER_URL, number: 9, headRefName: 'feature/min-5', headRefOid: MEMBER_HEAD }))!,
      repo: { repoPath: '/fake/myn/myn-skills' },
    }];
  }

  /** The real evaluateMemberPrApprovalAtHead, with its forge read stubbed. */
  function realEvaluateMemberGate(readFacts = vi.fn(async () => memberFacts())) {
    const readReviews = vi.fn(async (): Promise<GitHubReviewsAtHead> => ({
      headRefOid: MEMBER_HEAD,
      reviews: [{ state: 'APPROVED', author: { login: 'eltmon' }, authorAssociation: 'MEMBER', commit: { oid: MEMBER_HEAD } }],
    }));
    return {
      readFacts,
      readReviews,
      evaluateMemberGate: (issueId: string, url: string) => evaluateMemberPrApprovalAtHead(issueId, url, { readFacts, readReviews }),
    };
  }

  it("judges a polyrepo GitHub member row by its own URL, never evaluateGate's issue-only lookup", async () => {
    const evaluateGate = vi.fn(async () => undefined);
    const { readFacts, evaluateMemberGate } = realEvaluateMemberGate();

    await runApprovalAtHeadRefreshTick({
      listProjectPaths: () => ['/fake/myn'], listOpenPullRequests: async () => memberRow(), evaluateGate, evaluateMemberGate,
    });

    expect(evaluateGate).not.toHaveBeenCalled();
    expect(readFacts).toHaveBeenCalledWith('MIN-5', MEMBER_URL);
    expect(cachedApprovalAtHead('MIN-5', MEMBER_HEAD)).toBe(true);
  });

  it('keeps the GitLab member answer when the GitHub member is judged', async () => {
    recordApprovalAtHead({
      issueId: 'MIN-5', url: GITLAB_URL, headSha: MR_HEAD, forge: 'gitlab',
      approved: true, open: true, draft: false, exists: true, changesRequested: false,
    });
    const evaluateGate = vi.fn(async () => undefined);
    const { evaluateMemberGate } = realEvaluateMemberGate();

    await runApprovalAtHeadRefreshTick({
      listProjectPaths: () => ['/fake/myn'], listOpenPullRequests: async () => memberRow(), evaluateGate, evaluateMemberGate,
    });

    expect(cachedApprovalAtHead('MIN-5', MR_HEAD)).toBe(true);
    expect(cachedApprovalAtHead('MIN-5', MEMBER_HEAD)).toBe(true);
  });

  it('the member head no longer needs a refresh once judged (before the fix this stayed true forever)', async () => {
    const evaluateGate = vi.fn(async () => undefined);
    const { evaluateMemberGate } = realEvaluateMemberGate();

    await runApprovalAtHeadRefreshTick({
      listProjectPaths: () => ['/fake/myn'], listOpenPullRequests: async () => memberRow(), evaluateGate, evaluateMemberGate,
      needsRefresh: () => true,
    });

    expect(approvalAtHeadNeedsRefresh('MIN-5', MEMBER_HEAD)).toBe(false);
    expect(evaluateGate).not.toHaveBeenCalled();
  });

  it('keeps the one-PR gate for a monorepo row whose repo.repoPath is the walked project path', async () => {
    const evaluateGate = vi.fn(async () => undefined);
    const evaluateMemberGate = vi.fn(async () => undefined);
    const rows = [{
      issueId: 'PAN-20',
      pr: prFromGhRow(row({ headRefName: 'feature/pan-20' }))!,
      repo: { repoPath: PROJECT },
    }];

    await runApprovalAtHeadRefreshTick({
      listProjectPaths: () => [PROJECT], listOpenPullRequests: async () => rows, evaluateGate, evaluateMemberGate,
    });

    expect(evaluateGate).toHaveBeenCalledWith('PAN-20');
    expect(evaluateMemberGate).not.toHaveBeenCalled();
  });
});
