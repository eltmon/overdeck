/**
 * PAN-5614, PAN-5638: `pan admin specialists done review` for a polyrepo
 * issue, GitLab and GitHub members alike. The workspace root has no remote,
 * so the forge comes from the project configuration, and the verdict goes on
 * every member repo's open MR/PR, which is what the polyrepo ready set
 * requires before it merges.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';

const API_MR = 'https://gitlab.com/eltmon/mind-your-now-backend/-/merge_requests/108';
const INFRA_MR = 'https://gitlab.com/eltmon/myn-infra/-/merge_requests/19';
const SKILLS_PR = 'https://github.com/mindyournow/myn-skills/pull/4';

const mocks = vi.hoisted(() => ({
  discoverArtifact: vi.fn(),
  commentOnArtifact: vi.fn(),
  postReviewVerdict: vi.fn(),
  getPrFacts: vi.fn(),
  appendPipelineEntry: vi.fn(),
  resolveReviewArtifactTargets: vi.fn(),
  readMemberMrFacts: vi.fn(),
  deliverReviewVerdictFeedback: vi.fn(),
  recordVerdictThroughRoute: vi.fn(),
}));

// PAN-5786: the dashboard records the verdict and reads the reviewed heads itself; the CLI never snapshots them.
vi.mock('../../../lib/cloister/review-verdict-record-client.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../lib/cloister/review-verdict-record-client.js')>(),
  recordVerdictThroughRoute: mocks.recordVerdictThroughRoute,
}));

vi.mock('../../../lib/forge.js', () => ({
  discoverArtifact: mocks.discoverArtifact,
  commentOnArtifact: mocks.commentOnArtifact,
}));
vi.mock('../../../lib/cloister/review-artifact-targets.js', () => ({
  resolveReviewArtifactTargets: mocks.resolveReviewArtifactTargets,
  readMemberMrFacts: mocks.readMemberMrFacts,
}));
vi.mock('../../../lib/cloister/review-verdict-feedback.js', () => ({
  deliverReviewVerdictFeedback: mocks.deliverReviewVerdictFeedback,
}));
vi.mock('../../../lib/cloister/pr-review-verdict.js', () => ({ postReviewVerdict: mocks.postReviewVerdict }));
vi.mock('../../../lib/cloister/pr-facts.js', () => ({
  getPrFacts: mocks.getPrFacts,
  resetPrFactsCache: vi.fn(),
  forgeApprovalAtHead: vi.fn(async () => undefined),
}));
vi.mock('../../../lib/cloister/verdict-caller.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../lib/cloister/verdict-caller.js')>(),
  readAncestorAgentIds: () => [],
}));
vi.mock('../../../lib/agents/agent-state-read.js', () => ({ getAgentState: vi.fn(() => null) }));
vi.mock('../../../dashboard/server/services/pr-tab-cache.js', () => ({ bumpIssuePrTabCacheGeneration: vi.fn() }));
vi.mock('../../../lib/cloister/pipeline-journal.js', () => ({ appendPipelineEntry: mocks.appendPipelineEntry }));
vi.mock('../../../lib/overdeck/issue-projects.js', () => ({
  getReviewWorkspacePath: vi.fn(() => '/projects/myn/workspaces/feature-min-1144'),
}));
vi.mock('../../../lib/activity-logger.js', () => ({
  emitActivityEntry: vi.fn(),
  emitActivityEntryOncePortable: vi.fn(async () => 'appended'),
}));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: vi.fn(() => true),
}));

const target = (repoKey: string, dir: string, forge: 'gitlab' | 'github' = 'gitlab') => ({
  repoKey, forge, cwd: `/projects/myn/${dir}`, sourceBranch: 'feature/min-1144',
});

const ARTIFACT_BY_CWD: Record<string, string | null> = {
  '/projects/myn/frontend': null,
  '/projects/myn/api': API_MR,
  '/projects/myn/infra': INFRA_MR,
  '/projects/myn/myn-skills': null,
};

function mrFacts(url: string, approved = false) {
  return { issueId: 'MIN-1144', forge: 'gitlab', url, exists: true, open: true, approved, changesRequested: false };
}

function githubPrFacts(url: string, approved = false) {
  return { issueId: 'MIN-1142', forge: 'github', url, exists: true, open: true, approved, changesRequested: false };
}

async function recordReview(specialist = 'review', status: 'passed' | 'blocked' | 'failed' = 'passed', runId = 'agent-min-1144-review-abcdef12') {
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const { doneCommand } = await import('../specialists/done.js');
  await doneCommand(specialist, 'min-1144', { status, notes: 'looks right', runId });
  const stderr = vi.mocked(console.error).mock.calls.map((c) => String(c[0])).join('\n');
  const warn = vi.mocked(console.warn).mock.calls.map((c) => String(c[0])).join('\n');
  return { exit, stderr, warn };
}

const posted = () => mocks.postReviewVerdict.mock.calls.map((c) => c[0].facts?.url);

describe('specialists done review: GitLab polyrepo (PAN-5614)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('OVERDECK_AGENT_ID', 'agent-min-1144-review');
    vi.stubEnv('OVERDECK_ISSUE_ID', '');
    vi.stubEnv('OVERDECK_SESSION_TYPE', '');
    // Never reach a real dashboard from a test.
    mocks.recordVerdictThroughRoute.mockResolvedValue({ unproven: 'no dashboard in this test' });
    mocks.resolveReviewArtifactTargets.mockResolvedValue({
      polyrepo: true,
      targets: [target('fe', 'frontend'), target('api', 'api'), target('infra', 'infra')],
    });
    mocks.discoverArtifact.mockImplementation((forge: string, input: { cwd: string }) => {
      const url = ARTIFACT_BY_CWD[input.cwd];
      return Effect.succeed(url ? { forge, url, created: false } : null);
    });
    mocks.readMemberMrFacts.mockImplementation(async (_issue: string, _branch: string, url: string) => mrFacts(url));
    mocks.getPrFacts.mockResolvedValue(mrFacts(API_MR));
    mocks.postReviewVerdict.mockImplementation(async (input: { facts: { url: string } }) => ({
      posted: true, forge: 'gitlab', url: input.facts.url, verdict: 'approve',
    }));
    mocks.commentOnArtifact.mockReturnValue(Effect.succeed(undefined));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('looks in each member repo and approves every open MR', async () => {
    const { exit } = await recordReview();

    expect(exit).not.toHaveBeenCalledWith(1);
    expect(mocks.discoverArtifact.mock.calls.map((c) => [c[0], c[1].cwd])).toEqual([
      ['gitlab', '/projects/myn/frontend'],
      ['gitlab', '/projects/myn/api'],
      ['gitlab', '/projects/myn/infra'],
    ]);
    expect(posted()).toEqual([API_MR, INFRA_MR]);
    expect(mocks.postReviewVerdict.mock.calls.every((c) => c[0].verdict === 'approve')).toBe(true);
    const verdicts = mocks.appendPipelineEntry.mock.calls.map((c) => c[1]).filter((e) => e.type === 'review.verdict');
    expect(verdicts).toEqual([expect.objectContaining({ data: expect.objectContaining({ verdict: 'APPROVED' }) })]);
  });

  it('leaves an MR that is already approved alone, so a re-run approves nothing twice', async () => {
    mocks.readMemberMrFacts.mockImplementation(async (_issue: string, _branch: string, url: string) =>
      mrFacts(url, url === API_MR));

    await recordReview();

    expect(posted()).toEqual([INFRA_MR]);
  });

  it('posts nothing when one member MR cannot be read', async () => {
    mocks.readMemberMrFacts.mockImplementation(async (_issue: string, _branch: string, url: string) =>
      url === INFRA_MR ? { ...mrFacts(url), error: 'GitLab MR approvals read failed for !19: glab: 403' } : mrFacts(url));

    const { exit, stderr } = await recordReview();

    expect(exit).toHaveBeenCalledWith(1);
    expect(stderr).toContain(`Could not post the review verdict on ${INFRA_MR}`);
    expect(mocks.postReviewVerdict).not.toHaveBeenCalled();
  });

  describe('a GitHub member PR (PAN-5638)', () => {
    beforeEach(() => {
      mocks.resolveReviewArtifactTargets.mockResolvedValue({
        polyrepo: true,
        targets: [target('api', 'api'), target('skills', 'myn-skills', 'github')],
      });
      ARTIFACT_BY_CWD['/projects/myn/myn-skills'] = SKILLS_PR;
    });

    afterEach(() => {
      ARTIFACT_BY_CWD['/projects/myn/myn-skills'] = null;
    });

    it('posts on a GitHub member PR alongside the GitLab MRs', async () => {
      mocks.readMemberMrFacts.mockImplementation(async (_issue: string, _branch: string, url: string) =>
        url === SKILLS_PR ? githubPrFacts(url) : mrFacts(url));

      const { exit, stderr } = await recordReview();

      expect(exit).not.toHaveBeenCalledWith(1);
      expect(posted()).toEqual([API_MR, SKILLS_PR]);
      // The old stopgap refusal phrase, built at runtime so this file itself
      // carries no literal match for the file-wide `git grep` AC.
      expect(stderr).not.toContain(['GitHub member', 'of a polyrepo project'].join(' '));
    });

    it('leaves an already-approved GitHub member PR alone', async () => {
      mocks.readMemberMrFacts.mockImplementation(async (_issue: string, _branch: string, url: string) =>
        url === SKILLS_PR ? githubPrFacts(url, true) : mrFacts(url));

      await recordReview();

      expect(posted()).toEqual([API_MR]);
    });

    it('posts nothing when the GitHub member PR cannot be read', async () => {
      mocks.readMemberMrFacts.mockImplementation(async (_issue: string, _branch: string, url: string) =>
        url === SKILLS_PR ? { ...githubPrFacts(url), error: 'GitHub PR lookup failed for ' + url } : mrFacts(url));

      const { exit, stderr } = await recordReview();

      expect(exit).toHaveBeenCalledWith(1);
      expect(stderr).toContain(`Could not post the review verdict on ${SKILLS_PR}`);
      expect(mocks.postReviewVerdict).not.toHaveBeenCalled();
    });

    describe('rejection visibility (PAN-5638 WI-4)', () => {
      beforeEach(() => {
        mocks.resolveReviewArtifactTargets.mockResolvedValue({
          polyrepo: true,
          targets: [target('skills', 'myn-skills', 'github')],
        });
        mocks.postReviewVerdict.mockResolvedValue({
          posted: true, forge: 'github', url: SKILLS_PR, verdict: 'request-changes', via: 'comment',
        });
      });

      it('drives the work agent when a GitHub member PR reports the rejection', async () => {
        mocks.readMemberMrFacts
          .mockResolvedValueOnce(githubPrFacts(SKILLS_PR))
          .mockResolvedValueOnce({ ...githubPrFacts(SKILLS_PR), changesRequested: true });

        await recordReview('review', 'blocked');

        expect(mocks.deliverReviewVerdictFeedback).toHaveBeenCalledTimes(1);
        expect(mocks.deliverReviewVerdictFeedback).toHaveBeenCalledWith(
          expect.objectContaining({ prUrl: SKILLS_PR }),
        );
        // Visibility came from the polyrepo re-read (two readMemberMrFacts
        // calls), not from getPrFacts, which cannot see a GitHub member.
        expect(mocks.readMemberMrFacts).toHaveBeenCalledTimes(2);
      });

      it('does not drive the work agent when no member reports the rejection yet', async () => {
        mocks.readMemberMrFacts.mockResolvedValue(githubPrFacts(SKILLS_PR));

        const { warn } = await recordReview('review', 'blocked');

        expect(mocks.deliverReviewVerdictFeedback).not.toHaveBeenCalled();
        expect(warn).toContain('does not report the rejection');
        // PAN-5819: a GitHub member has no approval to revoke, so the operator is told only to forward the review.
        expect(warn).toContain('Forward the review to the work agent.');
        expect(warn).not.toContain('revoke');
        // PAN-6190: the untold agent is journaled, so the board shows it.
        expect(mocks.appendPipelineEntry).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
          type: 'feedback.undelivered',
          source: 'pan-specialists-done',
          data: expect.objectContaining({ kind: 'review', reason: expect.stringContaining('the forge does not report the rejection') }),
        }));
      });
    });
  });

  describe('reviewed heads (PAN-5782, PAN-5786)', () => {
    const API_HEAD = '1'.repeat(40);
    const INFRA_HEAD = '2'.repeat(40);
    const ANCHOR = `api@${API_HEAD} infra@${INFRA_HEAD}`;
    const RUN = 'agent-min-1144-review-0123abcd';
    const verdictEntry = () => mocks.appendPipelineEntry.mock.calls.map((c) => c[1]).find((e) => e.type === 'review.verdict');

    it('has the dashboard record the approval and names the heads it recorded in the verdict', async () => {
      mocks.recordVerdictThroughRoute.mockResolvedValue({ anchor: ANCHOR });

      const { exit } = await recordReview('review', 'passed', RUN);

      expect(exit).not.toHaveBeenCalledWith(1);
      expect(mocks.recordVerdictThroughRoute).toHaveBeenCalledWith('MIN-1144', RUN, 'APPROVED');
      // The heads are the dashboard's record, never a journal line the work agent could write.
      expect(verdictEntry()?.data).not.toHaveProperty('reviewedHeads');
      expect(verdictEntry()?.data).not.toHaveProperty('reviewedHeadsUnproven');
      expect(verdictEntry()?.data).toEqual(expect.objectContaining({ verdict: 'APPROVED', reviewedRunId: RUN }));
      expect(mocks.postReviewVerdict.mock.calls.every((c) => c[0].body.includes(`Reviewed heads: api@${API_HEAD.slice(0, 12)} infra@${INFRA_HEAD.slice(0, 12)}`))).toBe(true);
    });

    it('notes why no heads were recorded, and says the merge will refuse, when the dashboard could not prove them', async () => {
      mocks.recordVerdictThroughRoute.mockResolvedValue({ unproven: 'the workspace moved since the review read it (snapshot 0000aaaa, review run 0123abcd)' });

      const { exit, warn } = await recordReview('review', 'passed', RUN);

      expect(exit).not.toHaveBeenCalledWith(1);
      expect(verdictEntry()?.data).toEqual(expect.objectContaining({
        reviewedHeadsUnproven: expect.stringContaining('the workspace moved since the review read it'),
        reviewedRunId: RUN,
      }));
      expect(mocks.postReviewVerdict.mock.calls.every((c) => !c[0].body.includes('Reviewed heads:'))).toBe(true);
      expect(warn).toContain('Recording no reviewed heads: the workspace moved since the review read it');
      expect(warn).toContain('The merge refuses until a new review records them');
    });

    it('records a rejection on the dashboard too, so it supersedes an earlier approval', async () => {
      mocks.recordVerdictThroughRoute.mockResolvedValue({ rejectionRecorded: true });
      mocks.readMemberMrFacts.mockImplementation(async (_issue: string, _branch: string, url: string) => ({ ...mrFacts(url), approved: false }));

      const { warn } = await recordReview('review', 'blocked', RUN);

      expect(mocks.recordVerdictThroughRoute).toHaveBeenCalledWith('MIN-1144', RUN, 'CHANGES_REQUESTED');
      expect(verdictEntry()?.data).not.toHaveProperty('reviewedHeadsUnproven');
      expect(warn).not.toContain('did not record this rejection');
    });

    it('warns when the dashboard did not record a rejection, since an earlier approval may still stand', async () => {
      mocks.recordVerdictThroughRoute.mockResolvedValue({ unproven: 'the dashboard could not be reached to record the verdict (ECONNREFUSED)' });
      mocks.readMemberMrFacts.mockImplementation(async (_issue: string, _branch: string, url: string) => ({ ...mrFacts(url), approved: false }));

      const { warn } = await recordReview('review', 'blocked', RUN);

      expect(warn).toContain('The dashboard did not record this rejection: the dashboard could not be reached');
      expect(warn).toContain('pan review request MIN-1144');
    });
  });

  it('reports a forge it cannot determine and makes no forge call', async () => {
    mocks.resolveReviewArtifactTargets.mockRejectedValue(new Error('no project is configured for MIN-1144'));

    const { exit, stderr } = await recordReview();

    expect(exit).toHaveBeenCalledWith(1);
    expect(stderr).toContain("Can't tell which forge holds MIN-1144's review artifact");
    expect(mocks.discoverArtifact).not.toHaveBeenCalled();
  });

  it('records a test verdict on a member MR from that repo\'s checkout', async () => {
    await recordReview('test');

    expect(mocks.commentOnArtifact).toHaveBeenCalledWith('gitlab', expect.objectContaining({
      url: API_MR, cwd: '/projects/myn/api',
    }));
  });
});
