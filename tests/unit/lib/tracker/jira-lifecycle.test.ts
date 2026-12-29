import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TrackerError } from '../../../../src/lib/errors.js';

const { mockLoadProjectsConfig, mockCreateJiraTrackerForProject } = vi.hoisted(() => ({
  mockLoadProjectsConfig: vi.fn(),
  mockCreateJiraTrackerForProject: vi.fn(),
}));

vi.mock('../../../../src/lib/projects.js', () => ({
  getIssuePrefix: (config: { issue_prefix?: string }) => config.issue_prefix,
  loadProjectsConfig: mockLoadProjectsConfig,
}));

vi.mock('../../../../src/lib/tracker/factory.js', () => ({
  createJiraTrackerForProject: mockCreateJiraTrackerForProject,
}));

import {
  commentOnJiraIssue,
  linkJiraPullRequest,
  transitionJiraIssue,
} from '../../../../src/lib/tracker/jira-lifecycle.js';

function registerProject(tracker: string | undefined, statusOwner?: 'tracker') {
  mockLoadProjectsConfig.mockReturnValue(Effect.succeed({
    projects: { proj: { name: 'Proj', path: '/p', issue_prefix: 'PROJ', ...(tracker ? { tracker } : {}), ...(statusOwner ? { status_owner: statusOwner } : {}) } },
  }));
}

let warn: ReturnType<typeof vi.spyOn>;
let log: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  log.mockRestore();
});

describe('jira write seam', () => {
  it('resolves an error outcome instead of rejecting when the adapter fails', async () => {
    registerProject('jira');
    const failure = new TrackerError({ tracker: 'jira', operation: 'POST /rest/api/3/issue/PROJ-1/comment', message: 'Jira POST failed: 500' });
    mockCreateJiraTrackerForProject.mockReturnValue({
      addComment: () => Effect.fail(failure),
      linkPR: () => Effect.fail(failure),
      transitionToCanonical: () => Effect.fail(failure),
    });

    await expect(commentOnJiraIssue('PROJ-1', 'hi')).resolves.toEqual({ kind: 'error', message: 'Jira POST failed: 500' });
    await expect(linkJiraPullRequest('PROJ-1', 'https://github.com/o/r/pull/1')).resolves.toMatchObject({ kind: 'error' });
    await expect(transitionJiraIssue('PROJ-1', 'done')).resolves.toMatchObject({ kind: 'error' });
    expect(warn).toHaveBeenCalledWith('[jira] PROJ-1: comment failed: Jira POST failed: 500');
  });

  it('logs the wanted status and the available transitions on no-transition', async () => {
    registerProject('jira');
    const message = 'Jira PROJ-1: no transition reaches "Canceled" (available: Start → In Progress, Finish → Done); status left unchanged.';
    mockCreateJiraTrackerForProject.mockReturnValue({
      transitionToCanonical: () => Effect.succeed({ kind: 'no-transition', message }),
    });

    await expect(transitionJiraIssue('PROJ-1', 'canceled')).resolves.toEqual({ kind: 'no-transition', message });
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('"Canceled"');
    expect(line).toContain('Start → In Progress');
    expect(line).toContain('Finish → Done');
  });

  it('logs one ok line on success', async () => {
    registerProject('jira');
    mockCreateJiraTrackerForProject.mockReturnValue({ linkPR: () => Effect.void });

    await expect(linkJiraPullRequest('PROJ-1', 'https://github.com/o/r/pull/1')).resolves.toMatchObject({ kind: 'ok' });
    expect(log).toHaveBeenCalledWith('[jira] PROJ-1: link pull request ok');
  });

  it('returns not a Jira issue without building an adapter for other trackers', async () => {
    registerProject('linear');

    await expect(commentOnJiraIssue('PROJ-1', 'hi')).resolves.toEqual({ kind: 'error', message: 'not a Jira issue' });
    await expect(transitionJiraIssue('PROJ-1', 'done')).resolves.toEqual({ kind: 'error', message: 'not a Jira issue' });
    expect(mockCreateJiraTrackerForProject).not.toHaveBeenCalled();
  });

  it('returns not a Jira issue for an unregistered prefix', async () => {
    await expect(linkJiraPullRequest('NOPE-1', 'https://github.com/o/r/pull/1')).resolves.toEqual({ kind: 'error', message: 'not a Jira issue' });
    expect(mockCreateJiraTrackerForProject).not.toHaveBeenCalled();
  });

  // PAN-7108: status_owner: tracker — the transition is skipped, links and comments still go through.
  it('returns kept and makes no transitionToCanonical call for a kept project', async () => {
    registerProject('jira', 'tracker');
    const transitionToCanonical = vi.fn();
    mockCreateJiraTrackerForProject.mockReturnValue({ transitionToCanonical });

    await expect(transitionJiraIssue('PROJ-1', 'done')).resolves.toEqual({ kind: 'kept', message: 'PROJ-1: status left to Jira' });
    expect(transitionToCanonical).not.toHaveBeenCalled();
  });

  it('still links and comments on a kept project', async () => {
    registerProject('jira', 'tracker');
    mockCreateJiraTrackerForProject.mockReturnValue({ addComment: () => Effect.void, linkPR: () => Effect.void });

    await expect(commentOnJiraIssue('PROJ-1', 'hi')).resolves.toMatchObject({ kind: 'ok' });
    await expect(linkJiraPullRequest('PROJ-1', 'https://github.com/o/r/pull/1')).resolves.toMatchObject({ kind: 'ok' });
  });

  // CodeRabbit (thread 5039870518): disconnected/misconfigured Jira credentials
  // must never turn a skipped (kept) transition into a reported error.
  it('returns kept, never error, for a kept project even when the adapter construction would throw', async () => {
    registerProject('jira', 'tracker');
    mockCreateJiraTrackerForProject.mockImplementation(() => { throw new Error('JIRA_API_TOKEN not set'); });

    await expect(transitionJiraIssue('PROJ-1', 'done')).resolves.toEqual({ kind: 'kept', message: 'PROJ-1: status left to Jira' });
    expect(mockCreateJiraTrackerForProject).not.toHaveBeenCalled();
  });

  // PAN-7807: one of the projects that share the prefix says so, and the ticket has no home.
  it.each([['proj', 'other'], ['other', 'proj']])('sends nothing when only %s of the projects that share the prefix keeps its status', async (keeps, not) => {
    mockLoadProjectsConfig.mockReturnValue(Effect.succeed({
      projects: Object.fromEntries(['proj', 'other'].map((key) => [key, {
        name: key, path: `/${key}`, issue_prefix: 'PROJ', tracker: 'jira', ...(key === keeps ? { status_owner: 'tracker' } : {}),
      }])),
    }));
    expect(not).not.toBe(keeps);
    await expect(transitionJiraIssue('PROJ-1', 'done')).resolves.toEqual({ kind: 'kept', message: 'PROJ-1: status left to Jira' });
    expect(mockCreateJiraTrackerForProject).not.toHaveBeenCalled();
  });
});
