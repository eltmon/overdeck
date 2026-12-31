import { beforeEach, describe, expect, it, vi } from 'vitest';

import { reduceGitHubWebhook, type GitHubStatePayload, type GitHubStateSink } from '../reducers.js';
import { GitHubStateStore } from '../store.js';

const SHA = 'a'.repeat(40);
const repository = { full_name: 'Eltmon/Overdeck' };
const pullRequest = (overrides: GitHubStatePayload['pull_request'] | object = {}) => ({
  number: 7, state: 'open', draft: false, title: 'A change', merged: false, merged_at: null, closed_at: null, updated_at: '2026-12-19T12:00:00Z',
  mergeable: null, head: { ref: 'feature/pan-7', sha: SHA, repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1 } }, user: { login: 'octo' }, requested_reviewers: [], requested_teams: [],
  ...overrides,
});
const checkRun = (overrides: object = {}) => ({
  id: 1, name: 'lint', status: 'completed', conclusion: 'success', head_sha: SHA, app: { slug: 'github-actions' },
  started_at: '2026-12-19T12:00:00Z', completed_at: '2026-12-19T12:01:00Z', check_suite: { id: 10, head_branch: 'feature/pan-7' }, ...overrides,
});

let store: GitHubStateStore;
let sink: { [K in Exclude<keyof GitHubStateSink, 'store'>]: ReturnType<typeof vi.fn> } & { store: GitHubStateStore };
const send = (event: string, payload: object) => reduceGitHubWebhook(event, { repository, ...payload } as GitHubStatePayload, sink as unknown as GitHubStateSink);
const pr = () => store.getPrByNumber('eltmon/overdeck', 7);

beforeEach(() => {
  store = new GitHubStateStore();
  sink = { store, ciBranch: vi.fn(() => 'main'), recordSuite: vi.fn(), recordPush: vi.fn(), wantMergeable: vi.fn(), wantReviews: vi.fn(), issuesChanged: vi.fn(), isOwnBot: vi.fn((login: string) => login === 'overdeck-agent[bot]') };
});

