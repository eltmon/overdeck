/**
 * PAN-3917 (FR-7, FR-8): the review dispatch routes read the derived issue
 * state and write no status row. These tests pin the guards that decide
 * whether a dispatch happens at all, and prove the deleted machinery — the
 * review-mode record write and the per-item tier escalation — is gone.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DerivedIssueState } from '@overdeck/contracts';

import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../../lib/internal-token.js';
import { getOverdeckHome } from '../../../../../lib/paths.js';
import { eventually } from '../../../../../../tests/helpers/eventually.js';
import { usersHomeInUse } from '../../../../../../tests/helpers/users-home.js';

const routeMocks = vi.hoisted(() => ({
  getWorkspaceInfoForIssue: vi.fn(),
  setPendingOperation: vi.fn(),
  completePendingOperation: vi.fn(),
  clearPendingOperation: vi.fn(),
  flyExecCmd: vi.fn(),
  getDerivedIssueState: vi.fn(),
  getCachedConflictGateMergeability: vi.fn(),
  transitionIssueToInReview: vi.fn(),
  spawnRun: vi.fn(),
  pushLocalReviewBranches: vi.fn(),
  runVerificationForIssue: vi.fn(),
  eventStoreAppend: vi.fn(),
  resolveProjectFromIssueSync: vi.fn(),
  spawnReviewRoleForIssue: vi.fn(),
  refreshIssuePullRequestStateNow: vi.fn(),
  resolveEffort: vi.fn(),
  answerMissingWorkspace: vi.fn(),
  answerAdoptionInFlight: vi.fn(),
  isDeftPipelineIssue: vi.fn(),
  clearVerificationDispatchOwed: vi.fn(),
  confirmResumedDispatch: vi.fn(),
  strikeReviewRequestAnswer: vi.fn(),
  worktreeDoorRefusal: vi.fn(),
  refuseMergedReview: vi.fn(),
  externalReviewCheckout: vi.fn(),
  recordExternalReviewWorktree: vi.fn(),
  recheckExternalReviewWorktree: vi.fn(),
  createReviewArtifactsForIssue: vi.fn(),
  resolveRequestCredential: vi.fn(),
  issuePushPolicy: vi.fn(),
  settleOperatorPush: vi.fn(),
  deriveReviewRunHead8: vi.fn(),
  shouldSkipDispatchAsMerged: vi.fn(),
  resolveReviewMode: vi.fn(),
  reviewBudgetHold: vi.fn(),
  readPrimaryHead8: vi.fn(),
}));

// PAN-7128: every issue is ordinary unless a test sets push_policy: operator.
vi.mock('../../../../../lib/projects/push-policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/projects/push-policy.js')>()),
  issuePushPolicy: routeMocks.issuePushPolicy,
}));
vi.mock('../../../../../lib/cloister/operator-push-observe.js', () => ({ settleOperatorPush: routeMocks.settleOperatorPush }));

// PAN-7003: no recorded external worktree unless a test says otherwise.
vi.mock('../../../../../lib/workspace-manager/issue-members.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/workspace-manager/issue-members.js')>()),
  externalReviewCheckout: routeMocks.externalReviewCheckout,
}));
vi.mock('../../../../../lib/workspace-manager/external-review-worktree.js', () => ({
  recordExternalReviewWorktree: routeMocks.recordExternalReviewWorktree,
  recheckExternalReviewWorktree: routeMocks.recheckExternalReviewWorktree,
}));
vi.mock('../../dashboard-auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../dashboard-auth.js')>();
  return { ...actual, resolveRequestCredential: (request: never) => routeMocks.resolveRequestCredential(request) ?? actual.resolveRequestCredential(request) };
});

vi.mock('../../../../../lib/cloister/issue-closed.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/cloister/issue-closed.js')>()),
  askIssueState: async () => 'open' as const,
}));
vi.mock('../../../../../lib/cloister/merge-verification.js', () => ({ shouldSkipDispatchAsMerged: routeMocks.shouldSkipDispatchAsMerged }));
vi.mock('../../../../../lib/cloister/review-run-head.js', () => ({ deriveReviewRunHead8: routeMocks.deriveReviewRunHead8 }));
vi.mock('../../../../../lib/cloister/review-budget.js', () => ({ reviewBudgetHold: routeMocks.reviewBudgetHold }));
vi.mock('../../../../../lib/cloister/verified-head.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/cloister/verified-head.js')>()),
  readPrimaryHead8: routeMocks.readPrimaryHead8,
}));
vi.mock('../../../../../lib/cloister/merged-review-refusal.js', () => ({ refuseMergedReview: routeMocks.refuseMergedReview }));

// PAN-5932: the paths here are fixtures, not worktrees; the door check passes unless a test refuses it.
vi.mock('../../../../../lib/cloister/workspace-worktree-check.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/cloister/workspace-worktree-check.js')>()),
  worktreeDoorRefusal: routeMocks.worktreeDoorRefusal,
}));

// PAN-4753 WI-5: answers null (not a strike) unless a test says otherwise.
vi.mock('../../../services/strike-review.js', () => ({ strikeReviewRequestAnswer: routeMocks.strikeReviewRequestAnswer }));

vi.mock('../../../../../lib/cloister/verification-worker-supervisor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/cloister/verification-worker-supervisor.js')>()),
  clearVerificationDispatchOwed: routeMocks.clearVerificationDispatchOwed,
}));
// PAN-7335: the real early review; only the reads of a registered checkout and of a live pane are replaced.
vi.mock('../../../../../lib/cloister/early-review.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../lib/cloister/early-review.js')>();
  const deps = { readHead: async () => 'head-1' as never, readRunHead8: async () => 'head0001', isAlive: async () => ({ alive: true }) as never };
  return {
    ...actual,
    startEarlyReview: (input: Parameters<typeof actual.startEarlyReview>[0]) => actual.startEarlyReview(input, deps),
    settleEarlyReview: (issueId: string, path: string) => actual.settleEarlyReview(issueId, path, deps),
  };
});
vi.mock('../../../../../lib/cloister/verification-resume-dispatch.js', () => ({
  confirmResumedDispatch: routeMocks.confirmResumedDispatch,
}));

vi.mock('../../../../../lib/deft/issue-pipeline.js', () => ({
  isDeftPipelineIssue: routeMocks.isDeftPipelineIssue,
}));

// PAN-4820: a pass-through spy, so a test can prove nothing was journalled.
// PAN-5766: every activity emitter is observed, so a door that announces a
// verification failure itself (a double emit next to deacon-lite's) fails.
vi.mock('../../../../../lib/activity-logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../lib/activity-logger.js')>();
  return {
    ...actual,
    emitActivityEntry: vi.fn(actual.emitActivityEntry),
    emitActivityEntryOnce: vi.fn(actual.emitActivityEntryOnce),
    emitActivityEntryOncePortable: vi.fn(actual.emitActivityEntryOncePortable),
    emitActivityDetailed: vi.fn(actual.emitActivityDetailed),
  };
});

vi.mock('../../../../../lib/cloister/pipeline-journal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../lib/cloister/pipeline-journal.js')>();
  return { ...actual, appendPipelineEntry: vi.fn(actual.appendPipelineEntry) };
});

vi.mock('../../../../../lib/issue-project-path.js', () => ({ issueProjectPath: () => '/repo', issueProjectConfig: () => null }));
vi.mock('../../../../../lib/issue-home.js', () => ({ requireIssueHome: () => null, requireStartableIssue: () => null, requireIssueProjectPath: () => '/repo' }));
vi.mock('../../workspaces.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspaces.js')>();
  return {
    ...actual,
    getWorkspaceInfoForIssue: routeMocks.getWorkspaceInfoForIssue,
    setPendingOperation: routeMocks.setPendingOperation,
    completePendingOperation: routeMocks.completePendingOperation,
    clearPendingOperation: routeMocks.clearPendingOperation,
    flyExecCmd: routeMocks.flyExecCmd,
  };
});

vi.mock('../../../services/derived-issue-state.js', () => ({
  getDerivedIssueState: routeMocks.getDerivedIssueState,
}));

vi.mock('../../../../../lib/cloister/conflict-gate.js', () => ({
  getCachedConflictGateMergeability: routeMocks.getCachedConflictGateMergeability,
}));

vi.mock('../../../../../lib/agents.js', () => ({
  transitionIssueToInReview: routeMocks.transitionIssueToInReview,
  spawnRun: routeMocks.spawnRun,
}));

vi.mock('../../../../../lib/agents/resolve-effort.js', () => ({
  resolveEffort: routeMocks.resolveEffort,
}));

vi.mock('../../../../../lib/projects.js', () => ({
  resolveProjectFromIssueSync: routeMocks.resolveProjectFromIssueSync,
}));

// PAN-5881: the dirty check resolves member repo roots; give it the
// single-repo fallback (one root at the workspace path).
vi.mock('../../../../../lib/project-repos.js', () => ({
  resolveWorkspaceRepoRoots: (issueId: string, workspacePath: string) => [
    { repoKey: issueId.toLowerCase(), dir: workspacePath, sourceBranch: `feature/${issueId.toLowerCase()}`, targetBranch: 'main', isPolyrepo: false },
  ],
}));

vi.mock('../../../../../lib/cloister/review-branch-push.js', () => ({
  pushLocalReviewBranches: routeMocks.pushLocalReviewBranches,
}));

vi.mock('../../../../../lib/cloister/verification-runner.js', () => ({
  runVerificationForIssue: routeMocks.runVerificationForIssue,
}));

vi.mock('../../../../../lib/cloister/review-agent.js', () => ({
  spawnReviewRoleForIssue: routeMocks.spawnReviewRoleForIssue,
  resolveReviewMode: routeMocks.resolveReviewMode,
}));

vi.mock('../../../../../lib/review-artifacts.js', () => ({
  createReviewArtifactsForIssue: routeMocks.createReviewArtifactsForIssue,
}));

vi.mock('../../../../../lib/cloister/pr-adoption-review.js', () => ({
  answerMissingWorkspace: routeMocks.answerMissingWorkspace,
  answerAdoptionInFlight: routeMocks.answerAdoptionInFlight,
}));

vi.mock('../../../services/issue-pr-refresh.js', () => ({
  refreshIssuePullRequestStateNow: routeMocks.refreshIssuePullRequestStateNow,
}));


// W1 deleted src/lib/state-read-home.ts and src/lib/state-home.ts; W3 deletes
// the record plane and the mirror syncs that import them. They are still on
// this module's import chain in this tree, so stub the importers rather than
// loading them. Every entry here disappears once W3 lands.
vi.mock('../../../../../lib/remote-workspace.js', () => ({}));
vi.mock('../../../../../lib/remote/remote-agents.js', () => ({}));
vi.mock('../../../../../lib/overdeck/planning-promotion.js', () => ({}));
vi.mock('../../../../../lib/overdeck/conversation-retrospective.js', () => ({}));
vi.mock('../../../../../lib/cloister/flywheel.js', () => ({}));
vi.mock('../../../../../lib/agents/spawn.js', () => ({ spawnRun: vi.fn(), spawnAgent: vi.fn(), spawnRunPromise: vi.fn() }));

import { EventStoreService, mapDomainEventToDetailed } from '../../../services/domain-services.js';
import { appendPipelineEntry as journalled } from '../../../../../lib/cloister/pipeline-journal.js';
import * as activityLogger from '../../../../../lib/activity-logger.js';
import { _resetAutoRequeueCountsForTests, autoRequeueCount, MAX_AUTO_REQUEUE, setAutoRequeueCount } from '../../../../../lib/cloister/review-request-breaker.js';
import { reviewPipelineRouteLayer, requestReviewGuarded, startRequestReviewPipeline } from '../review-pipeline.js';
import { guardedReviewResponse } from '../review-guarded-response.js';
import { getRequestReviewStarter, requestReviewPipeline } from '../../../../../lib/cloister/request-review-pipeline.js';

function derived(overrides: Partial<DerivedIssueState> = {}): DerivedIssueState {
  return { issueId: 'PAN-3340', state: 'working', ...overrides };
}

const authHeaders = {
  'Content-Type': 'application/json',
  [INTERNAL_TOKEN_HEADER]: 'test-internal-token',
};

async function post(path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(reviewPipelineRouteLayer), (app) => app.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        Effect.provideService(EventStoreService, { append: (event: unknown) => { routeMocks.eventStoreAppend(event); return Effect.succeed(1); } } as never),
      )),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    return { status: response.status, body: text };
  }
}

/** An issue of its own: a run whose push never ends keeps its place in the queue. */
const trigger = (init: RequestInit = {}) => post('/api/review/PAN-3344/trigger', init);

