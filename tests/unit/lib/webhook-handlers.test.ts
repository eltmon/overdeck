/**
 * Tests for webhook-handlers.ts (PAN-905).
 *
 * PAN-3917: the handlers no longer mirror GitHub's merge blockers into a
 * `review_status` row — GitHub owns that state and `cloister/pr-facts` reads it
 * on demand. What is asserted here is the work a webhook does that a read
 * cannot: PR-tab cache invalidation, the default-branch CI observation, the CI
 * failure relay, and the post-merge lifecycle for an out-of-band merge.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { eventually } from '../../helpers/eventually.js';
import { usersHomeInUse } from '../../helpers/users-home.js';
import { currentGitHubEvent } from '../../../src/lib/github-quota/event.js';
import {
  getRequestReviewStarter,
  registerRequestReviewStarter,
} from '../../../src/lib/cloister/request-review-pipeline.js';
import {
  handleCheckSuite,
  handleCheckRun,
  handleIssueComment,
  handlePullRequest,
  handlePullRequestReview,
  handlePullRequestReviewComment,
  handlePullRequestReviewThread,
  handleStatus,
  issueIdFromBranch,
  type WebhookPayload,
} from '../../../src/lib/webhook-handlers.js';

const mockBumpIssuePrTabCacheGeneration = vi.fn();
const mockExecFile = vi.fn();
const mockRunGh = vi.fn();
const mockPostMergeLifecycle = vi.fn();
const mockAppendDomainEventAsync = vi.fn(async () => true);
const mockResolveCiHead = vi.fn(async () => 'abc123');
const mockEnqueueProjectResourceRefresh = vi.fn();
const mockRelayCiFailureFeedback = vi.fn(async () => ({ agentMessageSent: false }));
const mockRecordCiTestGatePass = vi.fn(async () => true);
const mockGetPrFacts = vi.fn();
const mockAdopt = vi.fn(async (..._args: unknown[]) => ({ kind: 'started', workspacePath: '/tmp/test-project/workspaces/feature-pan-1' }));
const mockRefreshIssuePullRequestStateNow = vi.fn();
const mockHandleOutsidePr = vi.fn(async (..._args: unknown[]) => 'review');
const mockOwnPrWaits = vi.fn(async (..._args: unknown[]) => false);
const mockStartNextFollowUp = vi.fn(async (..._args: unknown[]) => undefined);
const mockMaybeRelayCodeRabbitReview = vi.fn((..._args: unknown[]) => null);
const mockNotePullRequestWebhook = vi.fn();
const mockInvalidateOpenPullRequestsSnapshot = vi.fn();

vi.mock('../../../src/dashboard/server/services/pr-tab-cache.js', () => ({
  bumpIssuePrTabCacheGeneration: (...args: Parameters<typeof mockBumpIssuePrTabCacheGeneration>) =>
    mockBumpIssuePrTabCacheGeneration(...args),
}));

// Mock tracker-config so isTrackedRepository passes in tests
vi.mock('../../../src/dashboard/server/services/tracker-config.js', () => ({
  getGitHubConfig: () => ({
    token: 'test-token',
    repos: [{ owner: 'test-owner', repo: 'test-repo' }],
  }),
  webhookRepositoryRole: (name?: string) => ({ code: name?.toLowerCase() === 'test-owner/test-repo', tickets: name?.toLowerCase() === 'test-owner/test-repo' }),
}));

vi.mock('../../../src/lib/cloister/ci-failure-feedback.js', () => ({
  relayCiFailureFeedback: (...args: Parameters<typeof mockRelayCiFailureFeedback>) =>
    mockRelayCiFailureFeedback(...args),
  recordCiTestGatePass: (...args: Parameters<typeof mockRecordCiTestGatePass>) =>
    mockRecordCiTestGatePass(...args),
}));

vi.mock('../../../src/lib/cloister/pr-facts.js', () => ({
  getPrFacts: (...args: unknown[]) => mockGetPrFacts(...args),
}));

vi.mock('../../../src/lib/overdeck/pull-requests.js', () => ({ fetchIssuePullRequest: vi.fn() }));

vi.mock('../../../src/lib/cloister/merge-agent.js', () => ({
  postMergeLifecycle: (...args: Parameters<typeof mockPostMergeLifecycle>) => mockPostMergeLifecycle(...args),
}));

const splitProject = vi.hoisted(() => ({ issues_repo: undefined as string | undefined }));
vi.mock('../../../src/lib/projects.js', () => ({
  getProjectSync: () => (splitProject.issues_repo ? { name: 'Test Project', path: '/tmp/test-project', github_repo: 'test-owner/test-repo', ...splitProject } : null),
  listProjectsAsync: async () => [],
  resolveProjectFromIssueSync: (id: string) => (id.startsWith('ACME-') ? null : { projectKey: 'test-project', projectPath: '/tmp/test-project' }),
  listProjectsSync: () => [{
    key: 'test-project',
    config: {
      name: 'Test Project',
      path: '/tmp/test-project',
      github_repo: 'test-owner/test-repo',
      workspace: { default_branch: 'main' },
    },
  }],
}));

vi.mock('../../../src/lib/issue-home.js', () => ({
  missingHomeForOutside: (id: string) => ({ message: `${id} has no home project. The prefix ACME is shared by monolith and analytics.` }),
}));

vi.mock('../../../src/dashboard/server/services/project-resource-refresh-queue.js', () => ({
  enqueueProjectResourceRefresh: (...args: Parameters<typeof mockEnqueueProjectResourceRefresh>) =>
    mockEnqueueProjectResourceRefresh(...args),
}));

vi.mock('../../../src/lib/cloister/coderabbit-feedback.js', () => ({
  maybeRelayCodeRabbitReview: (...args: unknown[]) => mockMaybeRelayCodeRabbitReview(...args),
}));

vi.mock('../../../src/dashboard/server/services/pr-webhook-freshness.js', () => ({
  notePullRequestWebhook: (...args: unknown[]) => mockNotePullRequestWebhook(...args),
}));

vi.mock('../../../src/lib/pipeline-membership-gather.js', () => ({
  invalidateOpenPullRequestsSnapshot: (...args: unknown[]) => mockInvalidateOpenPullRequestsSnapshot(...args),
}));

vi.mock('../../../src/lib/cloister/follow-up-pr.js', () => ({
  followUpIssue: (branch: string) => /^feature\/(pan-\d+)-part/.exec(branch)?.[1]?.toUpperCase() ?? null,
  handleOutsidePr: (...args: unknown[]) => mockHandleOutsidePr(...args),
  ownPrWaits: (...args: unknown[]) => mockOwnPrWaits(...args),
  startNextFollowUp: (...args: unknown[]) => mockStartNextFollowUp(...args),
}));

vi.mock('../../../src/lib/cloister/pr-adoption-review.js', () => ({
  adoptPrAndStartReview: (...args: unknown[]) => mockAdopt(...args),
}));

vi.mock('../../../src/dashboard/server/services/issue-pr-refresh.js', () => ({
  refreshIssuePullRequestStateNow: (...args: unknown[]) => mockRefreshIssuePullRequestStateNow(...args),
}));

vi.mock('../../../src/lib/activity-logger.js', () => ({
  appendDomainEventAsync: (...args: Parameters<typeof mockAppendDomainEventAsync>) =>
    mockAppendDomainEventAsync(...args),
}));

vi.mock('../../../src/lib/ci/main-runs.js', () => ({
  resolveCiHead: (...args: unknown[]) => mockResolveCiHead(...args),
  mainRunsMoved: () => {},
}));

vi.mock('node:child_process', () => ({ execFile: (...args: unknown[]) => mockExecFile(...args) }));
vi.mock('child_process', () => ({ execFile: (...args: unknown[]) => mockExecFile(...args) }));
// PAN-6698: the PR head-branch read goes through the metered door.
vi.mock('../../../src/lib/github-quota/run-gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/github-quota/run-gh.js')>()),
  runGh: (...args: unknown[]) => mockRunGh(...args),
}));

beforeEach(() => {
  mockResolveCiHead.mockResolvedValue('abc123');
  mockGetPrFacts.mockResolvedValue({ open: true, number: 7, url: 'https://github.com/test-owner/test-repo/pull/7' });
});

afterEach(() => {
  vi.clearAllMocks();
});

/** The head repository of the project's own PRs (PAN-6285). */
const OWN_REPO = { full_name: 'test-owner/test-repo' };

