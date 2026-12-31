/**
 * PAN-6816: a webhook for a polyrepo member repo drops that member's cached PR
 * listing. The handler, the coalescer and the listing cache are real here: the
 * member's GitHub name is in no config, so each of them used to drop the event.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = '/repos/botland';
const GAME = `${ROOT}/bot-land`;
const ANDROID = `${ROOT}/botland-android-app`;

const mocks = vi.hoisted(() => ({
  runGh: vi.fn(),
  scheduleDerivedStateRefreshForIssues: vi.fn(),
  postMergeLifecycle: vi.fn(async () => undefined),
  relayCiFailureFeedback: vi.fn(async () => ({ agentMessageSent: false })),
  startReview: vi.fn(),
  origins: {} as Record<string, string>,
  project: {
    key: 'botland',
    config: {
      name: 'botland',
      path: '/repos/botland',
      github_repo: 'eltmon/bot-land',
      workspace: {
        type: 'polyrepo',
        repos: [
          { name: 'bot-land', path: 'bot-land' },
          { name: 'botland-android-app', path: 'botland-android-app' },
        ],
      },
    },
  },
}));

vi.mock('../../../src/lib/github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/projects.js')>()),
  findProjectByPath: () => mocks.project.config,
  getProjectSync: () => mocks.project.config,
  listProjectsSync: () => [mocks.project],
  listProjectsAsync: async () => [mocks.project],
  resolveProjectFromIssueSync: () => ({ projectKey: 'botland', projectPath: '/repos/botland' }),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  function execFile(): void {
    throw new Error('execFile callback form is not used in polyrepo-member-webhook tests');
  }
  (execFile as unknown as Record<symbol, unknown>)[Symbol.for('nodejs.util.promisify.custom')] =
    async (_file: string, args: string[], options: { cwd: string }) => ({
      stdout: args.includes('get-url') ? `${mocks.origins[options.cwd]}\n` : 'origin\n',
      stderr: '',
    });
  return { ...actual, execFile };
});
vi.mock('../../../src/dashboard/server/services/tracker-config.js', () => ({
  getGitHubConfig: () => ({ token: 't', repos: [{ owner: 'eltmon', repo: 'bot-land' }] }),
  webhookRepositoryRole: (name?: string) => ({ code: name?.toLowerCase() === 'eltmon/bot-land', tickets: name?.toLowerCase() === 'eltmon/bot-land' }),
}));
vi.mock('../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ scheduleDerivedStateRefreshForIssues: mocks.scheduleDerivedStateRefreshForIssues }),
}));
vi.mock('../../../src/dashboard/server/services/system-health-service.js', () => ({
  isWebhookRelayRunningInLastSample: () => true,
}));
vi.mock('../../../src/dashboard/server/services/pr-tab-cache.js', () => ({ bumpIssuePrTabCacheGeneration: vi.fn() }));
vi.mock('../../../src/lib/cloister/ci-failure-feedback.js', () => ({
  relayCiFailureFeedback: mocks.relayCiFailureFeedback,
  recordCiTestGatePass: vi.fn(),
}));
vi.mock('../../../src/lib/cloister/pr-facts.js', () => ({ getPrFacts: vi.fn() }));
vi.mock('../../../src/lib/cloister/merge-agent.js', () => ({ postMergeLifecycle: mocks.postMergeLifecycle }));
vi.mock('../../../src/lib/cloister/request-review-pipeline.js', () => ({ getRequestReviewStarter: () => mocks.startReview }));

import { handleCheckSuite, handlePullRequest } from '../../../src/lib/webhook-handlers.js';
import { invalidateRepoPullRequests, readOpenRepoPullRequests } from '../../../src/lib/overdeck/pr-listing.js';
import { setWebhookHealthProvider } from '../../../src/lib/overdeck/pr-freshness.js';
import { resetPrWebhookCoalescerForTests } from '../../../src/dashboard/server/services/pr-webhook-freshness.js';

const OPENED = [{ number: 4, state: 'OPEN', mergeable: 'MERGEABLE', headRefName: 'feature/bot-9', isCrossRepository: false }];

function pullRequest(repo: string, overrides: Record<string, unknown> = {}) {
  return {
    action: 'opened',
    repository: { full_name: repo },
    pull_request: { number: 4, head: { ref: 'feature/bot-9', sha: 'abc', repo: { full_name: repo } }, state: 'open', draft: false },
    ...overrides,
  };
}

describe('polyrepo member webhooks (PAN-6816)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    resetPrWebhookCoalescerForTests();
    setWebhookHealthProvider(() => true);
    mocks.origins[GAME] = 'git@github.com:eltmon/bot-land.git';
    mocks.origins[ANDROID] = 'git@github.com:eltmon/botland-android-app.git';
    mocks.runGh.mockResolvedValue({ stdout: '[]' });
    invalidateRepoPullRequests(GAME);
    invalidateRepoPullRequests(ANDROID);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    resetPrWebhookCoalescerForTests();
    setWebhookHealthProvider(() => false);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([
    ['the repo the project config names', 'eltmon/bot-land', GAME, ANDROID],
    ['a member repo no config names', 'Eltmon/BotLand-Android-App', ANDROID, GAME],
  ])('a PR opened in %s shows at once, and the other member is not re-read', async (_name, repo, member, other) => {
    await expect(readOpenRepoPullRequests(member)).resolves.toEqual([]);
    await expect(readOpenRepoPullRequests(other)).resolves.toEqual([]);
    mocks.runGh.mockClear().mockResolvedValue({ stdout: JSON.stringify(OPENED) });

    await handlePullRequest(pullRequest(repo, { action: 'synchronize' }));
    await vi.advanceTimersByTimeAsync(0);

    await expect(readOpenRepoPullRequests(member)).resolves.toEqual(OPENED);
    await expect(readOpenRepoPullRequests(other)).resolves.toEqual([]);
    expect(mocks.runGh).toHaveBeenCalledTimes(1);
  });

  it('refreshes the derived state only after the member listing was dropped', async () => {
    await readOpenRepoPullRequests(ANDROID);
    mocks.runGh.mockClear().mockResolvedValue({ stdout: JSON.stringify(OPENED) });
    let seen: unknown;
    mocks.scheduleDerivedStateRefreshForIssues.mockImplementation(() => { seen = readOpenRepoPullRequests(ANDROID); });

    await handlePullRequest(pullRequest('eltmon/botland-android-app'));
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.scheduleDerivedStateRefreshForIssues).toHaveBeenCalledWith([{ identifier: 'BOT-9' }]);
    await expect(seen).resolves.toEqual(OPENED);
  });

  it("an unnamed member's events never start a review, run post-merge or relay CI feedback", async () => {
    const repository = { full_name: 'eltmon/botland-android-app' };
    await handlePullRequest(pullRequest(repository.full_name));
    await handlePullRequest(pullRequest(repository.full_name, {
      action: 'closed',
      pull_request: { number: 4, head: { ref: 'feature/bot-9', sha: 'abc' }, state: 'closed', merged: true },
    }));
    await handleCheckSuite({
      action: 'completed',
      repository,
      check_suite: { id: 1, conclusion: 'failure', head_sha: 'abc', pull_requests: [{ number: 4, head: { ref: 'feature/bot-9', sha: 'abc' } }] },
    });

    expect(mocks.startReview).not.toHaveBeenCalled();
    expect(mocks.postMergeLifecycle).not.toHaveBeenCalled();
    expect(mocks.relayCiFailureFeedback).not.toHaveBeenCalled();
  });
});
