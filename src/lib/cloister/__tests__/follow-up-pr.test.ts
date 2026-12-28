import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../projects.js', () => ({ getProjectSync: vi.fn() }));
vi.mock('../../ci/project-ci-observation.js', () => ({ resolveProjectForRepo: vi.fn() }));
vi.mock('../../github-quota/run-gh.js', () => ({ runGh: vi.fn() }));
vi.mock('../../workspace-manager/external-review-worktree.js', () => ({ checkExternalReviewWorktree: vi.fn(), recordExternalReviewWorktree: vi.fn(), forgetExternalReviewWorktree: vi.fn() }));
vi.mock('../../workspace-manager/issue-members.js', () => ({ externalReviewCheckout: vi.fn(() => null), listExternalReviewCheckouts: vi.fn(() => []), isPlainBranchName: (name: string) => /^\w[\w./-]*$/.test(name) }));
vi.mock('../../overdeck/pr-outside-pipeline.js', async () => ({
  pipelineWorkspacePath: () => null,
  findBranchWorktree: (porcelain: string, branch: string) => porcelain.split('\n').find((line) => line.endsWith(` ${branch}`))?.split(' ')[0] ?? null,
}));

import { _resetFollowUpPrsForTests, followUpIssue, handleOutsidePr, judgeOutsidePr, noReviewComing, ownPrWaits, startNextFollowUp } from '../follow-up-pr.js';

const PART_2 = { repo: 'o/r', number: 7209, branch: 'feature/pan-7199-part-2', headSha: 'abc' };
const ok = { ok: true, kind: 'external', checkout: { path: '/w/part-2', branch: PART_2.branch } } as const;

function deps(overrides: Record<string, unknown> = {}) {
  return {
    projectPath: () => '/repos/r',
    listWorktrees: async () => '/w/part-2 feature/pan-7199-part-2\n/w/fix fix/pan-7160-upload-spec-cleanup',
    openPrs: vi.fn(async () => [{ number: 7209, branch: PART_2.branch, draft: false }]),
    issueOpen: async () => true,
    recordedBranch: () => null,
    recordedIssue: () => null,
    ownWorkUnfinished: async () => false,
    check: vi.fn(async () => ok),
    record: vi.fn(async () => ok),
    forget: vi.fn(async () => true),
    startOwnPr: vi.fn(async () => undefined),
    startReview: vi.fn(async () => ({ started: true })),
    tellConversation: vi.fn(async () => 'conv-a'),
    comment: vi.fn(async () => undefined),
    announce: vi.fn(async () => undefined),
    ...overrides,
  } as never as Parameters<typeof startNextFollowUp>[3] & Record<string, ReturnType<typeof vi.fn>>;
}

beforeEach(() => _resetFollowUpPrsForTests());

describe('followUpIssue (PAN-7222)', () => {
  it.each([
    ['feature/pan-7199-part-2', 'PAN-7199'], ['feature/PAN-7199-x', 'PAN-7199'], ['feature/pan-7199-slots', 'PAN-7199'],
    ['feature/us100-2-fix', 'US100'], ['feature/us100', null], ['feature/us100-slot-2', null], ['feature/us100abc-x', null],
    ['feature/pan-7199', null], ['fix/pan-7160-cleanup', null], ['main', null],
    ['feature/pan-7199-slot-2', null], ['feature/pan-7199-slot-2-attempt-3', null], ['feature/pan-7199-slot-2-failed-x', null], ['feature/pan-7199-worker-1', null],
  ])('%s belongs to %s', (branch, issue) => expect(followUpIssue(branch)).toBe(issue));
});

