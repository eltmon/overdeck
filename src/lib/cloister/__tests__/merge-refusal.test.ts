import { describe, expect, it } from 'vitest';
import { GitHubQuotaPausedError } from '../../github-quota/pause-gate.js';
import { NetworkPausedError } from '../../network/network-call.js';
import { automaticRebaseStartRefusal } from '../../../dashboard/server/routes/workspaces/merge-strike.js';
import { type GitRun, manualMergeStart, polyrepoMergeStart, resolveMergeTarget, verifiedTreeRefusal } from '../../../dashboard/server/routes/workspaces/merge-target.js';
import { handledWithoutPerson, mergeRefusalText, openMergeRefusal, passingReason, refusalData, refusalNeedsPerson, unreviewedWorkspaceRefusal, waitingSince, workflowFileRefusal } from '../merge-refusal.js';
import type { PipelineJournalEntry } from '../pipeline-journal.js';

const TO_APP = 'github merge failed: GitHub merge failed: 403 {"message":"refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission","status":"403"}';
const TO_GH = 'github merge failed: Command failed: gh pr merge 1 --squash\nGraphQL: refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope (mergePullRequest)';
let clock = 0;
const entry = (type: PipelineJournalEntry['type'], data?: Record<string, unknown>): PipelineJournalEntry => ({ at: new Date(1_800_000_000_000 + (clock += 1000)).toISOString(), type, issueId: 'PAN-1', ...(data ? { data } : {}) });
const failed = (reason: string, more: Record<string, unknown> = {}) => entry('merge.failed', { reason, ...more });
const open = (...entries: PipelineJournalEntry[]) => openMergeRefusal(entries);