function makePayload(overrides: Partial<WebhookPayload> = {}): WebhookPayload {
  return {
    action: 'completed',
    repository: { full_name: 'test-owner/test-repo' },
    ...overrides,
  };
}

describe('issueIdFromBranch', () => {
  it('parses feature, strike, and bypass issue refs', () => {
    expect(issueIdFromBranch('feature/pan-123')).toBe('PAN-123');
    expect(issueIdFromBranch('strike/pan-123')).toBe('PAN-123');
    expect(issueIdFromBranch('bypass/pan-2564')).toBe('PAN-2564');
    expect(issueIdFromBranch('main')).toBeNull();
    expect(issueIdFromBranch('uat/pan-slate-0625')).toBeNull();
  });
});

describe('handleCheckSuite', () => {
  it('relays a CI failure to the work agent with the PR identity from the payload', async () => {
    await handleCheckSuite(makePayload({
      check_suite: {
        id: 5,
        status: 'completed',
        conclusion: 'failure',
        pull_requests: [{ number: 11, head: { ref: 'feature/pan-123', sha: 'deadbee', repo: OWN_REPO } }],
      },
    }));

    expect(mockRelayCiFailureFeedback).toHaveBeenCalledWith(expect.objectContaining({
      issueId: 'PAN-123',
      prNumber: 11,
      headSha: 'deadbee',
      prUrl: 'https://github.com/test-owner/test-repo/pull/11',
      source: 'check_suite',
      finishedSuiteId: 5,
    }));
    expect(mockBumpIssuePrTabCacheGeneration).toHaveBeenCalledWith('PAN-123');
  });

  it('does not relay on a successful check suite', async () => {
    await handleCheckSuite(makePayload({
      check_suite: {
        status: 'completed',
        conclusion: 'success',
        pull_requests: [{ number: 1, head: { ref: 'feature/pan-123', sha: 'abc', repo: OWN_REPO } }],
      },
    }));

    expect(mockRelayCiFailureFeedback).not.toHaveBeenCalled();
    expect(mockBumpIssuePrTabCacheGeneration).toHaveBeenCalledWith('PAN-123');
  });

  it('ignores a check suite with no pull requests', async () => {
    await handleCheckSuite(makePayload({
      check_suite: { status: 'completed', conclusion: 'failure', pull_requests: [] },
    }));

    expect(mockRelayCiFailureFeedback).not.toHaveBeenCalled();
  });

  it('appends a project CI observation for a default-branch suite with no pull requests', async () => {
    await handleCheckSuite(makePayload({
      check_suite: {
        id: 42,
        status: 'in_progress',
        conclusion: null,
        head_branch: 'main',
        head_sha: 'abc123',
        app: { slug: 'github-actions' },
        pull_requests: [],
      },
    }));

    expect(mockAppendDomainEventAsync).toHaveBeenCalledTimes(1);
    expect(mockAppendDomainEventAsync.mock.calls[0]![0]).toMatchObject({
      type: 'project.ci_suite_observed',
    });
  });

  it('ignores an untracked repository', async () => {
    await handleCheckSuite({
      action: 'completed',
      repository: { full_name: 'someone-else/other-repo' },
      check_suite: {
        status: 'completed',
        conclusion: 'failure',
        pull_requests: [{ number: 1, head: { ref: 'feature/pan-123', sha: 'abc', repo: OWN_REPO } }],
      },
    });

    expect(mockRelayCiFailureFeedback).not.toHaveBeenCalled();
    expect(mockBumpIssuePrTabCacheGeneration).not.toHaveBeenCalled();
  });

  it('resolves a failing suite with empty pull_requests by head (PAN-4432)', async () => {
    mockGetPrFacts.mockResolvedValue({
      open: true,
      number: 9,
      headSha: 'abc123',
      headBranch: 'feature/pan-77',
    });

    await handleCheckSuite(makePayload({
      check_suite: {
        status: 'completed',
        conclusion: 'failure',
        head_branch: 'feature/pan-77',
        head_sha: 'abc123',
        pull_requests: [],
      },
    }));

    expect(mockRelayCiFailureFeedback).toHaveBeenCalledWith(expect.objectContaining({
      issueId: 'PAN-77',
      prNumber: 9,
      source: 'check_suite',
    }));
  });
});