describe('handleOutsidePr (PAN-7222)', () => {
  // #7209: open for 40 minutes without a review.
  it('reviews a follow-up of an open issue in the worktree that holds its branch', async () => {
    const d = deps();
    await expect(handleOutsidePr(PART_2, d)).resolves.toBe('review');
    expect(d.record).toHaveBeenCalledWith('PAN-7199', { path: '/w/part-2', branch: PART_2.branch });
    expect(d.startReview).toHaveBeenCalledWith('PAN-7199', expect.objectContaining({ source: 'webhook' }));
    // Its agent would otherwise switch away, and every later review would be refused.
    expect(d.tellConversation).toHaveBeenCalledWith('/w/part-2', expect.stringContaining('Keep that worktree on feature/pan-7199-part-2'));
    expect(d.comment).not.toHaveBeenCalled();
  });

  // #7206: `fix/pan-7160-upload-spec-cleanup`, noticed only by chance.
  it('tells the conversation, the pull request and the feed when the branch names no issue', async () => {
    const d = deps();
    await expect(handleOutsidePr({ repo: 'o/r', number: 7206, branch: 'fix/pan-7160-upload-spec-cleanup' }, d)).resolves.toBe('refused');
    expect(d.tellConversation).toHaveBeenCalledWith('/w/fix', expect.stringContaining('pan review request <ISSUE> --workspace /w/fix'));
    expect(d.comment).toHaveBeenCalledTimes(1);
    expect(d.announce).toHaveBeenCalledWith(expect.anything(), null, expect.stringContaining('names no issue'), false);
    expect(d.startReview).not.toHaveBeenCalled();
  });

  it('raises "Needs you" when no conversation is left to tell', async () => {
    const d = deps({ issueOpen: async () => false, tellConversation: vi.fn(async () => null) });
    await handleOutsidePr(PART_2, d);
    expect(d.announce).toHaveBeenCalledWith(expect.anything(), 'PAN-7199', expect.stringContaining('PAN-7199 is closed'), true);
  });

  it('says it once per head and reason, and still tells the conversation when the comment fails', async () => {
    const d = deps({ issueOpen: async () => false, comment: vi.fn(async () => { throw new Error('403'); }) });
    await handleOutsidePr(PART_2, d);
    await handleOutsidePr(PART_2, d);
    expect(d.tellConversation).toHaveBeenCalledTimes(1);
    expect(d.announce).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a person\'s branch that no worktree here holds', 'fix/typo'],
    ['the pipeline branch, which has its own path', 'feature/pan-7199'],
    ['a swarm slot', 'feature/pan-7199-slot-1'],
  ])('leaves %s alone', async (_name, branch) => {
    const d = deps();
    await expect(handleOutsidePr({ repo: 'o/r', number: 1, branch }, d)).resolves.toBe('not-ours');
    expect(d.comment).not.toHaveBeenCalled();
    expect(d.announce).not.toHaveBeenCalled();
  });

  it('names the worktree to make when none holds the follow-up branch', async () => {
    await expect(judgeOutsidePr(PART_2, deps({ listWorktrees: async () => '' }))).resolves.toMatchObject({
      kind: 'refused', fix: expect.stringContaining('git -C /repos/r worktree add /repos/pan-7199-part-2 feature/pan-7199-part-2'),
    });
  });

  it('lets another open pull request of the issue go first, and says which', async () => {
    const d = deps({ openPrs: async () => [{ number: 7300, branch: 'feature/pan-7199', draft: false }, { number: 7209, branch: PART_2.branch, draft: false }] });
    await expect(handleOutsidePr(PART_2, d)).resolves.toBe('waits');
    expect(d.record).not.toHaveBeenCalled();
    expect(d.tellConversation).toHaveBeenCalledWith('/w/part-2', expect.stringContaining('#7300, another open pull request of PAN-7199'));
    // Nobody has to do anything, so it is no "Needs you".
    expect(d.announce).toHaveBeenCalledWith(expect.anything(), 'PAN-7199', expect.any(String), false);
  });

  it('never makes two follow-ups wait for each other: the older one goes first', async () => {
    const both = async () => [{ number: 7209, branch: PART_2.branch, draft: false }, { number: 7215, branch: 'feature/pan-7199-part-3', draft: false }];
    await expect(judgeOutsidePr(PART_2, deps({ openPrs: both }))).resolves.toMatchObject({ kind: 'review' });
  });

  it('keeps reviewing the recorded follow-up although another pull request opened since', async () => {
    const d = deps({ recordedIssue: () => 'PAN-7199', openPrs: async () => [{ number: 7100, branch: 'feature/pan-7199', draft: false }] });
    await expect(judgeOutsidePr(PART_2, d)).resolves.toMatchObject({ kind: 'review', recorded: true });
    // An event for it starts nothing twice and says nothing.
    await expect(handleOutsidePr(PART_2, d)).resolves.toBe('review');
    expect(d.startReview).not.toHaveBeenCalled();
    expect(d.comment).not.toHaveBeenCalled();
  });

  it('passes on why the worktree cannot be reviewed', async () => {
    const check = vi.fn(async () => ({ ok: false, reason: 'agent-running', error: 'a work agent for PAN-7199 is running', hint: 'Stop it first.' }));
    await expect(judgeOutsidePr(PART_2, deps({ check }))).resolves.toMatchObject({ kind: 'refused', reason: 'a work agent for PAN-7199 is running' });
  });
});