beforeEach(() => {
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-internal-token';
  rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
  _resetInternalTokenCacheForTests();
  _resetAutoRequeueCountsForTests();
  for (const mock of Object.values(routeMocks)) mock.mockReset();
  for (const emit of [activityLogger.emitActivityEntry, activityLogger.emitActivityEntryOnce, activityLogger.emitActivityEntryOncePortable, activityLogger.emitActivityDetailed]) {
    vi.mocked(emit).mockClear();
  }
  routeMocks.deriveReviewRunHead8.mockResolvedValue('unknown');
  routeMocks.shouldSkipDispatchAsMerged.mockResolvedValue({ skip: false, reason: 'no merged pull request' });
  routeMocks.resolveReviewMode.mockReturnValue('quick');
  routeMocks.readPrimaryHead8.mockResolvedValue(undefined);
  routeMocks.getWorkspaceInfoForIssue.mockReturnValue({
    exists: true,
    isRemote: false,
    localPath: '/repo/workspaces/feature-3340',
  });
  routeMocks.getDerivedIssueState.mockResolvedValue(derived());
  routeMocks.getCachedConflictGateMergeability.mockReturnValue(null);
  routeMocks.resolveProjectFromIssueSync.mockReturnValue({ projectKey: 'overdeck', projectPath: '/repo' });
  routeMocks.transitionIssueToInReview.mockResolvedValue(undefined);
  routeMocks.pushLocalReviewBranches.mockImplementation(() => new Promise<void>(() => {}));
  routeMocks.resolveEffort.mockReturnValue({ effort: 'high', source: 'default', requested: 'high', clamped: false });
  routeMocks.answerMissingWorkspace.mockResolvedValue(null);
  routeMocks.strikeReviewRequestAnswer.mockResolvedValue(null);
  routeMocks.answerAdoptionInFlight.mockReturnValue(null);
  routeMocks.isDeftPipelineIssue.mockResolvedValue(false);
  routeMocks.worktreeDoorRefusal.mockResolvedValue(null);
  routeMocks.externalReviewCheckout.mockReturnValue(null);
  routeMocks.recheckExternalReviewWorktree.mockResolvedValue(null);
  routeMocks.createReviewArtifactsForIssue.mockResolvedValue({ mergeSet: { repos: [{ artifactUrl: 'https://gh/pr/7' }] }, artifacts: [{ repoKey: 'overdeck', created: false, skipped: false, url: 'https://gh/pr/7' }] });
});

afterEach(() => {
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
});

describe('POST /api/review/:issueId/trigger — auth', () => {
  it('rejects an unsafe mutation before reading any issue state', async () => {
    const result = await trigger({ method: 'POST' });

    expect(result.status).toBe(401);
    expect(routeMocks.getWorkspaceInfoForIssue).not.toHaveBeenCalled();
    expect(routeMocks.getDerivedIssueState).not.toHaveBeenCalled();
    expect(routeMocks.setPendingOperation).not.toHaveBeenCalled();
  });
});

describe('POST /api/review/:issueId/trigger — derived guards', () => {
  it('refuses when the PR already carries an approval', async () => {
    routeMocks.getDerivedIssueState.mockResolvedValue(derived({
      state: 'ready',
      pr: { url: 'https://gh/pr/7', number: 7, reviewState: 'approved', checks: 'green', mergeable: true },
    }));

    const result = await trigger({ method: 'POST', headers: authHeaders, body: '{}' });

    expect(result.body).toMatchObject({ success: false, alreadyReviewed: true, prUrl: 'https://gh/pr/7' });
    expect(routeMocks.setPendingOperation).not.toHaveBeenCalled();
  });

  it('refuses when the reviewer asked for changes', async () => {
    routeMocks.getDerivedIssueState.mockResolvedValue(derived({
      state: 'changes-requested',
      pr: { url: 'https://gh/pr/7', number: 7, reviewState: 'changes-requested', checks: 'green', mergeable: true },
    }));

    const result = await trigger({ method: 'POST', headers: authHeaders, body: '{}' });

    expect(result.body).toMatchObject({ success: false, alreadyReviewed: true });
    expect(routeMocks.setPendingOperation).not.toHaveBeenCalled();
  });

  it('refuses when the issue is already merged', async () => {
    routeMocks.getDerivedIssueState.mockResolvedValue(derived({ state: 'merged' }));

    const result = await trigger({ method: 'POST', headers: authHeaders, body: '{}' });

    expect(result.body).toMatchObject({ success: false, alreadyMerged: true });
  });

  it('force=true dispatches past an approved PR', async () => {
    routeMocks.getDerivedIssueState.mockResolvedValue(derived({
      state: 'ready',
      pr: { url: 'https://gh/pr/7', number: 7, reviewState: 'approved', checks: 'green', mergeable: true },
    }));

    const result = await trigger({
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ force: true }),
    });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ success: true });
    expect(routeMocks.setPendingOperation).toHaveBeenCalledWith('PAN-3344', 'review');
  });

  it('returns a clear error when a review mode is requested but no project resolves', async () => {
    routeMocks.resolveProjectFromIssueSync.mockReturnValue(null);

    const result = await trigger({
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ reviewMode: 'full' }),
    });

    expect(result).toEqual({ status: 500, body: { error: 'No project configured for PAN-3344' } });
    expect(routeMocks.setPendingOperation).not.toHaveBeenCalled();
    expect(routeMocks.pushLocalReviewBranches).not.toHaveBeenCalled();
  });

  it('dispatches without persisting the review mode anywhere', async () => {
    const result = await trigger({
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ reviewMode: 'full' }),
    });

    expect(result.status).toBe(200);
    expect(routeMocks.pushLocalReviewBranches).toHaveBeenCalledOnce();
  });

  // #4118: the Full/Quick/None menu choice reaches the review run as a
  // per-run override instead of being validated and dropped.
  it.each(['full', 'quick', 'none'] as const)('passes a requested %s mode to this review run', async (reviewMode) => {
    routeMocks.pushLocalReviewBranches.mockResolvedValue(undefined);
    routeMocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));
    routeMocks.spawnReviewRoleForIssue.mockReturnValue(Effect.succeed({ success: true, message: 'spawned' }));

    const result = await trigger({
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ reviewMode }),
    });

    expect(result.status).toBe(200);
    await vi.waitFor(() => {
      expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledWith(
        expect.objectContaining({ issueId: 'PAN-3344', reviewMode }),
      );
    });
  });

  // #3853: a forced Full review on an approved head is the operator's request,
  // so its reviewer must be able to block that head.
  it('marks a forced review of an approved PR as operator-requested', async () => {
    routeMocks.getDerivedIssueState.mockResolvedValue(derived({
      state: 'ready',
      pr: { url: 'https://gh/pr/7', number: 7, reviewState: 'approved', checks: 'green', mergeable: true },
    }));
    routeMocks.pushLocalReviewBranches.mockResolvedValue(undefined);
    routeMocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));
    routeMocks.spawnReviewRoleForIssue.mockReturnValue(Effect.succeed({ success: true, message: 'spawned' }));

    const result = await trigger({
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ force: true, reviewMode: 'full' }),
    });

    expect(result.status).toBe(200);
    await vi.waitFor(() => {
      expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledWith(
        expect.objectContaining({ issueId: 'PAN-3344', force: true, reviewMode: 'full', operatorRequested: true }),
      );
    });
  });

  // PAN-7309: a retry of this round's deferred verification met the hold for a repeated blocker.
  it('journals that a person asked for the round, and nothing when it refuses one', async () => {
    const { appendPipelineEntry } = await import('../../../../../lib/cloister/pipeline-journal.js');
    const requests = () => vi.mocked(appendPipelineEntry).mock.calls.filter(([, entry]) => entry.type === 'review.requested');
    vi.mocked(appendPipelineEntry).mockClear();
    await trigger({ method: 'POST' });
    expect(requests()).toHaveLength(0);
    await trigger({ method: 'POST', headers: authHeaders, body: '{}' });
    expect(requests()).toEqual([[expect.any(String), { type: 'review.requested', issueId: 'PAN-3344', source: 'api' }]]);
  });

  it('leaves review mode to config when no mode is requested', async () => {
    routeMocks.pushLocalReviewBranches.mockResolvedValue(undefined);
    routeMocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));
    routeMocks.spawnReviewRoleForIssue.mockReturnValue(Effect.succeed({ success: true, message: 'spawned' }));

    await trigger({ method: 'POST', headers: authHeaders, body: '{}' });

    await vi.waitFor(() => {
      expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledOnce();
    });
    expect(routeMocks.spawnReviewRoleForIssue.mock.calls[0][0]).not.toHaveProperty('reviewMode');
  });
});