describe('handleCheckRun', () => {
  it('relays a failing non-advisory check run', async () => {
    await handleCheckRun(makePayload({
      check_run: {
        name: 'build',
        conclusion: 'failure',
        pull_requests: [{ number: 5, head: { ref: 'feature/pan-123', sha: 'cafe', repo: OWN_REPO } }],
      },
    }));

    expect(mockRelayCiFailureFeedback).toHaveBeenCalledWith(expect.objectContaining({
      issueId: 'PAN-123',
      prNumber: 5,
      source: 'check_run:build',
    }));
  });

  it('hands the relay the failed check it fired on (PAN-4534)', async () => {
    await handleCheckRun(makePayload({
      check_run: {
        id: 456,
        name: 'test-shard (4/4)',
        conclusion: 'failure',
        details_url: 'https://github.com/o/r/actions/runs/900/job/456',
        app: { slug: 'github-actions' },
        pull_requests: [{ number: 5, head: { ref: 'feature/pan-123', sha: 'cafe', repo: OWN_REPO } }],
      },
    }));

    expect(mockRelayCiFailureFeedback).toHaveBeenCalledWith(expect.objectContaining({
      trigger: { name: 'test-shard (4/4)', conclusion: 'failure', url: 'https://github.com/o/r/actions/runs/900/job/456', jobId: 456 },
    }));
  });

  it.each([['cancelled'], ['failure'], ['success']])('starts nothing for a check of a superseded commit that ended as %s (PAN-7509)', async (conclusion) => {
    await handleCheckRun(makePayload({
      check_run: {
        id: 457,
        name: 'test-shard (1/4)',
        conclusion,
        head_sha: 'old0',
        app: { slug: 'github-actions' },
        pull_requests: [{ number: 5, head: { ref: 'feature/pan-123', sha: 'cafe', repo: OWN_REPO } }],
      },
    }));

    expect(mockRelayCiFailureFeedback).not.toHaveBeenCalled();
    expect(mockRecordCiTestGatePass).not.toHaveBeenCalled();
    expect(mockBumpIssuePrTabCacheGeneration).toHaveBeenCalledWith('PAN-123');
  });

  it('starts nothing for a suite of a superseded commit, and a relay for one of the head (PAN-7509)', async () => {
    const suite = (head_sha: string | undefined) => handleCheckSuite(makePayload({
      check_suite: { conclusion: 'cancelled', ...(head_sha ? { head_sha } : {}), pull_requests: [{ number: 5, head: { ref: 'feature/pan-123', sha: 'cafe', repo: OWN_REPO } }] },
    }));
    await suite('old0');
    expect(mockRelayCiFailureFeedback).not.toHaveBeenCalled();
    await suite('cafe');
    await suite(undefined);
    expect(mockRelayCiFailureFeedback).toHaveBeenCalledTimes(2);
  });

  it('bumps the cache but never relays for an advisory check run', async () => {
    await handleCheckRun(makePayload({
      check_run: {
        name: 'CodeRabbit',
        conclusion: 'failure',
        pull_requests: [{ number: 5, head: { ref: 'feature/pan-123', sha: 'cafe', repo: OWN_REPO } }],
      },
    }));

    expect(mockBumpIssuePrTabCacheGeneration).toHaveBeenCalledWith('PAN-123');
    expect(mockRelayCiFailureFeedback).not.toHaveBeenCalled();
  });

  it('processes every PR on the check run, not just the first', async () => {
    await handleCheckRun(makePayload({
      check_run: {
        name: 'build',
        conclusion: 'failure',
        pull_requests: [
          { number: 5, head: { ref: 'feature/pan-123', sha: 'a', repo: OWN_REPO } },
          { number: 6, head: { ref: 'feature/min-42', sha: 'b', repo: OWN_REPO } },
        ],
      },
    }));

    expect(mockBumpIssuePrTabCacheGeneration).toHaveBeenCalledWith('PAN-123');
    expect(mockBumpIssuePrTabCacheGeneration).toHaveBeenCalledWith('MIN-42');
    expect(mockRelayCiFailureFeedback).toHaveBeenCalledTimes(2);
  });

  it('records a green CI test job as the verification reset (PAN-3965)', async () => {
    await handleCheckRun(makePayload({
      check_run: {
        name: 'test (22)',
        conclusion: 'success',
        pull_requests: [{ number: 5, head: { ref: 'feature/pan-123', sha: 'cafe', repo: OWN_REPO } }],
      },
    }));

    expect(mockRecordCiTestGatePass).toHaveBeenCalledWith(expect.objectContaining({
      issueId: 'PAN-123',
      headSha: 'cafe',
      headRef: 'feature/pan-123',
    }));
    expect(mockRelayCiFailureFeedback).not.toHaveBeenCalled();
  });

  it('parts that end green while another one runs read the list of checks and nothing else; the last one is recorded (PAN-7529)', async () => {
    const [{ setGitHubLocalState }, { localStateFrom }, { resetWebhookKnownFactsForTests }] = await Promise.all([
      import('../../../src/lib/github-state/local-state.js'), import('../../../src/lib/github-state/local-view.js'), import('../../../src/lib/webhook-known-facts.js'),
    ]);
    const repository = makePayload({}).repository!.full_name;
    const row = (part: number, status: string) => ({ name: `test-shard (${part}/4)`, status, conclusion: status === 'completed' ? 'success' : null });
    const pr = {
      key: { host: 'github.com', repository, number: 5 }, state: 'open', headBranch: 'feature/pan-123', headSha: 'cafe', fromFork: false,
      checksRead: false, checkRows: [] as unknown[],
    };
    const readChecks = vi.fn(async () => { Object.assign(pr, { checksRead: true, checkRows: [row(1, 'completed'), row(2, 'completed'), row(3, 'completed'), row(4, 'in_progress')] }); });
    const withdraw = setGitHubLocalState(localStateFrom(
      () => ({ open: { value: [pr], confirmedAt: 0, restored: false }, finished: null, issuesChangedAt: null, defaultBranch: null }) as never,
      { refresh: async () => undefined, hold: () => () => undefined, onChange: () => () => undefined, readChecks },
    ));
    const ends = (part: number) => handleCheckRun(makePayload({
      check_run: { name: `test-shard (${part}/4)`, conclusion: 'success', head_sha: 'cafe', pull_requests: [{ number: 5, head: { ref: 'feature/pan-123', sha: 'cafe', repo: OWN_REPO } }] },
    }));
    try {
      resetWebhookKnownFactsForTests();
      await ends(1);
      await Promise.all([ends(2), ends(3)]);
      expect(readChecks).toHaveBeenCalledTimes(1);
      expect(mockRecordCiTestGatePass).not.toHaveBeenCalled();
      pr.checkRows = [1, 2, 3, 4].map((part) => row(part, 'completed'));
      await ends(4);
      expect(readChecks).toHaveBeenCalledTimes(1);
      expect(mockRecordCiTestGatePass).toHaveBeenCalledTimes(1);
    } finally {
      withdraw();
      resetWebhookKnownFactsForTests();
    }
  });

  it('records nothing for a green non-test check (PAN-3965)', async () => {
    await handleCheckRun(makePayload({
      check_run: {
        name: 'lint',
        conclusion: 'success',
        pull_requests: [{ number: 5, head: { ref: 'feature/pan-123', sha: 'cafe', repo: OWN_REPO } }],
      },
    }));

    expect(mockRecordCiTestGatePass).not.toHaveBeenCalled();
  });

  it('resolves an empty pull_requests array by head branch and SHA (PAN-4432)', async () => {
    mockGetPrFacts.mockResolvedValue({
      open: true,
      number: 9,
      headSha: 'abc123',
      headBranch: 'feature/pan-77',
    });

    await handleCheckRun(makePayload({
      check_run: {
        name: 'test-shard (2/4)',
        conclusion: 'failure',
        head_sha: 'abc123',
        check_suite: { head_branch: 'feature/pan-77' },
        pull_requests: [],
      },
    }));

    expect(mockRelayCiFailureFeedback).toHaveBeenCalledWith(expect.objectContaining({
      issueId: 'PAN-77',
      prNumber: 9,
      headSha: 'abc123',
      headRef: 'feature/pan-77',
    }));
  });

  it('does not relay when the open PR has moved past the run\'s head (PAN-4432)', async () => {
    mockGetPrFacts.mockResolvedValue({
      open: true,
      number: 9,
      headSha: 'def456',
      headBranch: 'feature/pan-77',
    });

    await handleCheckRun(makePayload({
      check_run: {
        name: 'test-shard (2/4)',
        conclusion: 'failure',
        head_sha: 'abc123',
        check_suite: { head_branch: 'feature/pan-77' },
        pull_requests: [],
      },
    }));

    expect(mockRelayCiFailureFeedback).not.toHaveBeenCalled();
  });

  it('makes no forge read for an in-progress run with empty pull_requests (PAN-4432)', async () => {
    await handleCheckRun(makePayload({
      check_run: {
        name: 'test-shard (2/4)',
        status: 'in_progress',
        conclusion: null,
        head_sha: 'abc123',
        check_suite: { head_branch: 'feature/pan-77' },
        pull_requests: [],
      },
    }));

    expect(mockGetPrFacts).not.toHaveBeenCalled();
  });

  it('skips a run whose head_branch names no issue (PAN-4432)', async () => {
    await handleCheckRun(makePayload({
      check_run: {
        name: 'test-shard (2/4)',
        conclusion: 'failure',
        head_sha: 'abc123',
        check_suite: { head_branch: null },
        pull_requests: [],
      },
    }));

    expect(mockGetPrFacts).not.toHaveBeenCalled();
    expect(mockRelayCiFailureFeedback).not.toHaveBeenCalled();
  });
});

