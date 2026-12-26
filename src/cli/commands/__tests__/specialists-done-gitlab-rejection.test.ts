/**
 * PAN-5819: a blocked review verdict on a GitLab MR that an earlier round
 * approved. GitLab keeps that approval across pushes, so a note alone left the
 * MR reading as approved, the rejection never became visible, and the work
 * agent was never told. The verdict now revokes the approval, which is what
 * makes the forge report the rejection. These run the real `postReviewVerdict`
 * against a fake `glab` whose revoke clears the approval the forge reads back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';

import { _resetGitLabGateForTests, gitLabCall } from '../../../lib/gitlab-quota/gate.js';

const MR = 'https://gitlab.com/eltmon/mind-your-now-frontend/-/merge_requests/112';
const RUN_ID = 'agent-min-1161-review-4e44c3ea';

const mocks = vi.hoisted(() => ({
  forge: { approved: true, revokeFails: false },
  runGlab: vi.fn(),
  discoverArtifact: vi.fn(),
  commentOnArtifact: vi.fn(),
  getPrFacts: vi.fn(),
  readMemberMrFacts: vi.fn(),
  resolveReviewArtifactTargets: vi.fn(),
  deliverReviewVerdictFeedback: vi.fn(),
  appendPipelineEntry: vi.fn(),
  emitActivityEntry: vi.fn(),
  emitActivityEntryOncePortable: vi.fn(),
  recordVerdictThroughRoute: vi.fn(),
}));

vi.mock('../../../lib/cloister/pr-review-verdict.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/cloister/pr-review-verdict.js')>();
  return {
    ...actual,
    postReviewVerdict: (input: Parameters<typeof actual.postReviewVerdict>[0]) =>
      actual.postReviewVerdict(input, { runGlab: mocks.runGlab }),
  };
});
vi.mock('../../../lib/cloister/review-verdict-record-client.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../lib/cloister/review-verdict-record-client.js')>(),
  recordVerdictThroughRoute: mocks.recordVerdictThroughRoute,
}));
vi.mock('../../../lib/cloister/review-artifact-targets.js', () => ({
  resolveReviewArtifactTargets: mocks.resolveReviewArtifactTargets,
  readMemberMrFacts: mocks.readMemberMrFacts,
}));
vi.mock('../../../lib/forge.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../lib/forge.js')>(),
  discoverArtifact: mocks.discoverArtifact,
  commentOnArtifact: mocks.commentOnArtifact,
}));
vi.mock('../../../lib/cloister/pr-facts.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../lib/cloister/pr-facts.js')>(),
  getPrFacts: mocks.getPrFacts,
  resetPrFactsCache: vi.fn(),
  forgeApprovalAtHead: vi.fn(async () => undefined),
}));
vi.mock('../../../lib/cloister/review-verdict-feedback.js', () => ({
  deliverReviewVerdictFeedback: mocks.deliverReviewVerdictFeedback,
}));
vi.mock('../../../lib/cloister/coderabbit-held-release.js', () => ({
  releaseHeldCodeRabbitReviews: vi.fn(async () => undefined),
}));
vi.mock('../../../lib/cloister/verdict-caller.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../lib/cloister/verdict-caller.js')>(),
  readAncestorAgentIds: () => [],
}));
vi.mock('../../../lib/agents/agent-state-read.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../lib/agents/agent-state-read.js')>(),
  getAgentState: vi.fn(() => null),
  listAgentStatesSync: vi.fn(() => []),
}));
vi.mock('../../../dashboard/server/services/pr-tab-cache.js', () => ({ bumpIssuePrTabCacheGeneration: vi.fn() }));
vi.mock('../../../lib/cloister/pipeline-journal.js', () => ({ appendPipelineEntry: mocks.appendPipelineEntry }));
vi.mock('../../../lib/overdeck/issue-projects.js', () => ({
  getReviewWorkspacePath: vi.fn(() => '/projects/myn/workspaces/feature-min-1161'),
}));
vi.mock('../../../lib/activity-logger.js', () => ({
  emitActivityEntry: mocks.emitActivityEntry,
  emitActivityEntryOncePortable: mocks.emitActivityEntryOncePortable,
}));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: vi.fn(() => true),
}));

/** The MR as GitLab reports it now: approved until this identity revokes it. */
function mrFacts() {
  return {
    issueId: 'MIN-1161', forge: 'gitlab', url: MR, number: 112, exists: true, open: true,
    merged: false, closed: false, approved: mocks.forge.approved, changesRequested: false,
    headSha: '4e44c3ea'.padEnd(40, '0'),
  };
}