describe('a review that its budget refused after /trigger (PAN-7866)', () => {
  const REFUSED = { success: false, gated: true, budgetHeld: true, message: 'Review dispatch deferred: the issue cannot start the review (5 reviewers)' };
  let path: string;

  beforeEach(() => {
    path = mkdtempSync(join(tmpdir(), 'pan-7866-owed-review-'));
    writeFileSync(join(path, 'package.json'), '{}');
    routeMocks.getWorkspaceInfoForIssue.mockReturnValue({ exists: true, isRemote: false, localPath: path });
    routeMocks.pushLocalReviewBranches.mockResolvedValue(undefined);
    routeMocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));
    routeMocks.readPrimaryHead8.mockResolvedValue('head0001');
    vi.stubGlobal('fetch', vi.fn(async (url: URL, init: RequestInit) => {
      const answer = await post(url.pathname, init);
      return new Response(JSON.stringify(answer.body), { status: answer.status });
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(path, { recursive: true, force: true });
  });

  it.each([
    { issue: 'PAN-78661', name: 'Request review', body: {}, repeated: '/api/review/PAN-78661/request', dispatch: { force: true } },
    { issue: 'PAN-78662', name: 'Review again, full', body: { force: true, reviewMode: 'full' }, repeated: '/api/review/PAN-78662/trigger', dispatch: { force: true, reviewMode: 'full', operatorRequested: true } },
  ])('$name: it stays owed and is asked for once, after the hold is resolved', async ({ issue, body, repeated, dispatch }) => {
    const { recoverUndispatchedReviews, __resetUndispatchedReviewStateForTests } = await import('../../../../../lib/cloister/undispatched-review-recovery.js');
    const { readPipelineJournal } = await import('../../../../../lib/cloister/pipeline-journal.js');
    __resetUndispatchedReviewStateForTests();
    const tick = { getInventory: async () => ({ backend: 'herdr', panes: [] }), getWorkspaces: () => [{ id: 'w1', issueId: issue, path }] };
    const sweep = (minutes: number) => recoverUndispatchedReviews(Date.now() + minutes * 60_000, tick as never);
    routeMocks.spawnReviewRoleForIssue.mockReturnValueOnce(Effect.succeed(REFUSED));

    expect((await post(`/api/review/${issue}/trigger`, { method: 'POST', headers: authHeaders, body: JSON.stringify(body) })).status).toBe(200);
    await eventually(() => expect(routeMocks.completePendingOperation).toHaveBeenCalledWith(issue, REFUSED.message));
    await eventually(() => expect(requestReviewPipeline.isInFlight(issue)).toBe(false));
    expect(readPipelineJournal(path).at(-1)).toMatchObject({ type: 'review.budget-refused', data: { reason: REFUSED.message, head: 'head0001', ...body } });

    routeMocks.reviewBudgetHold.mockReturnValue('budget hold h1 (reservation-short) refuses its reviewers');
    expect(await sweep(6)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();

    routeMocks.reviewBudgetHold.mockReturnValue(null);
    routeMocks.spawnReviewRoleForIssue.mockReturnValue(Effect.succeed({ success: true, message: 'spawned' }));
    expect(await sweep(7)).toEqual([`recoverUndispatchedReviews: re-requested the undispatched ${issue} review`]);
    expect(await sweep(8)).toEqual([]);

    expect(vi.mocked(fetch).mock.calls.map(([url]) => (url as URL).pathname)).toEqual([repeated]);
    await eventually(() => expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledTimes(2));
    expect(routeMocks.spawnReviewRoleForIssue.mock.calls[1][0]).toMatchObject(dispatch);
    expect(readPipelineJournal(path).filter((entry) => entry.type === 'review.requested').map((entry) => entry.source)).toEqual(['api', 'deacon-lite']);
  });
});

// #3853: the review parent's `reviewOperatorRequested` lets a run's reviewer
// block an approved head. Only an operator's explicit request may set it.
describe('POST /api/review/:issueId/request — operator standing (#3853)', () => {
  it('marks a forced re-review of an approved PR as operator-requested', async () => {
    routeMocks.getDerivedIssueState.mockResolvedValue(derived({
      state: 'ready',
      pr: { url: 'https://gh/pr/7', number: 7, reviewState: 'approved', checks: 'green', mergeable: true },
    }));
    routeMocks.pushLocalReviewBranches.mockResolvedValue(undefined);
    routeMocks.spawnReviewRoleForIssue.mockReturnValue(Effect.succeed({ success: true, message: 'spawned' }));

    const result = await post('/api/review/PAN-3340/request?force=true', {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });

    expect(result.body).toMatchObject({ success: true, rerun: true });
    await vi.waitFor(() => {
      expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledWith(
        expect.objectContaining({ issueId: 'PAN-3340', force: true, operatorRequested: true }),
      );
    });
  });

  // `pan done` requests review through this route with source=pan-done; the
  // automatic dispatch behind it must not carry operator standing, so it
  // clears any flag an earlier operator request left on the review parent.
  it("dispatches pan done's review with no operator flag", async () => {
    routeMocks.getDerivedIssueState.mockResolvedValue(derived({ issueId: 'PAN-3341' }));
    routeMocks.getWorkspaceInfoForIssue.mockReturnValue({
      exists: true,
      isRemote: false,
      localPath: '/repo/workspaces/feature-pan-3341',
    });
    routeMocks.pushLocalReviewBranches.mockResolvedValue(undefined);
    routeMocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));
    routeMocks.spawnReviewRoleForIssue.mockReturnValue(Effect.succeed({ success: true, message: 'spawned' }));

    const result = await post('/api/review/PAN-3341/request', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ source: 'pan-done' }),
    });

    expect(result.status).toBe(202);
    await vi.waitFor(() => {
      expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledOnce();
    });
    expect(routeMocks.spawnReviewRoleForIssue.mock.calls[0][0]).not.toHaveProperty('operatorRequested');
  });
});

// PAN-4256: the manual test re-dispatch (an approved PR whose checks are not
// green) must honor roles.test.effort instead of launching the test role
// unconditionally at the role file's hardcoded high.
describe('POST /api/review/:issueId/request — merged issue (PAN-5868)', () => {
  const requestMerged = () => post('/api/review/PAN-3340/request', { method: 'POST', headers: authHeaders, body: '{}' });

  beforeEach(() => {
    routeMocks.getDerivedIssueState.mockResolvedValue(derived({ state: 'merged' }));
  });

  it('answers with the refusal that names the follow-up PR', async () => {
    const message = 'PAN-3340 is already merged, and its open PR #9 is on feature/pan-3340-followup.';
    routeMocks.refuseMergedReview.mockResolvedValue({ kind: 'already-merged', message });

    expect(await requestMerged()).toEqual({ status: 200, body: { success: false, alreadyMerged: true, message } });
    expect(routeMocks.runVerificationForIssue).not.toHaveBeenCalled();
  });

  it('answers 503 with the reason when the PR listing cannot be read', async () => {
    routeMocks.refuseMergedReview.mockResolvedValue({ kind: 'follow-up-unreadable', error: 'could not check: rate limited' });

    expect(await requestMerged()).toMatchObject({ status: 503, body: { success: false, error: 'could not check: rate limited' } });
    expect(routeMocks.runVerificationForIssue).not.toHaveBeenCalled();
  });
});

describe('requestReviewGuarded — test re-dispatch resolves effort (PAN-4256)', () => {
  it('threads roles.test.effort into the re-dispatched test role', async () => {
    routeMocks.resolveEffort.mockReturnValue({ effort: 'medium', source: 'role', requested: 'medium', clamped: false });
    routeMocks.spawnRun.mockResolvedValue({ id: 'agent-pan-3340-test' });

    const outcome = await requestReviewGuarded('PAN-3340', {
      source: 'api',
      derived: derived({
        pr: { url: 'https://gh/pr/7', number: 7, reviewState: 'approved', checks: 'red', mergeable: true },
      }),
      approvalStandsAtHead: async () => true,
    });

    expect(outcome).toEqual({ kind: 'tests-requeued' });
    expect(routeMocks.resolveEffort).toHaveBeenCalledWith({ role: 'test', issueId: 'PAN-3340' });
    expect(routeMocks.spawnRun).toHaveBeenCalledWith('PAN-3340', 'test', expect.objectContaining({
      effort: 'medium',
      effortSource: 'role',
    }));
  });
});