describe('handlePullRequest', () => {
  it('fires postMergeLifecycle when GitHub reports the PR closed and merged', async () => {
    await handlePullRequest(makePayload({
      action: 'closed',
      pull_request: {
        number: 9,
        head: { ref: 'feature/pan-123', sha: 'abc', repo: OWN_REPO },
        state: 'closed',
        merged: true,
      },
    }));

    expect(mockPostMergeLifecycle).toHaveBeenCalledWith(
      'PAN-123',
      '/tmp/test-project',
      'feature/pan-123',
    );
  });

  it('says why it does nothing after the merge for a ticket without a home (PAN-7807)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await handlePullRequest(makePayload({
      action: 'closed',
      pull_request: { number: 9, head: { ref: 'feature/acme-3', sha: 'abc', repo: OWN_REPO }, state: 'closed', merged: true },
    }));

    expect(mockPostMergeLifecycle).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ACME-3 has no home project. The prefix ACME is shared by monolith and analytics.'));
    warn.mockRestore();
  });

  it('does not fire postMergeLifecycle for a PR closed without merging', async () => {
    await handlePullRequest(makePayload({
      action: 'closed',
      pull_request: {
        number: 9,
        head: { ref: 'feature/pan-123', sha: 'abc', repo: OWN_REPO },
        state: 'closed',
        merged: false,
      },
    }));

    expect(mockPostMergeLifecycle).not.toHaveBeenCalled();
  });

  it('enqueues a membership refresh on open, closed and reopened', async () => {
    for (const action of ['opened', 'closed', 'reopened']) {
      await handlePullRequest(makePayload({
        action,
        pull_request: { number: 9, head: { ref: 'feature/pan-123', sha: 'abc', repo: OWN_REPO } },
      }));
    }

    expect(mockEnqueueProjectResourceRefresh).toHaveBeenCalledTimes(3);
  });

  it('bumps the PR tab cache for any pull_request action', async () => {
    await handlePullRequest(makePayload({
      action: 'synchronize',
      pull_request: { number: 9, head: { ref: 'feature/pan-123', sha: 'abc', repo: OWN_REPO } },
    }));

    expect(mockBumpIssuePrTabCacheGeneration).toHaveBeenCalledWith('PAN-123');
  });
});

describe('a pull request from a fork (PAN-6285)', () => {
  /** PAN-7501: the event around each started review. */
  const reviewEvents: string[] = [];
  const startReview = vi.fn(async () => {
    const event = currentGitHubEvent();
    reviewEvents.push(`${event?.kind} ${event?.subject}`);
    return { started: true as const };
  });
  const FORKS = [
    ['another repository', { id: 2, full_name: 'stranger/test-repo' }],
    ['a deleted fork', null],
    ['a head that names no repository', undefined],
  ] as const;
  const repository = { id: 1, full_name: 'test-owner/test-repo' };

  beforeEach(() => {
    startReview.mockClear();
    reviewEvents.length = 0;
    registerRequestReviewStarter(startReview);
  });
  afterEach(() => {
    registerRequestReviewStarter(null);
  });

  it.each(FORKS)('starts nothing for the issue its branch names: %s', async (_label, repo) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const head = { ref: 'feature/pan-123', sha: 'abc', repo };

    for (const [action, extra] of [
      ['opened', { draft: false }],
      ['ready_for_review', { draft: false }],
      ['closed', { state: 'closed', merged: true }],
    ] as const) {
      log.mockClear();
      await handlePullRequest({ action, repository, pull_request: { number: 9, head, ...extra } });
      expect(log).toHaveBeenCalledTimes(1);
    }
    await handlePullRequestReview({ action: 'submitted', repository, pull_request: { number: 9, head }, review: { id: 3, state: 'commented' } });
    await handleCheckSuite({
      action: 'completed', repository,
      check_suite: { status: 'completed', conclusion: 'failure', head_sha: 'abc', pull_requests: [{ number: 9, head }] },
    });
    await handleCheckRun({
      action: 'completed', repository,
      check_run: { name: 'lint', status: 'completed', conclusion: 'failure', head_sha: 'abc', pull_requests: [{ number: 9, head }] },
    });
    log.mockRestore();

    expect(startReview).not.toHaveBeenCalled();
    expect(mockAdopt).not.toHaveBeenCalled();
    expect(mockPostMergeLifecycle).not.toHaveBeenCalled();
    expect(mockRelayCiFailureFeedback).not.toHaveBeenCalled();
    expect(mockMaybeRelayCodeRabbitReview).not.toHaveBeenCalled();
    expect(mockRefreshIssuePullRequestStateNow).not.toHaveBeenCalled();
    expect(mockEnqueueProjectResourceRefresh).not.toHaveBeenCalled();
    expect(mockBumpIssuePrTabCacheGeneration).not.toHaveBeenCalled();
  });

  it('a comment on a fork PR touches no issue', async () => {
    mockRunGh.mockResolvedValue({ stdout: JSON.stringify({ headRefName: 'feature/pan-123', isCrossRepository: true }) });
    await handleIssueComment({ action: 'created', repository, issue: { number: 9, pull_request: {} } });
    expect(mockBumpIssuePrTabCacheGeneration).not.toHaveBeenCalled();
  });

  it.each([
    ['the same id, after a rename', { id: 1, full_name: 'test-owner/old-name' }],
    ['the same name in another case, with no id', { full_name: 'Test-Owner/Test-Repo' }],
    // A project whose tracked repository is itself a fork: GitHub marks the head repository `fork: true`.
    ['a tracked repository that is itself a fork', { id: 1, full_name: 'test-owner/test-repo', fork: true }],
  ])('still starts the review when the head is in the project repository: %s', async (_label, repo) => {
    await handlePullRequest({
      action: 'opened', repository,
      pull_request: { number: 9, head: { ref: 'feature/pan-123', sha: 'abc', repo }, draft: false },
    });
    expect(startReview).toHaveBeenCalledTimes(1);
    expect(startReview.mock.calls[0]).toEqual(['PAN-123', expect.objectContaining({ source: 'webhook' })]);
    expect(reviewEvents).toEqual(['review PAN-123']);
  });

  it('relays CI for an own PR that a check event names by repository id only', async () => {
    await handleCheckSuite({
      action: 'completed', repository,
      check_suite: { status: 'completed', conclusion: 'failure', pull_requests: [{ number: 9, head: { ref: 'feature/pan-123', sha: 'abc', repo: { id: 1 } } }] },
    });
    expect(mockRelayCiFailureFeedback).toHaveBeenCalledTimes(1);
  });
});