describe('what is said in public (PAN-7222)', () => {
  it('keeps the paths of this machine out of the comment, and in the message to the conversation', async () => {
    const d = deps({ issueOpen: async () => false });
    await handleOutsidePr(PART_2, d);
    expect(d.comment.mock.calls[0]![1]).toContain('--workspace <worktree>');
    expect(d.comment.mock.calls[0]![1]).not.toContain('/w/');
    expect(d.tellConversation.mock.calls[0]![1]).toContain('--workspace /w/part-2');
    const none = deps({ listWorktrees: async () => '' });
    await handleOutsidePr(PART_2, none);
    expect(none.comment.mock.calls[0]![1]).not.toContain('/repos');
  });

  it('puts no branch name into a command that a shell would read as one', async () => {
    const branch = 'feature/pan-7199-$(id)';
    const judged = await judgeOutsidePr({ ...PART_2, branch }, deps({ listWorktrees: async () => '' }));
    expect(judged).toMatchObject({ kind: 'refused', fix: expect.not.stringContaining('$(id)') });
  });
});

describe('ownPrWaits (PAN-7222)', () => {
  const own = { repo: 'o/r', number: 7300, branch: 'feature/pan-7199' };
  it('waits only for a follow-up that is open and under review', async () => {
    const d = deps({ recordedBranch: () => PART_2.branch });
    await expect(ownPrWaits(own, 'PAN-7199', d)).resolves.toBe(true);
    expect(d.comment.mock.calls[0]![1]).toContain('#7209, a follow-up of PAN-7199, is under review');
    for (const free of [{ recordedBranch: () => null }, { recordedBranch: () => own.branch }, { recordedBranch: () => 'fix/x' }, { recordedBranch: () => PART_2.branch, openPrs: async () => [] }]) {
      await expect(ownPrWaits(own, 'PAN-7199', deps(free))).resolves.toBe(false);
    }
  });
});

describe('startNextFollowUp (PAN-7222)', () => {
  it('starts the own pull request first when the follow-up under review ended, and leaves it alone otherwise', async () => {
    const openPrs = async () => [{ number: 7215, branch: 'feature/pan-7199-part-3', draft: false }, { number: 7300, branch: 'feature/pan-7199', draft: false }];
    const d = deps({ openPrs });
    await startNextFollowUp('o/r', 'PAN-7199', PART_2.branch, d);
    expect(d.startOwnPr).toHaveBeenCalledWith(expect.objectContaining({ number: 7300 }));
    expect(d.record).not.toHaveBeenCalled();
    const waiting = deps({ openPrs, forget: vi.fn(async () => false) });
    await startNextFollowUp('o/r', 'PAN-7199', PART_2.branch, waiting);
    expect(waiting.startOwnPr).not.toHaveBeenCalled();
  });

  it('looks for the next one as part of the step after the merge, and starts its review as work of its own (PAN-7546)', async () => {
    const { currentGitHubEvent } = await import('../../github-quota/event.js');
    const around = () => { const event = currentGitHubEvent(); return event ? `${event.kind} ${event.subject}` : 'none'; };
    const seen: string[] = [];
    const d = deps({
      openPrs: async () => { seen.push(`list: ${around()}`); return [{ number: 7300, branch: 'feature/pan-7199', draft: false }]; },
      startOwnPr: vi.fn(async () => { seen.push(`review: ${around()}`); }),
    });
    await startNextFollowUp('o/r', 'pan-7199', PART_2.branch, d);
    expect(seen).toEqual(['list: after-merge PAN-7199', 'review: none']);
  });

  it('frees the ended worktree and reviews the oldest waiting follow-up', async () => {
    const d = deps({ openPrs: async () => [
      { number: 7215, branch: 'feature/pan-7199-part-3', draft: false }, { number: 7209, branch: PART_2.branch, draft: false },
      { number: 7205, branch: 'feature/pan-7199-early', draft: true },
    ] });
    await startNextFollowUp('o/r', 'PAN-7199', 'feature/pan-7199', d);
    expect(d.forget).toHaveBeenCalledWith('PAN-7199', 'feature/pan-7199');
    expect(d.record).toHaveBeenCalledWith('PAN-7199', { path: '/w/part-2', branch: PART_2.branch });
  });
});

describe('noReviewComing (PAN-7222)', () => {
  it('gives the reason and the fix when no review can come', async () => {
    await expect(noReviewComing('o/r', 7209, deps({ issueOpen: async () => false }))).resolves.toContain('PAN-7199 is closed. Reopen PAN-7199');
  });

  it('is null for a review that can come, a waiting one, and a failed read', async () => {
    await expect(noReviewComing('o/r', 7209, deps())).resolves.toBeNull();
    await expect(noReviewComing('o/r', 7209, deps({ openPrs: async () => [{ number: 7100, branch: 'feature/pan-7199', draft: false }, { number: 7209, branch: PART_2.branch, draft: false }] }))).resolves.toBeNull();
    await expect(noReviewComing('o/r', 7209, deps({ openPrs: async () => { throw new Error('502'); } }))).resolves.toBeNull();
  });
});