describe('POST /api/review/:issueId/trigger — verification (FR-8)', () => {
  it('reports a verification failure through the pending operation and stops', async () => {
    routeMocks.pushLocalReviewBranches.mockResolvedValue(undefined);
    routeMocks.runVerificationForIssue.mockReturnValue(
      Effect.succeed({ outcome: 'failed', failedCheck: 'typecheck' }),
    );

    const result = await trigger({ method: 'POST', headers: authHeaders, body: '{}' });

    expect(result.status).toBe(200);
    await vi.waitFor(() => {
      expect(routeMocks.completePendingOperation).toHaveBeenCalledWith(
        'PAN-3344',
        'Verification failed at typecheck',
      );
    });
    // FR-14: the per-item tier escalation is deleted, so no reviewer is spawned
    // on a failed verification either.
    expect(routeMocks.spawnReviewRoleForIssue).not.toHaveBeenCalled();
    // PAN-5766: deacon-lite announces the journaled failure; this door does not.
    expect(appendedTypes()).not.toContain('pipeline.verification-failed');
    expect(await failureActivityFromDoor()).toEqual([]);
  });

  it('the request-review door posts no activity for a failed verification either (PAN-5766)', async () => {
    routeMocks.getDerivedIssueState.mockResolvedValue(derived({ issueId: 'PAN-3341' }));
    routeMocks.getWorkspaceInfoForIssue.mockReturnValue({
      exists: true,
      isRemote: false,
      localPath: '/repo/workspaces/feature-pan-3341',
    });
    routeMocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'failed', failedCheck: 'lint', cycleCount: 1, maxCycles: 3 }));

    const result = await post('/api/review/PAN-3341/request', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ source: 'pan-review-request' }),
    });

    expect(result.status).toBe(202);
    await vi.waitFor(() => {
      expect(routeMocks.completePendingOperation).toHaveBeenCalledWith('PAN-3341', 'Verification failed at lint — fix and resubmit');
    });
    expect(routeMocks.spawnReviewRoleForIssue).not.toHaveBeenCalled();
    expect(await failureActivityFromDoor()).toEqual([]);
  });

  it('leaves an infrastructure error to the supervisor\'s one announcement (PAN-5766)', async () => {
    routeMocks.pushLocalReviewBranches.mockResolvedValue(undefined);
    routeMocks.runVerificationForIssue.mockReturnValue(
      Effect.succeed({ outcome: 'error', message: 'docker is not running' }),
    );

    await trigger({ method: 'POST', headers: authHeaders, body: '{}' });

    await vi.waitFor(() => {
      expect(routeMocks.completePendingOperation).toHaveBeenCalledWith(
        'PAN-3344',
        'Verification infrastructure error: docker is not running',
      );
    });
    expect(appendedTypes()).toContain('pipeline.verification-started');
    expect(appendedTypes()).not.toContain('pipeline.verification-failed');
    expect(await failureActivityFromDoor()).toEqual([]);
  });
});

function appendedTypes(): string[] {
  return routeMocks.eventStoreAppend.mock.calls.map(([event]) => (event as { type: string }).type);
}

/**
 * PAN-5766: every activity row the door produced that reports a failure or
 * error: direct emits, and each event-store append as the Detailed stream
 * would map it. One announcer owns each failure, and it is not the door.
 */
async function failureActivityFromDoor(): Promise<string[]> {
  // A late emit behind a dynamic import still counts.
  await vi.dynamicImportSettled();
  await new Promise((resolve) => setImmediate(resolve));
  const emitted = [
    activityLogger.emitActivityEntry,
    activityLogger.emitActivityEntryOnce,
    activityLogger.emitActivityEntryOncePortable,
    activityLogger.emitActivityDetailed,
  ].flatMap((fn) => vi.mocked(fn).mock.calls.map(([options]) => (options as { message: string }).message));
  const mapped = routeMocks.eventStoreAppend.mock.calls
    .map(([event]) => mapDomainEventToDetailed({ sequence: 1, ...(event as { type: string; timestamp: string; payload: unknown }) } as never)?.message)
    .filter((message): message is string => typeof message === 'string');
  return [...emitted, ...mapped].filter((message) => /fail|error/i.test(message));
}

describe('POST /api/review/:issueId/trigger — conflict gate', () => {
  it('defers with 409 when the cached mergeability says conflicts', async () => {
    routeMocks.getCachedConflictGateMergeability.mockReturnValue('conflicts');

    const result = await trigger({ method: 'POST', headers: authHeaders, body: '{}' });

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ success: false, gated: true, pipeline: 'deferred' });
  });
});

// PAN-4457: the issue row's PR badge appears within seconds of `pan done`
// opening the PR, not only on the next tracker poll. The `/request` route is
// the door onto `requestReviewGuarded` → `startRequestReviewPipeline`, where
// the refresh call lives (the `/trigger` route above has its own separate
// dispatch and never reaches it).
describe('POST /api/review/:issueId/request — PR state refresh (PAN-4457)', () => {
  it('calls refreshIssuePullRequestStateNow once with the canonical issue id when a request starts', async () => {
    const result = await post('/api/review/PAN-3340/request', {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });

    expect(result.status).toBe(202);
    expect(routeMocks.refreshIssuePullRequestStateNow).toHaveBeenCalledTimes(1);
    expect(routeMocks.refreshIssuePullRequestStateNow).toHaveBeenCalledWith('PAN-3340');
  });

  it('does not call refreshIssuePullRequestStateNow when the workspace does not exist', async () => {
    routeMocks.getWorkspaceInfoForIssue.mockReturnValue({ exists: false, isRemote: false, localPath: '' });

    const result = await post('/api/review/PAN-3340/request', {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });

    expect(result.body).toMatchObject({ success: false, error: 'Workspace does not exist' });
    expect(routeMocks.refreshIssuePullRequestStateNow).not.toHaveBeenCalled();
  });

  it('dispatches the expedited review for a strike-only issue instead of 400 "Workspace does not exist" (PAN-4753)', async () => {
    routeMocks.getWorkspaceInfoForIssue.mockReturnValue({ exists: false, isRemote: false, localPath: '' });
    routeMocks.strikeReviewRequestAnswer.mockResolvedValue({ status: 202, body: { success: true, message: 'Strike review dispatched at abcd1234' } });

    const result = await post('/api/review/PAN-3340/request?force=true', {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });

    expect(result.status).toBe(202);
    expect(result.body).toEqual({ success: true, message: 'Strike review dispatched at abcd1234' });
    expect(routeMocks.strikeReviewRequestAnswer).toHaveBeenCalledWith('PAN-3340', { force: true });
    expect(routeMocks.answerMissingWorkspace).not.toHaveBeenCalled();
  });

  it('adopts an open PR before the approved-head shortcut when the issue has no workspace (PAN-4605)', async () => {
    routeMocks.getWorkspaceInfoForIssue.mockReturnValue({ exists: false, isRemote: false, localPath: '' });
    routeMocks.getDerivedIssueState.mockResolvedValue(derived({
      state: 'ready',
      pr: { url: 'https://gh/pr/7', number: 7, reviewState: 'approved', checks: 'green', mergeable: true },
    }));
    routeMocks.answerMissingWorkspace.mockResolvedValue({ status: 202, body: { success: true, queued: true, adopting: true, message: 'adopting PR #7' } });

    const result = await post('/api/review/PAN-3340/request', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ source: 'pan-review-request', nudge: true }),
    });

    expect(result.status).toBe(202);
    expect(result.body).toMatchObject({ success: true, adopting: true });
    expect(routeMocks.answerMissingWorkspace).toHaveBeenCalledWith('PAN-3340', 'pan-review-request', { derivedState: 'ready', workspaceExists: false });
    expect(routeMocks.setPendingOperation).not.toHaveBeenCalled();
    expect(routeMocks.refreshIssuePullRequestStateNow).not.toHaveBeenCalled();
  });

  it('does not call refreshIssuePullRequestStateNow when the pipeline is already running for the issue', async () => {
    const isInFlightSpy = vi.spyOn(requestReviewPipeline, 'isInFlight').mockReturnValue(true);

    const result = await post('/api/review/PAN-3340/request', {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });

    expect(result.body).toMatchObject({ success: true, alreadyRunning: true });
    expect(routeMocks.refreshIssuePullRequestStateNow).not.toHaveBeenCalled();

    isInFlightSpy.mockRestore();
  });
});

// PAN-4995: the worktree is on disk before adoption checks its head, so a
// request that arrives mid-adoption must not verify (and merge main into) it.
describe('POST /api/review/:issueId/request — adoption in flight (PAN-4995)', () => {
  it('answers 202 adopting and starts no verification while adoption owns the workspace', async () => {
    routeMocks.answerAdoptionInFlight.mockReturnValue({
      status: 202,
      body: { success: true, queued: true, adopting: true, message: 'Adoption of PR #7 is in progress; verification starts when it is ready.' },
    });

    const result = await post('/api/review/PAN-3340/request', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ source: 'pan-review-request' }),
    });

    expect(result.status).toBe(202);
    expect(result.body).toMatchObject({ success: true, queued: true, adopting: true });
    expect(routeMocks.answerAdoptionInFlight).toHaveBeenCalledWith('PAN-3340');
    expect(routeMocks.answerMissingWorkspace).not.toHaveBeenCalled();
    expect(routeMocks.runVerificationForIssue).not.toHaveBeenCalled();
    expect(routeMocks.setPendingOperation).not.toHaveBeenCalled();
    expect(routeMocks.refreshIssuePullRequestStateNow).not.toHaveBeenCalled();
  });

  it('verifies as before when no adoption is in flight', async () => {
    routeMocks.getDerivedIssueState.mockResolvedValue(derived({ issueId: 'PAN-3342' }));
    routeMocks.getWorkspaceInfoForIssue.mockReturnValue({
      exists: true,
      isRemote: false,
      localPath: '/repo/workspaces/feature-pan-3342',
    });
    routeMocks.pushLocalReviewBranches.mockResolvedValue(undefined);
    routeMocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));
    routeMocks.spawnReviewRoleForIssue.mockReturnValue(Effect.succeed({ success: true, message: 'spawned' }));

    const result = await post('/api/review/PAN-3342/request', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ source: 'pan-review-request' }),
    });

    expect(result.status).toBe(202);
    expect(result.body).not.toHaveProperty('adopting');
    expect(routeMocks.answerAdoptionInFlight).toHaveBeenCalledWith('PAN-3342');
    await vi.waitFor(() => {
      expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledOnce();
    });
    expect(routeMocks.runVerificationForIssue).toHaveBeenCalledOnce();
  });
});