describe('handlePullRequest → review pipeline (PAN-3917 W12)', () => {
  const startReview = vi.fn(async () => ({ started: true as const }));

  beforeEach(() => {
    startReview.mockClear();
    startReview.mockResolvedValue({ started: true as const });
    registerRequestReviewStarter(startReview);
  });

  afterEach(() => {
    registerRequestReviewStarter(null);
  });

  it('starts the review pipeline when a PR is opened', async () => {
    await handlePullRequest(makePayload({
      action: 'opened',
      pull_request: { number: 9, head: { ref: 'feature/pan-123', sha: 'abc', repo: OWN_REPO }, draft: false },
    }));

    expect(startReview).toHaveBeenCalledTimes(1);
    expect(startReview.mock.calls[0]![0]).toBe('PAN-123');
  });

  it('starts the review pipeline when a draft PR is readied', async () => {
    await handlePullRequest(makePayload({
      action: 'ready_for_review',
      pull_request: { number: 9, head: { ref: 'feature/pan-123', sha: 'abc', repo: OWN_REPO }, draft: false },
    }));

    expect(startReview).toHaveBeenCalledTimes(1);
  });

  it('does not start review for a draft PR, another action, or a merged PR', async () => {
    await handlePullRequest(makePayload({
      action: 'opened',
      pull_request: { number: 9, head: { ref: 'feature/pan-123', sha: 'abc', repo: OWN_REPO }, draft: true },
    }));
    await handlePullRequest(makePayload({
      action: 'synchronize',
      pull_request: { number: 9, head: { ref: 'feature/pan-123', sha: 'abc', repo: OWN_REPO } },
    }));
    await handlePullRequest(makePayload({
      action: 'opened',
      pull_request: { number: 9, head: { ref: 'feature/pan-123', sha: 'abc', repo: OWN_REPO }, state: 'closed', merged: true },
    }));

    expect(startReview).not.toHaveBeenCalled();
  });

  it('does not start review for a strike or bypass PR — the pipeline reviews feature/<issue>', async () => {
    await handlePullRequest(makePayload({
      action: 'opened',
      pull_request: { number: 9, head: { ref: 'bypass/pan-123', sha: 'abc', repo: OWN_REPO } },
    }));
    await handlePullRequest(makePayload({
      action: 'opened',
      pull_request: { number: 9, head: { ref: 'strike/pan-123', sha: 'abc', repo: OWN_REPO } },
    }));

    expect(startReview).not.toHaveBeenCalled();
  });

  it('does not start review for an untracked repo or a branch with no issue', async () => {
    await handlePullRequest({
      action: 'opened',
      repository: { full_name: 'someone-else/repo' },
      pull_request: { number: 9, head: { ref: 'feature/pan-123', sha: 'abc', repo: { full_name: 'someone-else/repo' } } },
    });
    await handlePullRequest(makePayload({
      action: 'opened',
      pull_request: { number: 9, head: { ref: 'chore/cleanup', sha: 'abc', repo: OWN_REPO } },
    }));

    expect(startReview).not.toHaveBeenCalled();
  });

  describe('a pull request on another branch than feature/<issue> (PAN-7222)', () => {
    const outside = (action: string, extra: Record<string, unknown> = {}, ref = 'feature/pan-7199-part-2', repo: unknown = OWN_REPO) =>
      handlePullRequest(makePayload({ action, pull_request: { number: 7209, head: { ref, sha: 'abc', repo }, ...extra } as never }));
    beforeEach(() => { mockHandleOutsidePr.mockClear(); mockStartNextFollowUp.mockClear(); });

    it.each(['opened', 'reopened', 'ready_for_review'])('is routed when it is %s', async (action) => {
      await outside(action);
      await eventually(() => expect(mockHandleOutsidePr).toHaveBeenCalledWith(
        { repo: 'test-owner/test-repo', number: 7209, branch: 'feature/pan-7199-part-2', headSha: 'abc' }, { startReview },
      ));
    });

    it('is left alone while the tickets are kept apart from the code, where nothing is reviewed yet (PAN-8020)', async () => {
      splitProject.issues_repo = 'test-owner/tickets';
      await outside('opened');
      await new Promise((resolve) => setTimeout(resolve, 20)); // wall-clock-ok: nothing is awaited by the handler
      expect(mockHandleOutsidePr).not.toHaveBeenCalled();
      splitProject.issues_repo = undefined;
    });

    it('is left alone as a draft, from a fork, after a push, and on the pipeline branch', async () => {
      await outside('opened', { draft: true });
      await outside('opened', {}, 'feature/pan-7199-part-2', { full_name: 'someone/fork' });
      await outside('synchronize');
      await outside('opened', {}, 'feature/pan-7199');
      await new Promise((resolve) => setImmediate(resolve));
      expect(mockHandleOutsidePr).not.toHaveBeenCalled();
    });

    it.each(['feature/pan-7199', 'feature/pan-7199-part-2'])('lets the next follow-up start when %s is closed', async (ref) => {
      await outside('closed', { state: 'closed' }, ref);
      await eventually(() => expect(mockStartNextFollowUp).toHaveBeenCalledWith('test-owner/test-repo', 'PAN-7199', ref, { startReview, startOwnPr: expect.any(Function) }));
    });

    it('starts the next one only after the clean-up of a merge, which closes the agents of the issue', async () => {
      let settle!: () => void;
      mockPostMergeLifecycle.mockReturnValueOnce(new Promise<void>((resolve) => { settle = resolve; }));
      await outside('closed', { state: 'closed', merged: true }, 'feature/pan-7199');
      await new Promise((resolve) => setImmediate(resolve));
      expect(mockStartNextFollowUp).not.toHaveBeenCalled();
      settle();
      await eventually(() => expect(mockStartNextFollowUp).toHaveBeenCalledTimes(1));
    });

    it('starts no review of the own pull request while a follow-up is under review', async () => {
      mockOwnPrWaits.mockResolvedValueOnce(true);
      await outside('opened', {}, 'feature/pan-7199');
      expect(startReview).not.toHaveBeenCalled();
    });
  });

  it('a starter that rejects does not fail the webhook', async () => {
    startReview.mockRejectedValue(new Error('dashboard is mid-restart'));

    await expect(handlePullRequest(makePayload({
      action: 'opened',
      pull_request: { number: 9, head: { ref: 'feature/pan-123', sha: 'abc', repo: OWN_REPO } },
    }))).resolves.toBeUndefined();
  });

  it('adopts the PR into a workspace when the starter answers no-workspace (PAN-4605)', async () => {
    startReview.mockResolvedValue({ started: false, reason: 'no-workspace' } as never);

    await handlePullRequest(makePayload({
      action: 'opened',
      pull_request: { number: 9, head: { ref: 'feature/pan-1', sha: 'f00d', repo: OWN_REPO }, draft: false },
    }));

    expect(mockAdopt).toHaveBeenCalledTimes(1);
    expect(mockAdopt).toHaveBeenCalledWith(
      { issueId: 'PAN-1', number: 9, headRef: 'feature/pan-1', headSha: 'f00d', repo: 'test-owner/test-repo' },
      { source: 'webhook', startReview },
    );
  });

  it('does not adopt for any other review-start refusal (PAN-4605)', async () => {
    startReview.mockResolvedValueOnce({ started: false, reason: 'dirty-workspace', error: 'bun.lock' } as never);
    startReview.mockResolvedValueOnce({ started: false, reason: 'already-running' } as never);

    for (let delivery = 0; delivery < 2; delivery += 1) {
      await handlePullRequest(makePayload({
        action: 'opened',
        pull_request: { number: 9, head: { ref: 'feature/pan-1', sha: 'f00d', repo: OWN_REPO } },
      }));
    }

    expect(startReview).toHaveBeenCalledTimes(2);

    expect(mockAdopt).not.toHaveBeenCalled();
  });

  it('an adopter that rejects does not fail the webhook (PAN-4605)', async () => {
    startReview.mockResolvedValue({ started: false, reason: 'no-workspace' } as never);
    mockAdopt.mockRejectedValueOnce(new Error('adoption blew up'));

    await expect(handlePullRequest(makePayload({
      action: 'opened',
      pull_request: { number: 9, head: { ref: 'feature/pan-1', sha: 'f00d', repo: OWN_REPO } },
    }))).resolves.toBeUndefined();
  });

  it('refreshes the issue PR state now on opened and ready_for_review (PAN-4605)', async () => {
    for (const action of ['opened', 'ready_for_review']) {
      await handlePullRequest(makePayload({
        action,
        pull_request: { number: 9, head: { ref: 'feature/pan-1', sha: 'f00d', repo: OWN_REPO } },
      }));
    }

    expect(mockRefreshIssuePullRequestStateNow).toHaveBeenCalledTimes(2);
    expect(mockRefreshIssuePullRequestStateNow).toHaveBeenCalledWith('PAN-1', undefined);
  });

  it('says which event it was, so that nobody asks GitHub for what it brought (PAN-7615)', async () => {
    await handlePullRequest(makePayload({
      action: 'ready_for_review',
      pull_request: { number: 9, updated_at: '2026-12-27T12:00:00Z', head: { ref: 'feature/pan-1', sha: 'f00d', repo: OWN_REPO } },
    }));
    expect(mockRefreshIssuePullRequestStateNow).toHaveBeenCalledWith('PAN-1', { repository: OWN_REPO.full_name, number: 9, updatedAt: '2026-12-27T12:00:00Z' });
  });

  it('no registered starter is not a failure', async () => {
    registerRequestReviewStarter(null);
    expect(getRequestReviewStarter()).toBeNull();

    await expect(handlePullRequest(makePayload({
      action: 'opened',
      pull_request: { number: 9, head: { ref: 'feature/pan-123', sha: 'abc', repo: OWN_REPO } },
    }))).resolves.toBeUndefined();
  });
});

