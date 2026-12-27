/**
 * PAN-7501: the entry points of the work open its event. The stubbed readers say which event is around them. The routes,
 * the `pan close` command and the webhook of a pull request have this check in their own tests.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const worker = vi.hoisted(() => ({ run: null as null | (() => unknown) }));
vi.mock('../../cloister/verification-runner.js', async (original) => ({ ...(await original<object>()), runVerificationForIssueInProcess: async () => worker.run?.() }));
vi.mock('../../cloister/factory-verification.js', async (original) => ({ ...(await original<object>()), runAcceptanceAfterVerification: async () => {} }));
vi.mock('../local-door-client.js', async (original) => ({ ...(await original<object>()), useLocalGitHubDoor: () => async () => {} }));

const github = vi.hoisted(() => ({ sees: (_what: string): void => {} }));
vi.mock('../../github-app.js', async (original) => ({ ...(await original<object>()), getIssueState: async () => { github.sees('state'); return { state: 'closed' }; } }));
vi.mock('../../github-app-installations.js', async (original) => ({ ...(await original<object>()), appCoversRepo: async () => true }));
vi.mock('../run-gh.js', async (original) => ({ ...(await original<object>()), runGh: async (args: string[]) => {
  github.sees(args.slice(0, 2).join(' '));
  return { stdout: JSON.stringify([{ number: 7, isCrossRepository: false, mergedAt: null }]) };
} }));
vi.mock('../../tracker-utils.js', async (original) => ({
  ...(await original<object>()), resolveGitHubIssue: () => ({ isGitHub: true, owner: 'o', repo: 'r', number: 1 }), resolveTrackerType: () => 'github',
  resolveGitHubPullRequestRepo: () => ({ owner: 'o', repo: 'r' }),
}));

const { currentGitHubEvent } = await import('../event.js');
const { currentNetworkLane } = await import('../../network/network-call.js');
const { decisionAnswer, decisionRead } = await import('../../github-state/decision-read.js');
const { askTracker } = await import('../../cloister/closed-issue-stop.js');
const { confirmClosedForRemoval } = await import('../../cloister/issue-closed.js');
const { closeIssuePullRequest, reopenIssuePullRequest } = await import('../../overdeck/issue-transitions.js');
const { withReviewLifecycleGuard } = await import('../../review-lifecycle-guard.js');
const { relayCodeRabbitReview } = await import('../../cloister/coderabbit-feedback.js');
const { releaseHeldCodeRabbitReviews } = await import('../../cloister/coderabbit-held-release.js');
const { relayCiFailureFeedback } = await import('../../cloister/ci-failure-feedback.js');
const { __resetAutoCloseOutPatrolForTests, autoCloseOutVerifiedIssues } = await import('../../cloister/auto-close-out-patrol.js');

let seen: string[];
/** A reader that notes the event around it, and then answers. */
const note = <T>(name: string, answer: T) => vi.fn(async (): Promise<T> => {
  const event = currentGitHubEvent();
  seen.push(`${name}: ${event ? `${event.kind} ${event.subject}` : 'none'}`);
  return answer;
});
let dir: string;