// PAN-7128: an operator-push issue is reviewed only after the operator's push lands.
describe('POST /api/review/:issueId/request — push_policy operator (PAN-7128)', () => {
  beforeEach(() => {
    routeMocks.issuePushPolicy.mockReturnValue('operator');
    routeMocks.getDerivedIssueState.mockResolvedValue(derived({ issueId: 'PAN-3342' }));
    routeMocks.getWorkspaceInfoForIssue.mockReturnValue({ exists: true, isRemote: false, localPath: '/repo/workspaces/feature-pan-3342' });
    routeMocks.pushLocalReviewBranches.mockResolvedValue(undefined);
    routeMocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));
    routeMocks.spawnReviewRoleForIssue.mockReturnValue(Effect.succeed({ success: true, message: 'spawned' }));
  });

  it('answers 409 awaiting-push and starts no verification while the push wait is open (ac1)', async () => {
    routeMocks.settleOperatorPush.mockResolvedValue({ kind: 'waiting', message: 'Waiting for your push of feature/pan-3342 in /repo.' });

    const result = await post('/api/review/PAN-3342/request', { method: 'POST', headers: authHeaders, body: '{}' });

    expect(result).toEqual({ status: 409, body: { success: false, error: 'Waiting for your push of feature/pan-3342 in /repo.', code: 'awaiting-push' } });
    expect(routeMocks.settleOperatorPush).toHaveBeenCalledWith('PAN-3342', '/repo/workspaces/feature-pan-3342');
    expect(routeMocks.runVerificationForIssue).not.toHaveBeenCalled();
    expect(routeMocks.transitionIssueToInReview).not.toHaveBeenCalled();
  });

  it('starts verification from the webhook once the push has landed (ac2)', async () => {
    routeMocks.settleOperatorPush.mockResolvedValue({ kind: 'settled' });

    const starter = getRequestReviewStarter();
    expect(await starter!('PAN-3342', { source: 'webhook' })).toMatchObject({ started: true });
    await eventually(() => expect(routeMocks.runVerificationForIssue).toHaveBeenCalledOnce());
    expect(routeMocks.settleOperatorPush.mock.invocationCallOrder[0]).toBeLessThan(routeMocks.runVerificationForIssue.mock.invocationCallOrder[0]!);
  });
});

// PAN-4820 (AD-5): a Deft issue runs Deft's own review cycle, so the request
// door refuses before it transitions the issue or journals anything; a
// journalled `review.requested` would make the Deacon re-request every tick.
describe('POST /api/review/:issueId/request — Deft issue (PAN-4820)', () => {
  it('answers 409 and neither transitions the issue nor journals review.requested', async () => {
    routeMocks.isDeftPipelineIssue.mockResolvedValue(true);
    const { appendPipelineEntry } = await import('../../../../../lib/cloister/pipeline-journal.js');
    vi.mocked(appendPipelineEntry).mockClear();

    const result = await post('/api/review/PAN-3340/request', {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });

    expect(result).toEqual({ status: 409, body: { success: false, error: 'PAN-3340 runs on Deft; Overdeck review is off' } });
    expect(routeMocks.transitionIssueToInReview).not.toHaveBeenCalled();
    expect(vi.mocked(appendPipelineEntry).mock.calls.filter(([, entry]) => entry.type === 'review.requested')).toEqual([]);
  });
});

// PAN-4622: boot adoption resumes a request Overdeck already accepted. A worker
// installing dependencies can leave a tracked file modified at boot, so the
// resumed request skips the dirty-tree refusal and checks head and tree at
// dispatch time instead; the owed dispatch is cleared only once review spawns.
describe('startRequestReviewPipeline — resumed by boot adoption (PAN-4622)', () => {
  let dirtyWorkspace: string;

  beforeEach(() => {
    dirtyWorkspace = mkdtempSync(join(tmpdir(), 'review-door-resume-'));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dirtyWorkspace, stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(dirtyWorkspace, 'package.json'), '{}');
    git('add', 'package.json');
    git('commit', '-q', '-m', 'base');
    writeFileSync(join(dirtyWorkspace, 'package.json'), '{"installing":true}');
    routeMocks.getWorkspaceInfoForIssue.mockReturnValue({ exists: true, isRemote: false, localPath: dirtyWorkspace });
    routeMocks.pushLocalReviewBranches.mockResolvedValue(undefined);
    routeMocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));
    routeMocks.spawnReviewRoleForIssue.mockReturnValue(Effect.succeed({ success: true, message: 'spawned' }));
  });

  afterEach(() => {
    rmSync(dirtyWorkspace, { recursive: true, force: true });
  });

  it('a fresh request is refused on a dirty tree, but a resumed one starts and checks the tree at dispatch', async () => {
    expect(await startRequestReviewPipeline('PAN-3340')).toMatchObject({ started: false, reason: 'dirty-workspace' });
    expect(routeMocks.runVerificationForIssue).not.toHaveBeenCalled();

    let treeError: string | null | undefined;
    routeMocks.confirmResumedDispatch.mockImplementation(async (_issueId: string, _path: string, dirtyError: () => Promise<string | null>) => {
      treeError = await dirtyError();
      return treeError === null;
    });

    expect(await startRequestReviewPipeline('PAN-3340', { source: 'verification-adoption', resume: true })).toEqual({ started: true });
    await vi.waitFor(() => expect(routeMocks.confirmResumedDispatch).toHaveBeenCalledWith('PAN-3340', dirtyWorkspace, expect.any(Function)));
    await vi.waitFor(() => expect(requestReviewPipeline.isInFlight('PAN-3340')).toBe(false));

    expect(routeMocks.runVerificationForIssue).toHaveBeenCalledOnce();
    expect(treeError).toContain('uncommitted changes');
    expect(routeMocks.pushLocalReviewBranches).not.toHaveBeenCalled();
    expect(routeMocks.spawnReviewRoleForIssue).not.toHaveBeenCalled();
  });

  it('the dispatch-time tree check fails closed when git cannot read the tree', async () => {
    routeMocks.getWorkspaceInfoForIssue.mockReturnValue({ exists: true, isRemote: false, localPath: join(dirtyWorkspace, 'gone') });
    let treeError: string | null | undefined;
    routeMocks.confirmResumedDispatch.mockImplementation(async (_issueId: string, _path: string, dirtyError: () => Promise<string | null>) => {
      treeError = await dirtyError();
      return false;
    });

    await startRequestReviewPipeline('PAN-3340', { source: 'verification-adoption', resume: true });
    await vi.waitFor(() => expect(treeError).toEqual(expect.stringContaining(`could not read the working tree at ${join(dirtyWorkspace, 'gone')}`)));
  });

  // PAN-7335
  it('starts the reviewer while verification runs, once, and holds its verdict until the pass', async () => {
    execFileSync('git', ['checkout', '--', 'package.json'], { cwd: dirtyWorkspace, stdio: 'ignore' });
    const { admitVerdict, readEarlyReview, writeEarlyReview } = await import('../../../../../lib/cloister/early-review-admission.js');
    let pass!: () => void;
    routeMocks.runVerificationForIssue.mockImplementation((...args: unknown[]) => Effect.promise(async () => {
      (args[4] as { onQuickChecksPassed: () => void }).onQuickChecksPassed();
      await new Promise<void>((resolve) => { pass = resolve; });
      return { outcome: 'passed' };
    }));

    expect(await startRequestReviewPipeline('PAN-7335', { source: 'pan-done' })).toEqual({ started: true });
    await eventually(() => expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledOnce());
    expect(routeMocks.pushLocalReviewBranches.mock.invocationCallOrder[0]).toBeLessThan(routeMocks.spawnReviewRoleForIssue.mock.invocationCallOrder[0]!);
    expect(requestReviewPipeline.isInFlight('PAN-7335')).toBe(true);
    expect(admitVerdict('PAN-7335', 'agent-pan-7335-review-head0001')).toBe('hold');

    pass();
    await eventually(() => expect(requestReviewPipeline.isInFlight('PAN-7335')).toBe(false));
    expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledOnce();
    expect(routeMocks.clearVerificationDispatchOwed).toHaveBeenLastCalledWith('PAN-7335');

    // The reviewer ended its turn without a verdict and its pane is still open: asking again replaces it.
    const { appendPipelineEntry } = await import('../../../../../lib/cloister/pipeline-journal.js');
    const verification = (type: 'verification.passed' | 'verification.started') => appendPipelineEntry(dirtyWorkspace, { type, issueId: 'PAN-7335', source: 'request-review' });
    verification('verification.passed');
    writeEarlyReview({ ...readEarlyReview('PAN-7335')!, startedAt: new Date(Date.now() - 60_000).toISOString() });
    verification('verification.started');
    expect(await startRequestReviewPipeline('PAN-7335', { source: 'pan-review-request' })).toEqual({ started: true });
    await eventually(() => expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledTimes(2));
    pass();
    await eventually(() => expect(requestReviewPipeline.isInFlight('PAN-7335')).toBe(false));
    expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledTimes(2);
  });

  it('clears the owed dispatch when review spawns, and keeps it when the spawn is gated', async () => {
    routeMocks.confirmResumedDispatch.mockResolvedValue(true);

    await startRequestReviewPipeline('PAN-3340', { source: 'verification-adoption', resume: true });
    await vi.waitFor(() => expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(requestReviewPipeline.isInFlight('PAN-3340')).toBe(false));
    expect(routeMocks.clearVerificationDispatchOwed).toHaveBeenCalledWith('PAN-3340');

    routeMocks.clearVerificationDispatchOwed.mockClear();
    routeMocks.spawnReviewRoleForIssue.mockReturnValue(Effect.succeed({ success: false, gated: true, message: 'Review dispatch deferred: conflicts' }));
    await startRequestReviewPipeline('PAN-3340', { source: 'verification-adoption', resume: true });
    await vi.waitFor(() => expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(requestReviewPipeline.isInFlight('PAN-3340')).toBe(false));
    expect(routeMocks.clearVerificationDispatchOwed).not.toHaveBeenCalled();
  });

  it('PAN-6285: a webhook request starts and counts a review, and past the breaker does nothing at all', async () => {
    execFileSync('git', ['checkout', '--', 'package.json'], { cwd: dirtyWorkspace, stdio: 'ignore' });
    const { appendPipelineEntry } = await import('../../../../../lib/cloister/pipeline-journal.js');
    const start = getRequestReviewStarter()!;

    await new Promise<void>((resolve, reject) => {
      void start('PAN-6285', { source: 'webhook', onReviewSpawned: resolve }).then((outcome) => {
        if (!outcome.started) reject(new Error(outcome.reason));
      }, reject);
    });
    expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledTimes(1);
    expect(autoRequeueCount('PAN-6285')).toBe(1);

    setAutoRequeueCount('PAN-6285', MAX_AUTO_REQUEUE);
    vi.mocked(appendPipelineEntry).mockClear();
    routeMocks.runVerificationForIssue.mockClear();
    expect(await start('PAN-6285', { source: 'webhook' })).toEqual({ started: false, reason: 'circuit-breaker' });
    expect(appendPipelineEntry).not.toHaveBeenCalled();
    expect(routeMocks.runVerificationForIssue).not.toHaveBeenCalled();
  });

  it('PAN-5851: a spawn skipped as merged clears the owed dispatch and journals the skip', async () => {
    routeMocks.confirmResumedDispatch.mockResolvedValue(true);
    const { appendPipelineEntry } = await import('../../../../../lib/cloister/pipeline-journal.js');
    vi.mocked(appendPipelineEntry).mockClear();
    const message = '[review-agent] Skipping review dispatch for PAN-3340 — GitHub PR #3340 is merged';
    routeMocks.spawnReviewRoleForIssue.mockReturnValue(Effect.succeed({ success: false, skippedAsMerged: true, message }));

    await startRequestReviewPipeline('PAN-3340', { source: 'verification-adoption', resume: true });
    await vi.waitFor(() => expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(requestReviewPipeline.isInFlight('PAN-3340')).toBe(false));

    expect(routeMocks.clearVerificationDispatchOwed).toHaveBeenCalledWith('PAN-3340');
    expect(vi.mocked(appendPipelineEntry).mock.calls.filter(([, entry]) => entry.type === 'review.skipped-merged'))
      .toEqual([[dirtyWorkspace, { type: 'review.skipped-merged', issueId: 'PAN-3340', source: 'request-review', data: { reason: message } }]]);
    expect(routeMocks.completePendingOperation).toHaveBeenCalledWith('PAN-3340', message);
  });
});