describe('handlePullRequestReview / ReviewComment / ReviewThread', () => {
  it('bumps the PR tab cache and writes nothing back', async () => {
    const pull_request = { number: 9, head: { ref: 'feature/pan-123', sha: 'abc', repo: OWN_REPO } };

    await handlePullRequestReview(makePayload({
      action: 'submitted', pull_request, review: { state: 'changes_requested' },
    }));
    await handlePullRequestReviewComment(makePayload({ pull_request }));
    await handlePullRequestReviewThread(makePayload({
      pull_request, thread: { id: 1, resolved: false },
    }));

    expect(mockBumpIssuePrTabCacheGeneration).toHaveBeenCalledTimes(3);
    expect(mockBumpIssuePrTabCacheGeneration).toHaveBeenCalledWith('PAN-123');
  });

  it('hands a submitted review to the CodeRabbit relay with the issue id (PAN-4773)', async () => {
    const payload = makePayload({
      action: 'submitted',
      pull_request: { number: 9, head: { ref: 'feature/pan-123', sha: 'abc', repo: OWN_REPO } },
      review: { id: 77, state: 'commented', user: { login: 'coderabbitai[bot]' } },
    });

    await handlePullRequestReview(payload);

    expect(mockMaybeRelayCodeRabbitReview).toHaveBeenCalledWith(payload, 'PAN-123');
  });

  it('does not reach the CodeRabbit relay for a branch with no issue id', async () => {
    await handlePullRequestReview(makePayload({
      action: 'submitted',
      pull_request: { number: 9, head: { ref: 'some-branch', sha: 'abc', repo: OWN_REPO } },
      review: { id: 77, state: 'commented', user: { login: 'coderabbitai[bot]' } },
    }));

    expect(mockMaybeRelayCodeRabbitReview).not.toHaveBeenCalled();
  });
});

describe('handleIssueComment', () => {
  it('asks the forge which issue the commented PR belongs to', async () => {
    mockRunGh.mockResolvedValue({ stdout: JSON.stringify({ headRefName: 'feature/pan-123', isCrossRepository: false }) });

    await handleIssueComment(makePayload({
      issue: { number: 9, pull_request: {} },
    }));

    expect(mockRunGh).toHaveBeenCalledExactlyOnceWith(
      ['pr', 'view', '9', '--repo', 'test-owner/test-repo', '--json', 'headRefName,isCrossRepository'],
      { caller: 'review', timeout: 15000 },
    );
    expect(mockBumpIssuePrTabCacheGeneration).toHaveBeenCalledWith('PAN-123');
  });

  it('ignores a comment on a plain issue', async () => {
    await handleIssueComment(makePayload({ issue: { number: 9 } }));

    expect(mockBumpIssuePrTabCacheGeneration).not.toHaveBeenCalled();
  });
});

