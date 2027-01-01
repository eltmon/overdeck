/** PAN-8361: one door for a comment on an issue of any tracker. */
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  responsibility: vi.fn(),
  gathered: vi.fn(),
  type: vi.fn(),
  githubWrite: vi.fn(),
  addComment: vi.fn(),
  tracker: vi.fn(),
}));
vi.mock('../../projects/responsible.js', () => ({ issueResponsibility: mocks.responsibility }));
vi.mock('../ticket-status-owner.js', () => ({ trackerOwnsTicketStatus: mocks.gathered }));
vi.mock('../../tracker-utils.js', () => ({ resolveTrackerType: mocks.type }));
vi.mock('../github-issue-write.js', () => ({ githubIssueWrite: mocks.githubWrite }));
vi.mock('../issue-tracker.js', () => ({ trackerForIssue: mocks.tracker }));

import { GitHubApiError, LinearApiError, TrackerError } from '../../errors.js';
import { NetworkPausedError } from '../../network/network-call.js';
import { IssueNotFoundError, TrackerAuthError } from '../interface.js';
import { commentOnIssue, issueCommentRefusal } from '../issue-comment.js';

beforeEach(() => {
  mocks.responsibility.mockReset().mockReturnValue({ ours: true });
  mocks.gathered.mockReset().mockReturnValue(false);
  mocks.type.mockReset().mockReturnValue('github');
  mocks.githubWrite.mockReset().mockResolvedValue({ may: true });
  mocks.addComment.mockReset().mockReturnValue(Effect.succeed({ id: '1' }));
  mocks.tracker.mockReset().mockReturnValue({ addComment: mocks.addComment });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('issueCommentRefusal', () => {
  it('names the first rule that holds: not ours, gathered, GitLab', () => {
    mocks.type.mockReturnValue('gitlab');
    mocks.gathered.mockReturnValue(true);
    mocks.responsibility.mockReturnValue({ ours: false, reason: 'another dashboard is responsible' });
    expect(issueCommentRefusal('PAN-1')).toBe('another dashboard is responsible');
    mocks.responsibility.mockReturnValue({ ours: true });
    expect(issueCommentRefusal('PAN-1')).toMatch(/^PAN-1 was gathered/);
    mocks.gathered.mockReturnValue(false);
    expect(issueCommentRefusal('PAN-1')).toMatch(/GitLab/);
    mocks.type.mockReturnValue('jira');
    expect(issueCommentRefusal('PAN-1')).toBeNull();
  });
});

describe('commentOnIssue', () => {
  it.each([
    ['of another dashboard', () => mocks.responsibility.mockReturnValue({ ours: false, reason: 'not ours' }), 'not ours'],
    ['that was gathered', () => mocks.gathered.mockReturnValue(true), 'gathered'],
    ['on GitLab', () => mocks.type.mockReturnValue('gitlab'), 'GitLab'],
    ['that githubIssueWrite refuses', () => mocks.githubWrite.mockResolvedValue({ may: false, kind: 'other', reason: '#1 is a pull request' }), '#1 is a pull request'],
  ])('asks no tracker for an issue %s', async (_name, refuse, reason) => {
    refuse();
    expect(await commentOnIssue('PAN-1', 'text')).toEqual({ ok: false, uncertain: false, refused: true, error: expect.stringContaining(reason) });
    expect(mocks.tracker).not.toHaveBeenCalled();
    expect(mocks.addComment).not.toHaveBeenCalled();
  });

  it('does not call it a refusal when GitHub could not be asked whether this is the issue', async () => {
    mocks.githubWrite.mockResolvedValue({ may: false, kind: 'unknown', reason: 'it could not check' });
    expect(await commentOnIssue('PAN-1', 'text')).toEqual({ ok: false, uncertain: false, error: 'it could not check' });
    expect(mocks.addComment).not.toHaveBeenCalled();
  });

  it('sends one comment through the tracker of the issue, without the secret in it', async () => {
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    expect(await commentOnIssue('pan-1', `**Answer:** use ${secret}`)).toEqual({ ok: true });
    expect(mocks.tracker).toHaveBeenCalledWith('pan-1');
    expect(mocks.addComment).toHaveBeenCalledTimes(1);
    const [id, body] = mocks.addComment.mock.calls[0]!;
    expect(id).toBe('pan-1');
    expect(body).toContain('**Answer:** use ');
    expect(body).not.toContain(secret);
  });

  it('asks the GitHub rule only for a GitHub issue', async () => {
    mocks.type.mockReturnValue('linear');
    expect(await commentOnIssue('MIN-1', 'text')).toEqual({ ok: true });
    expect(mocks.githubWrite).not.toHaveBeenCalled();
  });

  it('is uncertain when the tracker does not answer within 15 s', async () => {
    vi.useFakeTimers();
    mocks.addComment.mockReturnValue(Effect.never);
    const result = commentOnIssue('PAN-1', 'text');
    await vi.advanceTimersByTimeAsync(14_999);
    const early = await Promise.race([result, Promise.resolve('waiting')]);
    expect(early).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ ok: false, uncertain: true, error: 'the tracker did not answer within 15 seconds' });
  });

  const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  it.each([
    ['a lost connection', new GitHubApiError({ operation: 'addComment', status: 500, message: 'socket hang up', cause: Object.assign(new Error('socket hang up'), { status: 500, cause: reset }) })],
    ['a 5xx of GitHub', new GitHubApiError({ operation: 'addComment', status: 502, message: 'Bad Gateway', cause: Object.assign(new Error('Bad Gateway'), { status: 502, response: {} }) })],
    ['a 5xx of Linear', new LinearApiError({ operation: 'addComment', message: 'GraphQL Error (Code: 503)', cause: Object.assign(new Error('x'), { response: { status: 503 } }) })],
    ['a 5xx of Rally', new TrackerError({ tracker: 'rally', operation: 'create', message: 'Rally API create failed: 503 Service Unavailable' })],
    ['an answer of Rally that cannot be read', new TrackerError({ tracker: 'rally', operation: 'create:parse', message: 'x', cause: new SyntaxError('x') })],
    ['a lost connection of Jira', new TrackerError({ tracker: 'jira', operation: 'POST', message: 'Jira POST failed: network error' })],
  ])('is uncertain after %s', async (_name, error) => {
    mocks.addComment.mockReturnValue(Effect.fail(error));
    expect(await commentOnIssue('PAN-1', 'text')).toMatchObject({ ok: false, uncertain: true });
  });

  it.each([
    ['a 4xx', new GitHubApiError({ operation: 'addComment', status: 403, message: 'Resource not accessible', cause: Object.assign(new Error('x'), { status: 403, response: {} }) })],
    ['an unknown issue', new IssueNotFoundError({ id: 'PAN-1', tracker: 'jira' })],
    ['a refused sign-in', new TrackerAuthError({ tracker: 'jira', message: 'Reconnect Jira' })],
    ['a request that our own door held back', new GitHubApiError({ operation: 'addComment', status: 500, message: 'paused', cause: new NetworkPausedError('api.github.com', 'offline', 1_800_000_000_000) })],
  ])('is certain after %s', async (_name, error) => {
    mocks.addComment.mockReturnValue(Effect.fail(error));
    const result = await commentOnIssue('PAN-1', 'text');
    expect(result).toMatchObject({ ok: false, uncertain: false });
    expect((result as { error: string }).error).not.toBe('');
  });

  it('never rejects, also when the tracker cannot be built or a rule throws', async () => {
    mocks.tracker.mockImplementation(() => { throw new Error('Token not found'); });
    expect(await commentOnIssue('PAN-1', 'text')).toEqual({ ok: false, uncertain: false, error: 'Token not found' });
    mocks.responsibility.mockImplementation(() => { throw new Error('projects.yaml'); });
    expect(await commentOnIssue('PAN-1', 'text')).toEqual({ ok: false, uncertain: false, error: 'projects.yaml' });
  });
});