// PAN-5932: a metadata-only dir (`.overdeck/`, `.pan/`, no worktree) is not a
// workspace. git there reads the primary checkout, so the door answers
// no-workspace and the route sends the request to adoption instead of verifying.
describe('review door — metadata-only workspace dir (PAN-5932)', () => {
  let metadataOnly: string;

  beforeEach(() => {
    metadataOnly = mkdtempSync(join(tmpdir(), 'review-door-metadata-only-'));
    mkdirSync(join(metadataOnly, '.overdeck'));
    mkdirSync(join(metadataOnly, '.pan'));
    routeMocks.getWorkspaceInfoForIssue.mockReturnValue({ exists: true, isRemote: false, localPath: metadataOnly });
  });

  afterEach(() => {
    rmSync(metadataOnly, { recursive: true, force: true });
  });

  it('startRequestReviewPipeline answers no-workspace and starts no verification', async () => {
    const { appendPipelineEntry } = await import('../../../../../lib/cloister/pipeline-journal.js');
    vi.mocked(appendPipelineEntry).mockClear();

    expect(await startRequestReviewPipeline('PAN-3340')).toEqual({ started: false, reason: 'no-workspace' });
    expect(routeMocks.runVerificationForIssue).not.toHaveBeenCalled();
    expect(vi.mocked(appendPipelineEntry).mock.calls.filter(([, entry]) => entry.type === 'review.requested')).toEqual([]);
  });

  it('/trigger (Request review, Review again) treats it as missing and touches nothing before adoption', async () => {
    routeMocks.answerMissingWorkspace.mockResolvedValue({ status: 202, body: { success: true, queued: true, adopting: true, message: 'adopting PR #7' } });

    const result = await post('/api/review/PAN-3340/trigger', { method: 'POST', headers: authHeaders, body: '{}' });

    expect(result.status).toBe(202);
    expect(result.body).toMatchObject({ adopting: true });
    expect(routeMocks.answerMissingWorkspace).toHaveBeenCalledWith('PAN-3340', 'api', { derivedState: 'working', workspaceExists: false });
    expect(routeMocks.setPendingOperation).not.toHaveBeenCalled();
    expect(routeMocks.transitionIssueToInReview).not.toHaveBeenCalled();
    expect(routeMocks.pushLocalReviewBranches).not.toHaveBeenCalled();
    expect(routeMocks.runVerificationForIssue).not.toHaveBeenCalled();
  });

  it('/trigger answers 400 when there is no PR to adopt either', async () => {
    const result = await post('/api/review/PAN-3340/trigger', { method: 'POST', headers: authHeaders, body: '{}' });

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: 'Workspace does not exist' });
    expect(routeMocks.setPendingOperation).not.toHaveBeenCalled();
  });

  it('the request route treats it as missing, so adoption can stage it', async () => {
    routeMocks.answerMissingWorkspace.mockResolvedValue({ status: 202, body: { success: true, queued: true, adopting: true, message: 'adopting PR #7' } });

    const result = await post('/api/review/PAN-3340/request', { method: 'POST', headers: authHeaders, body: '{}' });

    expect(result.status).toBe(202);
    expect(routeMocks.answerMissingWorkspace).toHaveBeenCalledWith('PAN-3340', 'api', { derivedState: expect.any(String), workspaceExists: false });
  });
});

// PAN-5932: a workspace that is not its own worktree on the issue branch is
// refused at the review doors before any dirty check, push, tracker transition
// or dispatch: /trigger, and the forced re-review of an approved PR, which
// dispatches with no verification of its own.
describe('review doors — worktree check (PAN-5932)', () => {
  const refusal = {
    status: 409,
    body: { success: false, error: 'Review refused: /repo/workspaces/feature-3340 is on main, not feature/pan-3340', hint: 'git switch', reason: 'wrong-branch' },
  };

  it('/trigger refuses before touching the workspace or the tracker', async () => {
    routeMocks.worktreeDoorRefusal.mockResolvedValue(refusal);

    const result = await post('/api/review/PAN-3340/trigger', { method: 'POST', headers: authHeaders, body: '{}' });

    expect(result).toEqual({ status: 409, body: refusal.body });
    expect(routeMocks.worktreeDoorRefusal).toHaveBeenCalledWith('PAN-3340', '/repo/workspaces/feature-3340');
    expect(routeMocks.setPendingOperation).not.toHaveBeenCalled();
    expect(routeMocks.transitionIssueToInReview).not.toHaveBeenCalled();
    expect(routeMocks.pushLocalReviewBranches).not.toHaveBeenCalled();
  });

  it('the forced re-review of an approved PR refuses before dispatching', async () => {
    routeMocks.getDerivedIssueState.mockResolvedValue(derived({
      state: 'ready',
      pr: { url: 'https://gh/pr/7', number: 7, reviewState: 'approved', checks: 'green', mergeable: true },
    }));
    routeMocks.worktreeDoorRefusal.mockResolvedValue(refusal);

    const result = await post('/api/review/PAN-3340/request?force=true', { method: 'POST', headers: authHeaders, body: '{}' });

    expect(result).toEqual({ status: 409, body: refusal.body });
    expect(routeMocks.setPendingOperation).not.toHaveBeenCalled();
    expect(routeMocks.transitionIssueToInReview).not.toHaveBeenCalled();
    expect(routeMocks.spawnReviewRoleForIssue).not.toHaveBeenCalled();
  });
});

// PAN-5925: a resume appends to the tracked `.pan/continues/<issue>.xbrief.json`
// without committing it. Requests Overdeck makes itself (the in-process resumed
// dispatch, and deacon-lite's re-request proven by the internal token) are not
// refused for that one file. Every other request stays strict, every other
// path (a spec edit included) still blocks, and a body `source` alone grants
// nothing.
describe('startRequestReviewPipeline — the continue file Overdeck leaves uncommitted (PAN-5925)', () => {
  let workspace: string;
  const continuesFile = () => join(workspace, '.pan', 'continues', 'PAN-3340.xbrief.json');
  const specFile = () => join(workspace, '.pan', 'specs', '2026-12-05-PAN-3340-x.xbrief.json');

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'review-door-continue-file-'));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: workspace, stdio: 'ignore' });
    git('init', '-q');
    mkdirSync(join(workspace, '.pan', 'continues'), { recursive: true });
    mkdirSync(join(workspace, '.pan', 'specs'), { recursive: true });
    writeFileSync(join(workspace, 'package.json'), '{}');
    writeFileSync(continuesFile(), '{"sessionHistory":[]}\n');
    writeFileSync(specFile(), '{"items":[{"id":"ac1"}]}\n');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    // What resumeAgent leaves behind: a modified, uncommitted continue file.
    writeFileSync(continuesFile(), '{"sessionHistory":[{"reason":"resume"}]}\n');
    routeMocks.getWorkspaceInfoForIssue.mockReturnValue({ exists: true, isRemote: false, localPath: workspace });
    routeMocks.getDerivedIssueState.mockResolvedValue(derived());
    routeMocks.pushLocalReviewBranches.mockResolvedValue(undefined);
    routeMocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));
    routeMocks.spawnReviewRoleForIssue.mockReturnValue(Effect.succeed({ success: true, message: 'spawned' }));
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  function useRealTreeCheckAtDispatch(): { treeError: () => string | null | undefined } {
    let treeError: string | null | undefined;
    routeMocks.confirmResumedDispatch.mockImplementation(async (_issueId: string, _path: string, dirtyError: () => Promise<string | null>) => {
      treeError = await dirtyError();
      return treeError === null;
    });
    return { treeError: () => treeError };
  }

  const request = (body: Record<string, unknown>, headers: Record<string, string> = authHeaders) =>
    post('/api/review/PAN-3340/request', { method: 'POST', headers, body: JSON.stringify(body) });
  const noTokenHeaders = { 'Content-Type': 'application/json' };

  it('a resumed dispatch whose only dirt is the continue file dispatches the review', async () => {
    const check = useRealTreeCheckAtDispatch();

    expect(await startRequestReviewPipeline('PAN-3340', { source: 'verification-adoption', resume: true })).toEqual({ started: true });
    await vi.waitFor(() => expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(requestReviewPipeline.isInFlight('PAN-3340')).toBe(false));
    expect(check.treeError()).toBeNull();
  });

  it('a resumed dispatch with a code change or a spec edit next to it still declines', async () => {
    for (const edit of [() => writeFileSync(join(workspace, 'package.json'), '{"edited":true}'), () => writeFileSync(specFile(), '{"items":[]}\n')]) {
      execFileSync('git', ['checkout', '-q', '--', 'package.json', specFile()], { cwd: workspace });
      edit();
      routeMocks.confirmResumedDispatch.mockClear();
      const check = useRealTreeCheckAtDispatch();

      await startRequestReviewPipeline('PAN-3340', { source: 'verification-adoption', resume: true });
      await vi.waitFor(() => expect(routeMocks.confirmResumedDispatch).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(requestReviewPipeline.isInFlight('PAN-3340')).toBe(false));
      expect(check.treeError()).toBe(`uncommitted changes in ${workspace}`);
    }
    expect(routeMocks.spawnReviewRoleForIssue).not.toHaveBeenCalled();
  });

  it('in process, only overdeckInitiated relaxes the door: a deacon-lite source alone does not', async () => {
    for (const source of ['pan-review-request', 'pan-done', 'deacon-lite'] as const) {
      expect(await startRequestReviewPipeline('PAN-3340', { source }))
        .toMatchObject({ started: false, reason: 'dirty-workspace' });
    }
    expect(routeMocks.runVerificationForIssue).not.toHaveBeenCalled();

    expect(await startRequestReviewPipeline('PAN-3340', { source: 'deacon-lite', overdeckInitiated: true })).toEqual({ started: true });
    await vi.waitFor(() => expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(requestReviewPipeline.isInFlight('PAN-3340')).toBe(false));
  });

  it("over the route, deacon-lite with the internal token passes the continue file; the agent's request is refused", async () => {
    const agent = await request({ source: 'pan-review-request' });
    expect(agent.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(agent.body)).toContain('uncommitted changes');
    expect(routeMocks.runVerificationForIssue).not.toHaveBeenCalled();

    const deacon = await request({ source: 'deacon-lite', message: 'a dashboard restart during verification left the review undispatched' });
    expect(deacon.status).toBe(202);
    await vi.waitFor(() => expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(requestReviewPipeline.isInFlight('PAN-3340')).toBe(false));
  });

  it('a body source of deacon-lite without the internal token gains nothing', async () => {
    const forged = await request({ source: 'deacon-lite' }, noTokenHeaders);
    expect(forged.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(forged.body)).toContain('uncommitted changes');
    expect(routeMocks.runVerificationForIssue).not.toHaveBeenCalled();
    expect(routeMocks.spawnReviewRoleForIssue).not.toHaveBeenCalled();
  });

  it('deacon-lite with the internal token is still refused for a spec edit or a code change', async () => {
    writeFileSync(specFile(), '{"items":[]}\n');
    const spec = await request({ source: 'deacon-lite' });
    expect(spec.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(spec.body)).toContain('uncommitted changes');

    execFileSync('git', ['checkout', '-q', '--', specFile()], { cwd: workspace });
    writeFileSync(join(workspace, 'package.json'), '{"edited":true}');
    const code = await request({ source: 'deacon-lite' });
    expect(code.status).toBeGreaterThanOrEqual(400);
    expect(routeMocks.runVerificationForIssue).not.toHaveBeenCalled();
  });
});