describe('handleStatus', () => {
  it('relays a failing commit status using the PR identity the forge reports', async () => {
    await handleStatus(makePayload({
      state: 'failure',
      sha: 'feedface',
      context: 'ci/build',
      branches: [{ name: 'feature/pan-123' }],
    }));

    expect(mockGetPrFacts).toHaveBeenCalledWith('PAN-123');
    expect(mockRelayCiFailureFeedback).toHaveBeenCalledWith(expect.objectContaining({
      issueId: 'PAN-123',
      prNumber: 7,
      headSha: 'feedface',
      source: 'status:ci/build',
    }));
  });

  it('never relays an advisory context', async () => {
    await handleStatus(makePayload({
      state: 'failure',
      sha: 'feedface',
      context: 'coderabbitai',
      branches: [{ name: 'feature/pan-123' }],
    }));

    expect(mockBumpIssuePrTabCacheGeneration).toHaveBeenCalledWith('PAN-123');
    expect(mockRelayCiFailureFeedback).not.toHaveBeenCalled();
  });

  it('skips non-feature branches', async () => {
    await handleStatus(makePayload({
      state: 'failure',
      sha: 'feedface',
      branches: [{ name: 'main' }],
    }));

    expect(mockRelayCiFailureFeedback).not.toHaveBeenCalled();
  });

  it('does not relay when the forge has no open PR for the issue', async () => {
    mockGetPrFacts.mockResolvedValue({ open: false, number: null, url: null });

    await handleStatus(makePayload({
      state: 'error',
      sha: 'feedface',
      branches: [{ name: 'feature/pan-123' }],
    }));

    expect(mockRelayCiFailureFeedback).not.toHaveBeenCalled();
  });

  it('records the CI test gate pass for a green Dagger Cloud test status (PAN-4589)', async () => {
    await handleStatus(makePayload({
      state: 'success',
      sha: 'feedface',
      context: 'go-client/test',
      target_url: 'https://dagger.cloud/o/checks/github.com/o/r@feedface?check=go-client/test',
      branches: [{ name: 'feature/pan-1801' }],
    }));

    expect(mockRecordCiTestGatePass).toHaveBeenCalledOnce();
    expect(mockRecordCiTestGatePass).toHaveBeenCalledWith({
      issueId: 'PAN-1801',
      headSha: 'feedface',
      headRef: 'feature/pan-1801',
      source: 'status:go-client/test',
    });
    expect(mockRelayCiFailureFeedback).not.toHaveBeenCalled();
  });

  it('does not record a pass for a green non-test Dagger status (PAN-4589)', async () => {
    await handleStatus(makePayload({
      state: 'success',
      sha: 'feedface',
      context: 'helm/lint',
      target_url: 'https://dagger.cloud/o/checks/github.com/o/r@feedface?check=helm/lint',
      branches: [{ name: 'feature/pan-1801' }],
    }));

    expect(mockRecordCiTestGatePass).not.toHaveBeenCalled();
  });

  it('does not record a pass for a green test-named status whose URL is not Dagger Cloud (PAN-4589)', async () => {
    await handleStatus(makePayload({
      state: 'success',
      sha: 'feedface',
      context: 'go-client/test',
      target_url: 'https://buildkite.com/o/p/builds/1',
      branches: [{ name: 'feature/pan-1801' }],
    }));

    expect(mockRecordCiTestGatePass).not.toHaveBeenCalled();
  });
});

describe('notePullRequestWebhook coalescer calls (PAN-5224)', () => {
  it('handlePullRequest calls notePullRequestWebhook with the issue id and reason (ac1)', async () => {
    await handlePullRequest(makePayload({
      action: 'synchronize',
      pull_request: { number: 9, head: { ref: 'feature/pan-7', sha: 'abc', repo: OWN_REPO } },
    }));

    expect(mockNotePullRequestWebhook).toHaveBeenCalledWith(
      'test-owner/test-repo', ['PAN-7'], 'pull_request:synchronize', 'pr-state',
    );
  });

  it('handleCheckSuite calls it for a successful suite with empty pull_requests on a feature branch, not on the default branch (ac2)', async () => {
    await handleCheckSuite(makePayload({
      check_suite: {
        status: 'completed', conclusion: 'success',
        head_branch: 'feature/pan-7', pull_requests: [],
      },
    }));
    expect(mockNotePullRequestWebhook).toHaveBeenCalledWith(
      'test-owner/test-repo', ['PAN-7'], 'check_suite:completed', 'pr-status',
    );

    mockNotePullRequestWebhook.mockClear();

    await handleCheckSuite(makePayload({
      check_suite: {
        status: 'completed', conclusion: 'success',
        head_branch: 'main', pull_requests: [],
      },
    }));
    expect(mockNotePullRequestWebhook).not.toHaveBeenCalled();
  });

  it('handleCheckRun calls it on created, not on a completed success (ac3)', async () => {
    await handleCheckRun(makePayload({
      action: 'completed',
      check_run: {
        name: 'build', conclusion: 'success',
        pull_requests: [{ number: 5, head: { ref: 'feature/pan-7', sha: 'cafe', repo: OWN_REPO } }],
      },
    }));
    expect(mockNotePullRequestWebhook).not.toHaveBeenCalled();

    await handleCheckRun(makePayload({
      action: 'created',
      check_run: {
        name: 'build',
        pull_requests: [{ number: 5, head: { ref: 'feature/pan-7', sha: 'cafe', repo: OWN_REPO } }],
      },
    }));
    expect(mockNotePullRequestWebhook).toHaveBeenCalledWith(
      'test-owner/test-repo', ['PAN-7'], 'check_run:created', 'pr-status',
    );
  });

  it('handlePullRequestReview and handleStatus call it; an untracked repository never does (ac4)', async () => {
    await handlePullRequestReview(makePayload({
      action: 'submitted',
      pull_request: { number: 9, head: { ref: 'feature/pan-7', sha: 'abc', repo: OWN_REPO } },
      review: { state: 'commented' },
    }));
    expect(mockNotePullRequestWebhook).toHaveBeenCalledWith(
      'test-owner/test-repo', ['PAN-7'], 'pull_request_review:submitted', 'pr-status',
    );

    mockNotePullRequestWebhook.mockClear();

    await handleStatus(makePayload({
      state: 'pending',
      branches: [{ name: 'feature/pan-7' }],
    }));
    expect(mockNotePullRequestWebhook).toHaveBeenCalledWith(
      'test-owner/test-repo', ['PAN-7'], 'status:pending', 'pr-status',
    );

    mockNotePullRequestWebhook.mockClear();

    await handlePullRequest(makePayload({
      repository: { full_name: 'untracked/repo' },
      action: 'synchronize',
      pull_request: { number: 9, head: { ref: 'feature/pan-7', sha: 'abc', repo: OWN_REPO } },
    }));
    expect(mockNotePullRequestWebhook).not.toHaveBeenCalled();
  });

  it('handlePullRequest invalidates the membership open-PR snapshot before enqueueing the resource refresh (ac5)', async () => {
    await handlePullRequest(makePayload({
      action: 'opened',
      pull_request: { number: 9, head: { ref: 'feature/pan-7', sha: 'abc', repo: OWN_REPO } },
    }));

    expect(mockInvalidateOpenPullRequestsSnapshot).toHaveBeenCalledWith('test-owner', 'test-repo');
    const invalidateOrder = mockInvalidateOpenPullRequestsSnapshot.mock.invocationCallOrder[0]!;
    const enqueueOrder = mockEnqueueProjectResourceRefresh.mock.invocationCallOrder[0]!;
    expect(invalidateOrder).toBeLessThan(enqueueOrder);
  });
});