describe('why a merge was refused (PAN-7580)', () => {
  it('recognises the answer about a workflow file, to the App and to gh, and nothing else', () => {
    expect(workflowFileRefusal(TO_APP)).toBe('app');
    expect(workflowFileRefusal(TO_GH)).toBe('gh');
    expect(workflowFileRefusal('refusing to allow a Personal Access Token to create or update workflow `.github/workflows/a.yml` without `workflow` scope')).toBe('gh');
    for (const other of ['403 Resource not accessible by integration', 'GitHub PR #1 has failing required checks', 'the workflow run failed']) expect(workflowFileRefusal(other)).toBeNull();
  });

  it.each([
    ['no-answer', 'Merge pipeline error: fetch failed'],
    ['no-answer', 'github merge failed: GitHub API PUT /repos/o/r/pulls/1/merge timed out after 30000ms'],
    ['no-answer', 'github merge failed: GitHub merge failed: 500 {"message":"Server Error"}'],
    ['no-answer', 'github merge failed: GitHub merge failed: 502 <html>'],
    ['no-answer', 'git fetch origin main failed: Could not resolve host: github.com'],
    ['no-answer', new NetworkPausedError('api.github.com', 'offline', 0).message],
    ['no-answer', new NetworkPausedError('api.github.com', 'busy', 0).message],
    ['no-answer', 'github merge failed: read ECONNRESET'],
    ['no-answer', 'GraphQL: Something went wrong while executing your query. (mergePullRequest)'],
    ['rate-limit', 'github merge failed: GitHub merge failed: 403 {"message":"API rate limit exceeded for installation ID 1"}'],
    ['rate-limit', 'You have exceeded a secondary rate limit'],
    ['rate-limit', new GitHubQuotaPausedError({ pool: 'app', bucket: 'core', kind: 'primary', resumeAt: new Date(0).toISOString() } as never).message],
    ['not-yet', 'github merge failed: Timed out waiting for GitHub PR #1 to become mergeable'],
    ['not-yet', new NetworkPausedError('api.github.com', 'not-yet', 0).message],
  ])('%s passes by itself: %s', (group, message) => { expect(passingReason(message)).toBe(group); });

  it.each([TO_APP, TO_GH, 'GitHub App cannot merge — installation is missing contents:write', 'Post-rebase verification failed at test', 'Merge verification could not run: verification worker timed out', 'Workspace does not exist', 'PR #500 is CLOSED (not OPEN)'])('does not pass by itself: %s', (message) => {
    expect(passingReason(message)).toBeNull();
  });

  it('recognises a workspace that is not at the reviewed head (PAN-8279)', async () => {
    const [ahead, head] = ['a'.repeat(40), 'b'.repeat(40)];
    /** A workspace at `ahead` and a pushed branch at `head`, with commits between them that nobody reviewed. */
    const git: GitRun = async (args) => {
      if (args === 'rev-parse HEAD') return { stdout: `${ahead}\n` };
      if (args.startsWith('rev-parse origin/')) return { stdout: `${head}\n` };
      // A root commit: neither notes nor a merge of the target.
      return { stdout: args.startsWith('rev-list --parents') ? `${ahead}\n` : '' };
    };
    const refusalOf = (answer: object): string => (answer as { refusal: string }).refusal;
    const refusals = [
      refusalOf(await manualMergeStart(git, 'feature/pan-1', head)),
      refusalOf(resolveMergeTarget(false, head, ahead)),
      verifiedTreeRefusal(head, ahead, 'start')!,
      automaticRebaseStartRefusal(head, { worktree: ahead, remote: head })!,
      refusalOf(await polyrepoMergeStart(git, { repoKey: 'api', sourceBranch: 'feature/pan-1', targetBranch: 'main' }, 'PAN-1', { api: head })),
    ];
    for (const reason of refusals) {
      expect(unreviewedWorkspaceRefusal(reason), reason).toBe(true);
      expect(refusalData(reason, { head })).toEqual({ reason, head: 'bbbbbbbb', refusal: 'unreviewed-workspace' });
      expect(open(failed(reason))).toMatchObject({ unreviewedWorkspace: true, workflowFiles: null, passing: null });
    }
    for (const other of [verifiedTreeRefusal(head, null, 'start')!, verifiedTreeRefusal(head, ahead, 'end')!, 'Workspace does not exist', TO_APP]) {
      expect(unreviewedWorkspaceRefusal(other), other).toBe(false);
    }
  });

  it('is open until something moves on', () => {
    expect(open()).toBeNull();
    expect(open(entry('merge.attempted'), failed('x'))).toMatchObject({ reason: 'x', head: null, workflowFiles: null, passing: null });
    for (const type of ['merge.attempted', 'merge.completed', 'review.requested', 'verification.started', 'review.verdict'] as const) {
      expect(open(failed('x'), entry(type)), type).toBeNull();
    }
    expect(open(failed('x'), entry('stack.reclaimed'), entry('feedback.delivered'))).not.toBeNull();
    expect(open(failed('x'), entry('merge.attempted'), failed('y'))?.reason).toBe('y');
  });

  it('a wait for a passing reason goes on through every new attempt, from its first moment', () => {
    const retrying = entry('merge.retrying', { reason: 'fetch failed', passing: 'no-answer', since: '2026-12-27T10:00:00Z', head: 'aaaaaaaa' });
    const wait = [entry('merge.attempted'), retrying, entry('merge.attempted'), entry('merge.attempted')];
    expect(open(...wait)?.passing).toEqual({ reason: 'no-answer', since: '2026-12-27T10:00:00Z' });
    expect(waitingSince(wait, 'no-answer', 'aaaaaaaa')).toBe('2026-12-27T10:00:00Z');
    expect(waitingSince(wait, 'rate-limit', 'aaaaaaaa')).toBeNull();
    expect(waitingSince(wait, 'no-answer', 'bbbbbbbb')).toBeNull();
    expect(waitingSince(wait, 'no-answer', null)).toBe('2026-12-27T10:00:00Z'); // a gate without an answer knows no head
    expect(open(...wait, entry('merge.completed'))).toBeNull();
    // Another reason takes its place, and an escalation stays through later attempts.
    expect(open(...wait, failed('Workspace does not exist'))?.passing).toBeNull();
    expect(open(...wait, entry('merge.refusal-escalated', { reason: 'no-answer' }), entry('merge.attempted'))?.escalated).toBe('no-answer');
  });

  it('asks a person about anything that is neither a workflow file nor an unreviewed workspace nor passes by itself', () => {
    const unreviewed = verifiedTreeRefusal('b'.repeat(40), 'a'.repeat(40), 'start')!;
    expect(refusalNeedsPerson(open(failed(unreviewed))!)).toBe(false);
    expect(refusalNeedsPerson(open(failed(unreviewed), entry('merge.refusal-escalated', { reason: 'unreachable' }))!)).toBe(true);
    expect(handledWithoutPerson('merge.failed', refusalData(unreviewed, {}))).toBe(true);
    expect(handledWithoutPerson('merge.failed', refusalData('Workspace does not exist', {}))).toBe(false);
    expect(refusalNeedsPerson(open(failed('Workspace does not exist'))!)).toBe(true);
    expect(refusalNeedsPerson(open(failed(TO_APP))!)).toBe(false);
    expect(refusalNeedsPerson(open(failed('PAN-1 is not ready to merge: the head moved', { rearmed: true }))!)).toBe(false);
    expect(refusalNeedsPerson(open(failed('x', { passing: 'no-answer', since: '2026-12-27T10:00:00Z' }))!)).toBe(false);
  });

  it('asks a person once the repair or the wait was given up, and not on account of an older refusal', () => {
    const asked = [failed(TO_APP, { head: 'aaaaaaaa' }), entry('merge.repair-requested', { head: 'aaaaaaaa' })];
    expect(open(...asked)).toMatchObject({ askedAt: asked[1]!.at, escalated: null, workflowFiles: { refusedTo: 'app', files: ['ci.yml'] } });
    expect(refusalNeedsPerson(open(...asked)!)).toBe(false);
    const escalated = [...asked, entry('merge.refusal-escalated', { head: 'aaaaaaaa', reason: 'unreachable' })];
    expect(refusalNeedsPerson(open(...escalated)!)).toBe(true);
    expect(refusalNeedsPerson(open(...escalated, entry('merge.attempted'), failed(TO_APP))!)).toBe(false); // a new refusal
  });

  it('says first what to do and where, and names permissions and scopes last', () => {
    const app = mergeRefusalText(open(failed(TO_APP))!, 7);
    expect(app).toContain('main and this pull request both changed ci.yml. Open the pull request on GitHub and press Merge there.');
    expect(app.indexOf('press Merge')).toBeLessThan(app.indexOf('permission'));
    expect(app).not.toMatch(/403|`workflows`|refusing/);
    const gh = mergeRefusalText(open(failed(TO_GH))!, 7);
    expect(gh.indexOf('press Merge')).toBeLessThan(gh.indexOf('gh auth refresh -s workflow'));
    for (const passing of ['no-answer', 'rate-limit', 'not-yet', 'checks']) {
      expect(mergeRefusalText(open(failed('raw text', { passing }))!, 7)).toMatch(/^PR #7 is approved, but .+, then press Merge on the issue page\.$/);
    }
    expect(mergeRefusalText(open(failed('Workspace does not exist'))!, null)).toBe('The pull request is approved, but could not be merged. Solve what is named here, then press Merge on the issue page: Workspace does not exist');
  });
});