describe('POST /api/review/:issueId/request — a worktree pan start did not create (PAN-7003)', () => {
  const PATH = getOverdeckHome(); // an existing folder: the door checks that the recorded one is there
  const checkout = { path: PATH, branch: 'PAN-3342-add-login' };
  const request = (body: Record<string, unknown> = {}, headers: Record<string, string> = authHeaders) =>
    post('/api/review/PAN-3342/request', { method: 'POST', headers, body: JSON.stringify(body) });

  /** The host-side pipeline runs on after the 202. */
  const settled = () => eventually(() => expect(requestReviewPipeline.isInFlight('PAN-3342')).toBe(false));

  beforeEach(() => {
    routeMocks.recordExternalReviewWorktree.mockImplementation(async () => {
      routeMocks.externalReviewCheckout.mockReturnValue(checkout);
      return { ok: true, kind: 'external', checkout };
    });
    routeMocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));
    routeMocks.pushLocalReviewBranches.mockResolvedValue(undefined);
    routeMocks.createReviewArtifactsForIssue.mockResolvedValue({ mergeSet: null, artifacts: [{ repoKey: 'overdeck', created: true, skipped: false, url: 'https://github.com/acme/app/pull/9' }] });
    routeMocks.spawnReviewRoleForIssue.mockReturnValue(Effect.succeed({ success: true, message: 'spawned' }));
  });
  afterEach(settled);

  it('verifies, pushes, opens the pull request and reviews that worktree and branch; the next request needs no flags', async () => {
    expect((await request({ workspace: PATH })).status).toBe(202);
    expect(routeMocks.recordExternalReviewWorktree).toHaveBeenCalledWith('PAN-3342', { path: PATH });
    await settled();
    expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledTimes(1);
    expect(routeMocks.runVerificationForIssue).toHaveBeenCalledWith('PAN-3342', PATH, expect.objectContaining({ localPath: PATH }), 'request-review', { onQuickChecksPassed: expect.any(Function) });
    expect(routeMocks.pushLocalReviewBranches).toHaveBeenCalledWith('PAN-3342', PATH);
    expect(routeMocks.createReviewArtifactsForIssue).toHaveBeenCalledWith('PAN-3342', PATH);
    expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledWith(expect.objectContaining({ workspace: PATH, branch: checkout.branch }));

    expect((await request()).status).toBe(202);
    await settled();
    expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledTimes(2);
    expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenLastCalledWith(expect.objectContaining({ workspace: PATH, branch: checkout.branch }));
    expect(routeMocks.recordExternalReviewWorktree).toHaveBeenCalledTimes(1);
    expect(routeMocks.getWorkspaceInfoForIssue).not.toHaveBeenCalled();
  });

  it('dispatches no reviewer when there is no pull request to post a verdict on', async () => {
    routeMocks.createReviewArtifactsForIssue.mockResolvedValue({ mergeSet: null, artifacts: [{ repoKey: 'overdeck', created: false, skipped: true }] });
    await request({ workspace: PATH });
    await settled();
    expect(routeMocks.completePendingOperation).toHaveBeenCalledWith('PAN-3342', expect.stringContaining('has no pull request'));
    expect(routeMocks.spawnReviewRoleForIssue).not.toHaveBeenCalled();
  });

  it('answers a refused worktree with its reason and fix, and starts nothing', async () => {
    const refusal = { ok: false, reason: 'detached', error: 'it has a detached HEAD', hint: 'switch to the branch' };
    routeMocks.recordExternalReviewWorktree.mockResolvedValue(refusal);
    expect(await request({ workspace: PATH })).toEqual({ status: 409, body: { success: false, error: 'Review refused: it has a detached HEAD', hint: 'switch to the branch', reason: 'detached' } });
    routeMocks.externalReviewCheckout.mockReturnValue(checkout);
    routeMocks.recheckExternalReviewWorktree.mockResolvedValue(refusal);
    expect((await request()).body.reason).toBe('detached');
    expect((await post('/api/review/PAN-3342/trigger', { method: 'POST', headers: authHeaders, body: '{}' })).body.reason).toBe('detached');
    expect(await startRequestReviewPipeline('PAN-3342')).toEqual({ started: false, reason: 'external-worktree', error: 'Review refused: it has a detached HEAD' });
    expect(routeMocks.runVerificationForIssue).not.toHaveBeenCalled();
  });

  it('needs a credential, and never lets an agent or the Flywheel choose the folder', async () => {
    expect((await request({ workspace: PATH }, { 'Content-Type': 'application/json' })).status).toBe(401);
    for (const credential of [
      { kind: 'token', agentId: 'agent-pan-3342', agentKind: 'agent', role: 'work', scopes: ['operate'] },
      { kind: 'machine', access: 'agent' },
      { kind: 'token', agentId: 'flywheel', agentKind: 'conversation', role: 'flywheel', scopes: ['operate'] },
    ]) {
      routeMocks.resolveRequestCredential.mockReturnValue(credential);
      expect(await request({ workspace: PATH })).toMatchObject({ status: 403, body: { reason: 'not-operator' } });
    }
    expect(routeMocks.recordExternalReviewWorktree).not.toHaveBeenCalled();
  });

  it('refuses a branch without a worktree', async () => {
    expect(await request({ branch: 'x' })).toMatchObject({ status: 400, body: { reason: 'invalid-input' } });
    expect(routeMocks.recordExternalReviewWorktree).not.toHaveBeenCalled();
  });
});