describe('webhook fire filters: no PR and no issue branch never fire the coalescer (PAN-5261)', () => {
  it('handleCheckRun: created on main with empty pull_requests never calls notePullRequestWebhook (ac1)', async () => {
    await handleCheckRun(makePayload({
      action: 'created',
      check_run: {
        id: 1, name: 'build',
        check_suite: { head_branch: 'main' },
        pull_requests: [],
      },
    }));

    expect(mockNotePullRequestWebhook).not.toHaveBeenCalled();
  });

  it('handleCheckRun: created with empty pull_requests on an issue branch calls notePullRequestWebhook with pr-status (ac2)', async () => {
    await handleCheckRun(makePayload({
      action: 'created',
      check_run: {
        id: 1, name: 'build',
        check_suite: { head_branch: 'feature/pan-7' },
        pull_requests: [],
      },
    }));

    expect(mockNotePullRequestWebhook).toHaveBeenCalledWith(
      'test-owner/test-repo', ['PAN-7'], 'check_run:created', 'pr-status',
    );
  });

  it('handleCheckRun: two distinct created check_run events on the same head SHA both reach notePullRequestWebhook (ac3, D-6: no per-SHA dedup)', async () => {
    await handleCheckRun(makePayload({
      action: 'created',
      check_run: {
        id: 1, name: 'build',
        head_sha: 'cafe',
        check_suite: { head_branch: 'feature/pan-7' },
        pull_requests: [],
      },
    }));

    await handleCheckRun(makePayload({
      action: 'created',
      check_run: {
        id: 2, name: 'lint',
        head_sha: 'cafe',
        check_suite: { head_branch: 'feature/pan-7' },
        pull_requests: [],
      },
    }));

    expect(mockNotePullRequestWebhook).toHaveBeenCalledTimes(2);
  });

  it('handleStatus: branches naming only main never calls notePullRequestWebhook, an issue branch among them does (ac4)', async () => {
    await handleStatus(makePayload({
      state: 'pending',
      branches: [{ name: 'main' }],
    }));
    expect(mockNotePullRequestWebhook).not.toHaveBeenCalled();

    await handleStatus(makePayload({
      state: 'pending',
      branches: [{ name: 'main' }, { name: 'feature/pan-7' }],
    }));
    expect(mockNotePullRequestWebhook).toHaveBeenCalledWith(
      'test-owner/test-repo', ['PAN-7'], 'status:pending', 'pr-status',
    );
  });

  it("handlePullRequest passes 'pr-state'; handlePullRequestReview and check_suite completed pass 'pr-status' (ac5)", async () => {
    await handlePullRequest(makePayload({
      action: 'synchronize',
      pull_request: { number: 9, head: { ref: 'feature/pan-7', sha: 'abc', repo: OWN_REPO } },
    }));
    expect(mockNotePullRequestWebhook).toHaveBeenCalledWith(
      'test-owner/test-repo', ['PAN-7'], 'pull_request:synchronize', 'pr-state',
    );

    mockNotePullRequestWebhook.mockClear();

    await handlePullRequestReview(makePayload({
      action: 'submitted',
      pull_request: { number: 9, head: { ref: 'feature/pan-7', sha: 'abc', repo: OWN_REPO } },
      review: { state: 'commented' },
    }));
    expect(mockNotePullRequestWebhook).toHaveBeenCalledWith(
      'test-owner/test-repo', ['PAN-7'], 'pull_request_review:submitted', 'pr-status',
    );

    mockNotePullRequestWebhook.mockClear();

    await handleCheckSuite(makePayload({
      action: 'completed',
      check_suite: {
        status: 'completed', conclusion: 'success',
        head_branch: 'feature/pan-7', pull_requests: [],
      },
    }));
    expect(mockNotePullRequestWebhook).toHaveBeenCalledWith(
      'test-owner/test-repo', ['PAN-7'], 'check_suite:completed', 'pr-status',
    );
  });
});

describe("events on another dashboard's project (PAN-7850)", () => {
  const startReview = vi.fn(async () => ({ started: false as const, reason: 'no-workspace' as const }));
  let restore: () => void;
  beforeEach(() => {
    vi.clearAllMocks();
    registerRequestReviewStarter(startReview);
    restore = usersHomeInUse();
  });
  afterEach(() => {
    restore();
    registerRequestReviewStarter(null);
  });

  it('starts no review, adopts nothing, tells no pull request, and cleans up nothing after a merge', async () => {
    const head = (ref: string) => ({ ref, sha: 'abc', repo: OWN_REPO });
    await handlePullRequest(makePayload({ action: 'opened', pull_request: { number: 9, head: head('feature/pan-123'), draft: false } }));
    await handlePullRequest(makePayload({ action: 'opened', pull_request: { number: 10, head: head('feature/pan-123-part-2'), draft: false } }));
    await handlePullRequest(makePayload({ action: 'closed', pull_request: { number: 9, head: head('feature/pan-123'), state: 'closed', merged: true } }));
    await handlePullRequest(makePayload({ action: 'closed', pull_request: { number: 10, head: head('feature/pan-123-part-2'), state: 'closed', merged: true } }));
    await new Promise((resolve) => { setImmediate(resolve); });

    for (const act of [startReview, mockAdopt, mockOwnPrWaits, mockHandleOutsidePr, mockStartNextFollowUp, mockPostMergeLifecycle]) expect(act).not.toHaveBeenCalled();
    // What this dashboard shows is still refreshed.
    expect(mockBumpIssuePrTabCacheGeneration).toHaveBeenCalledWith('PAN-123');
    expect(mockRefreshIssuePullRequestStateNow).toHaveBeenCalled();
  });

  it('relays no CI failure and no review remark', async () => {
    const pr = { number: 9, head: { ref: 'feature/pan-123', sha: 'abc', repo: OWN_REPO } };
    await handleCheckSuite(makePayload({ action: 'completed', check_suite: { conclusion: 'failure', head_sha: 'abc', pull_requests: [pr] } }));
    await handleCheckRun(makePayload({ action: 'completed', check_run: { name: 'test', conclusion: 'failure', head_sha: 'abc', pull_requests: [pr] } }));
    await handleStatus(makePayload({ state: 'failure', sha: 'abc', context: 'ci/build', branches: [{ name: 'feature/pan-123' }] }));
    await handlePullRequestReview(makePayload({ action: 'submitted', pull_request: pr, review: { id: 1, state: 'commented' } }));

    expect(mockRelayCiFailureFeedback).not.toHaveBeenCalled();
    expect(mockMaybeRelayCodeRabbitReview).not.toHaveBeenCalled();
  });
});