beforeEach(() => {
  seen = [];
  dir = mkdtempSync(join(tmpdir(), 'events-open-'));
  for (const method of ['log', 'warn'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('the entry points of the work (PAN-7501)', () => {
  it('a review: every start, stop and resume', async () => {
    await withReviewLifecycleGuard('pan-1', async () => {
      await note('start', null)();
      await withReviewLifecycleGuard('pan-1', note('resume inside', null));
    });
    expect(seen).toEqual(['start: review PAN-1', 'resume inside: review PAN-1']);
  });

  it('review remarks: their relay, and the release of held ones', async () => {
    const event = { issueId: 'pan-1', repo: 'o/r', prNumber: 5, reviewId: 9, headRef: 'feature/pan-1' };
    await relayCodeRabbitReview(event, { workspacePathFor: () => dir, fetchThreads: note('threads', []), log: () => {} } as never);
    const held = { at: '2026-12-26T20:00:00Z', type: 'feedback.held', issueId: 'PAN-1', source: 'x', data: { kind: 'coderabbit', dedupKey: 'k', repo: 'o/r', prNumber: 5, reviewId: 9, reviewUrl: '', threads: [{ id: 1, title: 't' }] } };
    await releaseHeldCodeRabbitReviews('pan-1', dir, {}, { readJournal: () => [held] as never, approvedAtHead: note('approval', undefined), log: () => {} } as never);
    expect(seen).toEqual(['threads: review-remarks PAN-1', 'approval: review-remarks PAN-1']);
  });

  it('a verification in its own process', async () => {
    worker.run = note('gates', { outcome: 'passed' });
    const argv = process.argv;
    process.argv = ['node', 'verification-worker', JSON.stringify({ issueId: 'PAN-1', workspacePath: dir, workspaceInfo: {}, logPrefix: '', options: {}, runId: 'r', resultPath: join(dir, 'result.json') })];
    try {
      await import('../../cloister/verification-worker.js');
    } finally {
      process.argv = argv;
    }
    expect(seen).toEqual(['gates: verification PAN-1']);
    expect(JSON.parse(readFileSync(join(dir, 'result.json'), 'utf-8'))).toEqual({ outcome: 'passed' });
  });

  it('a live read before an act: the work that its caller names, in the lane of a person who waits (PAN-7520)', async () => {
    const live = (answer: boolean) => async () => { seen.push(`${currentGitHubEvent()?.kind} ${currentGitHubEvent()?.subject} ${currentNetworkLane()}`); return answer; };
    await decisionRead({ kind: 'blocker', subject: 'PAN-1' }, live(true));
    await decisionAnswer({ kind: 'strike', subject: 'PAN-2' }, live(true), () => false);
    expect(seen).toEqual(['blocker PAN-1 foreground', 'strike PAN-2 foreground']);
  });

  it('a clean-up and the pull request of a cancelled or reopened issue (PAN-7520)', async () => {
    github.sees = (what) => { seen.push(`${what}: ${currentGitHubEvent()?.kind} ${currentGitHubEvent()?.subject}${what === 'state' ? ` ${currentNetworkLane()}` : ''}`); };
    expect(await askTracker('pan-1')).toBe('closed');
    expect(await confirmClosedForRemoval('pan-1')).toBeNull();
    await closeIssuePullRequest('pan-1');
    await reopenIssuePullRequest('pan-1');
    expect(seen).toEqual([
      'state: clean-up PAN-1 foreground', 'state: clean-up PAN-1 foreground',
      'pr list: issue-write PAN-1', 'pr close: issue-write PAN-1', 'pr list: issue-write PAN-1', 'pr reopen: issue-write PAN-1',
    ]);
  });

  it('the patrol of the close-out: a look first, and from the holds on the work on one issue', async () => {
    __resetAutoCloseOutPatrolForTests();
    const merge = { mergedAt: '2026-12-26T10:00:00Z' };
    await autoCloseOutVerifiedIssues(Date.parse('2026-12-26T20:00:00Z'), {
      readSettings: async () => ({ auto: true, delayMinutes: 60 }), listCandidates: note('list', [{ issueId: 'PAN-1', labels: ['verifying-on-main'] }]), issuePause: () => 'unpaused',
      readMerge: note('merge', merge), resolveContext: (issueId: string) => ({ issueId, projectPath: '/x', github: { owner: 'o', repo: 'r', number: 1 } }), workspacePath: () => null, checkDeploy: note('deploy', null),
      readHolds: note('holds', []), writeRefusal: note('refusal', null), readOpenLabels: note('labels', ['verifying-on-main']),
      runCloseOut: note('close', { workflow: 'close-out', issueId: 'PAN-1', success: true, steps: [], duration: 1 }), noteOutlook: () => {}, notifyClosed: async () => {}, announce: async () => 'posted',
    } as never);
    expect(seen).toEqual(['list: none', 'merge: none', 'holds: close-out PAN-1', 'merge: close-out PAN-1', 'refusal: close-out PAN-1', 'labels: close-out PAN-1', 'close: close-out PAN-1']);
  });
});