describe('a review and its pull request (PAN-7593)', () => {
  const PR = { url: 'https://github.com/acme/app/pull/9', number: 9, reviewState: 'none', checks: 'green', mergeable: true } as const;
  const opened = (url: string | undefined) => ({ mergeSet: null, artifacts: [url ? { repoKey: 'overdeck', created: true, skipped: false, url } : { repoKey: 'overdeck', created: false, skipped: true }] });
  let workspace: string;
  let issueId: string;
  let count = 0;

  const start = (source: 'pan-review-request' | 'webhook' = 'pan-review-request') => getRequestReviewStarter()!(issueId, { source });
  const settled = () => eventually(() => expect(requestReviewPipeline.isInFlight(issueId)).toBe(false));
  const journaled = async () => (await import('../../../../../lib/cloister/pipeline-journal.js')).readPipelineJournal(workspace);

  beforeEach(() => {
    issueId = `PAN-${75930 + (count += 1)}`;
    workspace = mkdtempSync(join(tmpdir(), 'review-pull-request-'));
    execFileSync('git', ['init', '-q'], { cwd: workspace, stdio: 'ignore' });
    routeMocks.getWorkspaceInfoForIssue.mockReturnValue({ exists: true, isRemote: false, localPath: workspace });
    routeMocks.pushLocalReviewBranches.mockResolvedValue(undefined);
    routeMocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));
    routeMocks.spawnReviewRoleForIssue.mockReturnValue(Effect.succeed({ success: true, message: 'spawned' }));
    routeMocks.createReviewArtifactsForIssue.mockResolvedValue(opened(PR.url));
  });
  afterEach(async () => {
    await settled();
    rmSync(workspace, { recursive: true, force: true });
  });

  /** Verification with the quick checks passed, so the review starts beside it. */
  const verifiesBeside = () => routeMocks.runVerificationForIssue.mockImplementation((...args: unknown[]) => Effect.sync(() => {
    (args[4] as { onQuickChecksPassed: () => void }).onQuickChecksPassed();
    return { outcome: 'passed' };
  }));

  it.each([['after verification', () => undefined], ['beside verification', verifiesBeside]])('opens the missing pull request between the push and the reviewer: %s', async (_when, arrange) => {
    arrange();
    await start();
    await settled();
    expect(routeMocks.createReviewArtifactsForIssue).toHaveBeenCalledExactlyOnceWith(issueId, workspace);
    expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledOnce();
    const [push, open, review] = [routeMocks.pushLocalReviewBranches, routeMocks.createReviewArtifactsForIssue, routeMocks.spawnReviewRoleForIssue].map((mock) => mock.mock.invocationCallOrder[0]!);
    expect(push).toBeLessThan(open!);
    expect(open).toBeLessThan(review!);
  });

  it('asks nobody when the pull request is known, or when its own event started the review', async () => {
    routeMocks.getDerivedIssueState.mockResolvedValue(derived({ issueId, state: 'in-review', pr: PR }));
    await start();
    await settled();
    routeMocks.getDerivedIssueState.mockResolvedValue(derived({ issueId }));
    await start('webhook');
    await settled();
    expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledTimes(2);
    expect(routeMocks.createReviewArtifactsForIssue).not.toHaveBeenCalled();
  });

  it.each([
    ['auto', /Overdeck could not open one.*Commit work that differs from the target branch/],
    ['operator', /Overdeck does not open it, because you push this project yourself\. Open the pull request/],
  ])('starts no reviewer without a pull request, and says what to do: %s', async (policy, sentence) => {
    routeMocks.issuePushPolicy.mockReturnValue(policy);
    routeMocks.settleOperatorPush.mockResolvedValue({ kind: 'landed' });
    routeMocks.createReviewArtifactsForIssue.mockResolvedValue(opened(undefined));
    verifiesBeside();
    await start();
    await settled();
    expect(routeMocks.spawnReviewRoleForIssue).not.toHaveBeenCalled();
    expect(routeMocks.completePendingOperation).toHaveBeenCalledWith(issueId, expect.stringMatching(sentence));
    await eventually(async () => expect((await journaled()).at(-1)).toMatchObject({ type: 'review.dispatch-failed', source: 'request-review', data: { error: expect.stringMatching(sentence) } }));
    expect((await journaled()).at(-1)!.data).not.toHaveProperty('noAnswer');
  });

  // The derived state can be behind, so it says nothing or `merged`.
  it.each([['merged'], ['working']] as const)('opens nothing for a branch that merged while verification ran, and records the skip once: derived %s', async (state) => {
    routeMocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'skipped', merged: true }));
    routeMocks.getDerivedIssueState.mockResolvedValue(derived({ issueId, state, ...(state === 'merged' ? { pr: PR } : {}) }));
    routeMocks.shouldSkipDispatchAsMerged.mockResolvedValue({ skip: true, reason: 'GitHub PR #9 is merged' });
    routeMocks.spawnReviewRoleForIssue.mockReturnValue(Effect.succeed({ success: false, message: 'Skipping review dispatch: GitHub PR #9 is merged', skippedAsMerged: true }));
    await start();
    await settled();
    expect(routeMocks.createReviewArtifactsForIssue).not.toHaveBeenCalled();
    expect((await journaled()).map((entry) => entry.type)).toEqual(['review.requested', 'review.skipped-merged']);
    expect(routeMocks.clearVerificationDispatchOwed).toHaveBeenCalledWith(issueId);
  });

  it('opens nothing beside an open follow-up, nor while it is not known whether the branch merged', async () => {
    routeMocks.getDerivedIssueState.mockResolvedValue(derived({ issueId, state: 'merged', pr: PR }));
    routeMocks.shouldSkipDispatchAsMerged.mockResolvedValue({ skip: false, reason: 'merged, but follow-up PR #10 is open', followUpPr: 10 });
    await start();
    await settled();
    expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledOnce();

    routeMocks.shouldSkipDispatchAsMerged.mockResolvedValue({ skip: false, reason: 'the listing failed', unreadable: true });
    await start();
    await settled();
    expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledOnce();
    expect(routeMocks.createReviewArtifactsForIssue).not.toHaveBeenCalled();
    await eventually(async () => expect((await journaled()).at(-1)).toMatchObject({ type: 'review.dispatch-failed', data: { noAnswer: true } }));
  });

  it('opens nothing when AI review is off', async () => {
    routeMocks.resolveReviewMode.mockReturnValue('none');
    await start();
    await settled();
    expect(routeMocks.createReviewArtifactsForIssue).not.toHaveBeenCalled();
  });

  it.each([
    ['the pull request', () => routeMocks.createReviewArtifactsForIssue.mockRejectedValue(new Error('gh pr view feature/x failed: error connecting to api.github.com'))],
    ['the push', () => routeMocks.pushLocalReviewBranches.mockRejectedValue(new Error("fatal: unable to access 'https://github.com/acme/app/': Could not resolve host: github.com"))],
  ])('a forge that does not answer is no refusal: %s', async (_what, offline) => {
    offline();
    await start();
    await settled();
    expect(routeMocks.spawnReviewRoleForIssue).not.toHaveBeenCalled();
    await eventually(async () => expect((await journaled()).at(-1)).toMatchObject({ type: 'review.dispatch-failed', data: { noAnswer: true } }));
  });

  it.each(['approved', 'changes-requested'] as const)('starts nothing when the pull request leaves draft on a commit with a verdict: %s', async (reviewState) => {
    const { appendPipelineEntry } = await import('../../../../../lib/cloister/pipeline-journal.js');
    routeMocks.deriveReviewRunHead8.mockResolvedValue('cf1e54a2');
    routeMocks.getDerivedIssueState.mockResolvedValue(derived({ issueId, state: 'ready', pr: { ...PR, reviewState } }));
    appendPipelineEntry(workspace, { type: 'review.verdict', issueId, source: 'pan-specialists-done', data: { runId: `agent-${issueId.toLowerCase()}-review-cf1e54a2` } });
    const before = await journaled();

    expect(await start('webhook')).toEqual({ started: false, reason: 'already-covered' });
    expect(await journaled()).toEqual(before);
    expect(routeMocks.runVerificationForIssue).not.toHaveBeenCalled();
    expect(routeMocks.transitionIssueToInReview).not.toHaveBeenCalled();
    const overHttp = await requestReviewGuarded(issueId, { source: 'webhook', approvalStandsAtHead: async () => false });
    expect(guardedReviewResponse(issueId, overHttp)).toMatchObject({ status: 200 });
    expect(overHttp).toEqual({ kind: 'already-covered' });

    // Whoever asks gets a review, and so does a new commit.
    expect(await start()).toEqual({ started: true });
    await settled();
    routeMocks.deriveReviewRunHead8.mockResolvedValue('8e4f94ab');
    expect(await start('webhook')).toEqual({ started: true });
    await settled();
    expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledTimes(2);
  });

  describe('the Review button', () => {
    const press = () => post(`/api/review/${issueId}/trigger`, { method: 'POST', headers: authHeaders, body: '{}' });

    it('is not joined by a second run for the pull request it opens', async () => {
      let event: unknown;
      routeMocks.createReviewArtifactsForIssue.mockImplementation(async () => {
        event = await start('webhook');
        return { mergeSet: { repos: [{ artifactUrl: PR.url }] }, artifacts: [] };
      });
      await press();
      await settled();
      expect(event).toEqual({ started: false, reason: 'already-running' });
      expect(routeMocks.runVerificationForIssue).toHaveBeenCalledOnce();
      expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledOnce();
    });

    it('starts no reviewer without a pull request either, and a known one is enough', async () => {
      routeMocks.createReviewArtifactsForIssue.mockRejectedValue(new Error('gh pr view feature/x failed: error connecting to api.github.com'));
      await press();
      await settled();
      expect(routeMocks.runVerificationForIssue).not.toHaveBeenCalled();
      await eventually(async () => expect((await journaled()).at(-1)).toMatchObject({ type: 'review.dispatch-failed', data: { noAnswer: true } }));

      routeMocks.getDerivedIssueState.mockResolvedValue(derived({ issueId, state: 'in-review', pr: PR }));
      await press();
      await settled();
      expect(routeMocks.spawnReviewRoleForIssue).toHaveBeenCalledWith(expect.objectContaining({ prUrl: PR.url }));
    });
  });
});

describe("the issue of another dashboard's project (PAN-7850)", () => {
  let restore: () => void;
  beforeEach(() => {
    vi.mocked(journalled).mockClear();
    routeMocks.resolveProjectFromIssueSync.mockReturnValue(null);
    restore = usersHomeInUse();
  });
  afterEach(() => restore());

  const reason = expect.stringContaining('only looks at PAN-3340');
  const nothingHappened = () => {
    expect(journalled).not.toHaveBeenCalled();
    expect(routeMocks.runVerificationForIssue).not.toHaveBeenCalled();
    expect(routeMocks.pushLocalReviewBranches).not.toHaveBeenCalled();
    expect(routeMocks.transitionIssueToInReview).not.toHaveBeenCalled();
    expect(routeMocks.setPendingOperation).not.toHaveBeenCalled();
    expect(routeMocks.answerMissingWorkspace).not.toHaveBeenCalled();
  };

  it('is refused by the review door before the first write, whoever asks', async () => {
    for (const source of ['webhook', 'deacon-lite', 'verification-adoption'] as const) {
      expect(await startRequestReviewPipeline('PAN-3340', { source })).toEqual({ started: false, reason: 'other-home', error: reason });
    }
    expect(await requestReviewGuarded('PAN-3340', { source: 'pan-unpause' })).toEqual({ kind: 'other-home', error: reason });
    nothingHappened();
  });

  it.each(['request', 'trigger'])('is answered with 409 and the reason by the %s route', async (route) => {
    const result = await post(`/api/review/PAN-3340/${route}`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ force: true }) });
    expect(result).toEqual({ status: 409, body: { success: false, refused: true, error: reason } });
    nothingHappened();
  });
});