const target = { repoKey: 'fe', forge: 'gitlab', cwd: '/projects/myn/frontend', sourceBranch: 'feature/min-1161' };

async function recordBlocked() {
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const { doneCommand } = await import('../specialists/done.js');
  await doneCommand('review', 'min-1161', { status: 'blocked', notes: 'the migration drops a column', runId: RUN_ID });
  return { warn: vi.mocked(console.warn).mock.calls.map((c) => String(c[0])).join('\n') };
}

const glabVerbs = () => mocks.runGlab.mock.calls.map((c) => (c[0] as string[])[1]);
const undelivered = () =>
  mocks.appendPipelineEntry.mock.calls.map((c) => c[1]).filter((e) => e.type === 'feedback.undelivered');

describe.each([
  ['a single-repo GitLab MR', false],
  ['a polyrepo GitLab member MR', true],
] as const)('specialists done review blocked on %s approved in an earlier round (PAN-5819)', (_name, polyrepo) => {
  beforeEach(async () => {
    await _resetGitLabGateForTests();
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('OVERDECK_AGENT_ID', 'agent-min-1161-review');
    vi.stubEnv('OVERDECK_ISSUE_ID', '');
    vi.stubEnv('OVERDECK_SESSION_TYPE', '');
    mocks.forge.approved = true;
    mocks.forge.revokeFails = false;
    mocks.runGlab.mockImplementation(async (args: string[]) => {
      if (args[1] !== 'revoke') return;
      if (mocks.forge.revokeFails) throw new Error('glab: 404 Not Found');
      mocks.forge.approved = false;
    });
    mocks.resolveReviewArtifactTargets.mockResolvedValue({ polyrepo, targets: [target] });
    mocks.discoverArtifact.mockReturnValue(Effect.succeed({ forge: 'gitlab', url: MR, created: false }));
    mocks.commentOnArtifact.mockReturnValue(Effect.succeed(undefined));
    mocks.getPrFacts.mockImplementation(async () => mrFacts());
    mocks.readMemberMrFacts.mockImplementation(async () => mrFacts());
    mocks.recordVerdictThroughRoute.mockResolvedValue({ rejectionRecorded: true });
    mocks.deliverReviewVerdictFeedback.mockResolvedValue({ prCommentPosted: false, agentMessageSent: true });
    mocks.emitActivityEntryOncePortable.mockResolvedValue('appended');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('revokes the approval with the note and drives the work agent', async () => {
    const { warn } = await recordBlocked();

    expect(glabVerbs()).toEqual(['note', 'revoke']);
    expect(mocks.deliverReviewVerdictFeedback).toHaveBeenCalledWith(expect.objectContaining({
      issueId: 'MIN-1161', verdict: 'blocked', prUrl: MR, runId: RUN_ID,
    }));
    expect(warn).not.toContain('does not report the rejection');
    expect(undelivered()).toEqual([]);
  });

  it('surfaces a needs-you item, and promises no re-run, when the approval cannot be revoked', async () => {
    mocks.forge.revokeFails = true;

    const { warn } = await recordBlocked();

    expect(mocks.deliverReviewVerdictFeedback).not.toHaveBeenCalled();
    expect(warn).toContain('does not report the rejection');
    expect(warn).not.toMatch(/re-run/i);
    expect(undelivered()).toEqual([expect.objectContaining({
      data: expect.objectContaining({ kind: 'review', reason: expect.stringContaining('could not revoke still stands') }),
    })]);
    // The reviewer's CLI has no activity store, so the needs-you item goes over HTTP.
    expect(mocks.emitActivityEntryOncePortable).toHaveBeenCalledWith(expect.objectContaining({
      audience: 'feed',
      needsYou: true,
      id: `review-rejection-not-visible:MIN-1161:${RUN_ID}`,
      issueId: 'MIN-1161',
      level: 'warn',
      message: expect.stringContaining(`MIN-1161 needs you: the blocked review verdict is on ${MR}`),
    }));
    expect(mocks.emitActivityEntryOncePortable.mock.calls[0][0].message).toContain('revoke it, then forward the review');
  });

  /** PAN-5824: the MR read through the gate. A refusal becomes `facts.error`: on no MR for the issue's listing, on the MR for a member's view. */
  function limitedFacts(refused: (read: number) => boolean) {
    let reads = 0;
    const reader = (onRefusal: object) => async () => {
      try {
        return await gitLabCall({ op: 'mr view' }, async () => {
          reads += 1;
          if (refused(reads)) throw Object.assign(new Error('Command failed: glab mr view'), { stderr: 'glab: HTTP 429' });
          return mrFacts();
        });
      } catch (cause) {
        return { ...mrFacts(), ...onRefusal, error: `GitLab MR read failed: ${(cause as Error).message}` };
      }
    };
    mocks.getPrFacts.mockImplementation(reader({ forge: null, url: null, number: null, exists: false, open: false, approved: false, headSha: null }));
    mocks.readMemberMrFacts.mockImplementation(reader({}));
    return { count: () => reads };
  }

  /** Record the blocked verdict under fake time, and let `ms` pass. */
  async function recordBlockedOver(ms: number) {
    await import('../specialists/done.js');
    vi.useFakeTimers();
    const result = recordBlocked();
    await vi.advanceTimersByTimeAsync(ms);
    return result;
  }

  // The caller's own guard read goes through getPrFacts on both shapes, so a polyrepo reads once more before its post.
  const readsBeforePost = polyrepo ? 2 : 1;

  it.each([
    ['before the post', readsBeforePost],
    ['on the read-back', readsBeforePost + 1],
  ])('waits out a rate limit %s, then tells the work agent (PAN-5824)', async (_when, refusedRead) => {
    const facts = limitedFacts((read) => read === refusedRead);

    await recordBlockedOver(60_000);

    expect(facts.count()).toBe(readsBeforePost + 2);
    expect(glabVerbs()).toEqual(['note', 'revoke']);
    expect(mocks.deliverReviewVerdictFeedback).toHaveBeenCalledTimes(1);
    expect(undelivered()).toEqual([]);
  });

  it('says the forge could not be read, not that the rejection is missing, when the limit outlasts the wait (PAN-5824)', async () => {
    limitedFacts((read) => read > readsBeforePost);

    const { warn } = await recordBlockedOver(180_000);

    expect(glabVerbs()).toEqual(['note', 'revoke']);
    expect(mocks.deliverReviewVerdictFeedback).not.toHaveBeenCalled();
    expect(warn).not.toContain('does not report the rejection');
    expect(undelivered()).toEqual([expect.objectContaining({
      data: expect.objectContaining({ reason: expect.stringContaining('could not be read back (GitLab MR read failed') }),
    })]);
  });

  it.each(['test', 'uat'] as const)('waits out a rate limit on a %s verdict note (PAN-5824)', async (role) => {
    const post = vi.fn(async () => undefined);
    post.mockRejectedValueOnce(Object.assign(new Error('Command failed: glab mr note'), { stderr: 'glab: HTTP 429' }));
    mocks.commentOnArtifact.mockReturnValue(Effect.promise(() => gitLabCall({ op: 'mr note' }, post)));
    const { doneCommand } = await import('../specialists/done.js');
    vi.useFakeTimers();

    const result = doneCommand(role, 'min-1161', { status: 'passed', testedSha: '4e44c3ea' });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(post).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await result;

    expect(post).toHaveBeenCalledTimes(2);
  });
});