describe('reduceGitHubWebhook (PAN-6698 WI-13)', () => {
  it('pull_request: records the PR, and asks for what the payload cannot say', () => {
    send('pull_request', { action: 'opened', pull_request: pullRequest() });
    expect(pr()).toMatchObject({ state: 'open', headSha: SHA, headBranch: 'feature/pan-7', baseBranch: 'main', author: 'octo', mergeable: null });
    expect(sink.wantMergeable).toHaveBeenCalledWith('Eltmon/Overdeck', 7);
    expect(sink.wantReviews).toHaveBeenCalledTimes(1);
  });

  it('pull_request: a null mergeable on a label change does not forget the known value', () => {
    send('pull_request', { action: 'opened', pull_request: pullRequest({ mergeable: true }) });
    send('pull_request', { action: 'labeled', pull_request: pullRequest() });
    expect(pr()?.mergeable).toBe(true);
    expect(sink.wantMergeable).not.toHaveBeenCalled();
  });

  it('pull_request: keeps the lines of the body that name the ticket, also through a payload without a body (PAN-8314)', () => {
    send('pull_request', { action: 'opened', pull_request: pullRequest() });
    expect(pr()).not.toHaveProperty('referenceLines');
    send('pull_request', { action: 'edited', pull_request: pullRequest({ body: 'A text.\n\nCloses #7\n' }) });
    expect(pr()?.referenceLines).toBe('Closes #7\n');
    send('pull_request', { action: 'labeled', pull_request: pullRequest() });
    expect(pr()?.referenceLines).toBe('Closes #7\n');
    send('pull_request', { action: 'edited', pull_request: pullRequest({ body: `Closes #7 ${'x'.repeat(2_000)}` }) });
    expect(pr()?.referenceLines).toBeNull();
    send('pull_request', { action: 'edited', pull_request: pullRequest({ body: null }) });
    expect(pr()?.referenceLines).toBe('');
  });

  it('pull_request: a merge reads as merged, and the other PRs on its base need mergeable again', () => {
    send('pull_request', { action: 'opened', pull_request: pullRequest({ mergeable: true }) });
    send('pull_request', { action: 'opened', pull_request: pullRequest({ number: 8, mergeable: true, base: { ref: 'release' } }) });
    send('pull_request', { action: 'closed', pull_request: pullRequest({ number: 9, state: 'closed', merged: true, merged_at: '2026-12-19T12:02:00Z' }) });
    expect(store.getPrByNumber('eltmon/overdeck', 9)?.state).toBe('merged');
    expect(pr()?.mergeable).toBeNull();
    expect(store.getPrByNumber('eltmon/overdeck', 8)?.mergeable).toBe(true);
    expect(sink.wantMergeable.mock.calls).toEqual([['Eltmon/Overdeck', 7]]);
    // A later event on the merged PR moves no base.
    send('pull_request', { action: 'labeled', pull_request: pullRequest({ number: 9, state: 'closed', merged: true, merged_at: '2026-12-19T12:02:00Z' }) });
    expect(sink.wantMergeable).toHaveBeenCalledTimes(1);
  });

  it('pull_request: a pushed commit has its checks complete from the start, an opened PR does not', () => {
    send('pull_request', { action: 'opened', pull_request: pullRequest() });
    expect(store.checksFreshness('eltmon/overdeck', SHA)?.complete ?? false).toBe(false);
    send('pull_request', { action: 'synchronize', pull_request: pullRequest({ head: { ref: 'feature/pan-7', sha: 'b'.repeat(40), repo: { id: 1 } } }) });
    expect(store.checksFreshness('eltmon/overdeck', 'b'.repeat(40))?.complete).toBe(true);
  });

  it('pull_request_review: an approval never sets the review state, it only asks for the decision', () => {
    send('pull_request', { action: 'labeled', pull_request: pullRequest() });
    send('pull_request_review', { action: 'submitted', review: { state: 'approved' }, pull_request: pullRequest() });
    expect(store.toSnapshot(pr()!).reviewState).toBe('none');
    expect(sink.wantReviews).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a member', { author_association: 'MEMBER' }, true],
    ['the owner', { author_association: 'OWNER' }, true],
    ['a collaborator', { author_association: 'COLLABORATOR' }, true],
    ["Overdeck's own App", { author_association: 'CONTRIBUTOR', user: { login: 'overdeck-agent[bot]', type: 'Bot' } }, true],
    ['a stranger', { author_association: 'NONE' }, false],
    ['somebody with a merged pull request', { author_association: 'CONTRIBUTOR' }, false],
    ['a person who took the name of the App', { author_association: 'CONTRIBUTOR', user: { login: 'overdeck-agent[bot]', type: 'User' } }, false],
    ['another App', { author_association: 'CONTRIBUTOR', user: { login: 'other[bot]', type: 'Bot' } }, false],
    ['nobody known', { user: null }, false],
    ['an older commit', { author_association: 'OWNER', commit_id: 'b'.repeat(40) }, false],
    ['no commit', { author_association: 'OWNER', commit_id: null }, false],
    ['a comment', { author_association: 'OWNER', state: 'commented' }, false],
    ['a request for changes', { author_association: 'OWNER', state: 'changes_requested' }, false],
  ])('pull_request_review: a merge waits for an approval of the head commit by those who may approve: %s (PAN-7668)', (_name, review, waits) => {
    send('pull_request_review', { action: 'submitted', review: { state: 'approved', commit_id: SHA, user: { login: 'someone', type: 'User' }, ...review }, pull_request: pullRequest() });
    expect(sink.wantReviews.mock.calls).toEqual([['Eltmon/Overdeck', waits]]);
  });

  it.each([['dismissed', 'open'], ['edited', 'open'], ['submitted', 'closed']])('pull_request_review: no merge waits when it was %s and the pull request is %s (PAN-7668)', (action, state) => {
    send('pull_request_review', { action, review: { state: 'approved', commit_id: SHA, author_association: 'OWNER', user: { login: 'someone', type: 'User' } }, pull_request: pullRequest({ state }) });
    expect(sink.wantReviews.mock.calls).toEqual([['Eltmon/Overdeck', false]]);
  });

  it('check_run: counts toward the head commit, with or without listed PRs; an advisory one does not', () => {
    send('pull_request', { action: 'opened', pull_request: pullRequest() });
    send('check_run', { action: 'completed', check_run: checkRun() });
    expect(pr()?.checks).toBe('green');
    send('check_run', { action: 'completed', check_run: checkRun({ id: 2, name: 'CodeRabbit', conclusion: 'failure' }) });
    expect(pr()?.checks).toBe('green');
    send('check_run', { action: 'completed', check_run: checkRun({ id: 3, name: 'test', conclusion: 'failure' }) });
    expect(pr()?.checks).toBe('red');
  });

  it('check_run: an unfinished run on the default branch says its suite is running', () => {
    send('check_run', { check_run: checkRun({ status: 'in_progress', conclusion: null, check_suite: { id: 10, head_branch: 'main' } }) });
    expect(sink.recordSuite).toHaveBeenCalledWith('Eltmon/Overdeck', 'main', SHA, expect.objectContaining({ id: '10', status: 'in_progress' }));
  });

  it('check_suite: records an Actions suite of the default branch only', () => {
    const suite = { id: 10, status: 'completed', conclusion: 'success', head_branch: 'main', head_sha: SHA, app: { slug: 'github-actions' } };
    send('check_suite', { check_suite: suite });
    send('check_suite', { check_suite: { ...suite, head_branch: 'feature/pan-7' } });
    send('check_suite', { check_suite: { ...suite, app: { slug: 'other' } } });
    expect(sink.recordSuite.mock.calls).toEqual([['Eltmon/Overdeck', 'main', SHA, { id: '10', status: 'completed', conclusion: 'success' }]]);
  });

  it('workflow_run: names the workflow of the suite; a PR run from a fork\'s main is not main\'s CI', () => {
    const run = {
      id: 5, check_suite_id: 10, name: 'CI', path: '.github/workflows/ci.yml@refs/heads/main', event: 'push', status: 'completed', conclusion: 'success',
      head_branch: 'main', head_sha: SHA, html_url: 'https://github.com/eltmon/overdeck/actions/runs/5',
    };
    send('workflow_run', { workflow_run: { ...run, event: 'pull_request' } });
    expect(sink.recordSuite).not.toHaveBeenCalled();
    send('workflow_run', { workflow_run: run });
    expect(sink.recordSuite).toHaveBeenCalledWith('Eltmon/Overdeck', 'main', SHA, expect.objectContaining({ id: '10', name: 'CI', workflowPath: '.github/workflows/ci.yml' }));
  });

  it('push: records a commit of the default branch', () => {
    send('push', { ref: 'refs/heads/main', after: SHA });
    send('push', { ref: 'refs/heads/feature/pan-7', after: SHA });
    expect(sink.recordPush.mock.calls).toEqual([['Eltmon/Overdeck', 'main', SHA]]);
  });

  it('status: an older delivery never replaces a newer state of the same context', () => {
    send('pull_request', { action: 'opened', pull_request: pullRequest() });
    send('status', { sha: SHA, context: 'dagger', state: 'failure', updated_at: '2026-12-19T12:05:00Z' });
    send('status', { sha: SHA, context: 'dagger', state: 'pending', updated_at: '2026-12-19T12:04:00Z' });
    expect(pr()?.checks).toBe('red');
  });

  it('issues (labels too) and issue_comment: say when an issue changed, and not for a pull request (PAN-7396)', () => {
    send('issues', { action: 'edited', issue: { updated_at: '2026-12-19T12:00:00Z' } });
    send('issues', { action: 'labeled', issue: { updated_at: '2026-12-19T12:05:00Z' } });
    send('issue_comment', { action: 'created', issue: { updated_at: '2026-12-19T12:06:00Z', pull_request: {} } });
    expect(sink.issuesChanged.mock.calls).toEqual([['Eltmon/Overdeck', '2026-12-19T12:00:00Z'], ['Eltmon/Overdeck', '2026-12-19T12:05:00Z']]);
  });
});
