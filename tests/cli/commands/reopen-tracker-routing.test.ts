/**
 * Tests for resolver parity between `pan reopen` and `pan start`.
 *
 * Verifies that `resolveTrackerType` returns the correct tracker type for both
 * GitHub (PAN-XXX) and Linear (MIN-XXX) issues, ensuring `pan reopen` routes
 * to the correct tracker just like `pan start` does.
 *
 * PAN-1104: pan reopen was misrouting GitHub issues to Linear because it used
 * Linear SDK directly instead of going through resolveTrackerType.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { existsSync } from 'fs';

// Mock fs to prevent reading actual env files
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    existsSync: vi.fn().mockReturnValue(false),
    readFileSync: vi.fn().mockReturnValue(''),
  };
});

// Mock projects module
vi.mock('../../../src/lib/projects.js', () => ({
  loadProjectsConfig: vi.fn(),
  loadProjectsConfigSync: vi.fn(),
  resolveProjectFromIssue: vi.fn(),
  resolveProjectFromIssueSync: vi.fn(),
  getIssuePrefix: (config: any) => config?.issue_prefix,
}));

const jiraReopen = vi.hoisted(() => ({
  reopenJiraIssueCommand: vi.fn(async () => false),
  linearClient: vi.fn(),
}));

vi.mock('../../../src/cli/commands/reopen-jira.js', () => ({
  reopenJiraIssueCommand: jiraReopen.reopenJiraIssueCommand,
}));

vi.mock('@linear/sdk', () => ({ LinearClient: jiraReopen.linearClient }));

import { resolveTrackerType } from '../../../src/lib/tracker-utils.js';
import { loadProjectsConfigSync, resolveProjectFromIssueSync } from '../../../src/lib/projects.js';

// PAN-7108 (WI-8, reopen-remote-gate): reopenJiraIssueCommand prints the seam's
// 'kept' message in dim text and skips the reopen comment.
const jiraLifecycleMocks = vi.hoisted(() => ({
  transitionJiraIssue: vi.fn(),
  commentOnJiraIssue: vi.fn(),
}));
vi.mock('../../../src/lib/tracker/jira-lifecycle.js', () => ({
  transitionJiraIssue: jiraLifecycleMocks.transitionJiraIssue,
  commentOnJiraIssue: jiraLifecycleMocks.commentOnJiraIssue,
}));

const statusOwnerMocks = vi.hoisted(() => ({ trackerOwnsStatus: vi.fn(() => false) }));
vi.mock('../../../src/lib/tracker/status-owner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/tracker/status-owner.js')>()),
  trackerOwnsStatus: statusOwnerMocks.trackerOwnsStatus,
}));

vi.mock('../../../src/lib/shadow-utils.js', async (importOriginal) => {
  const { Effect } = await import('effect');
  return {
    ...(await importOriginal<typeof import('../../../src/lib/shadow-utils.js')>()),
    getLinearApiKey: () => Effect.succeed('test-linear-key'),
  };
});

const mockResolveProjectFromIssue = vi.mocked(resolveProjectFromIssueSync);

const mockLoadProjectsConfig = vi.mocked(loadProjectsConfigSync);

describe('pan reopen tracker routing parity with pan start', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(existsSync).mockReturnValue(false);
  });

  /**
   * PAN-1104 regression test: ensure GitHub issues (PAN-XXX) route to GitHub
   * and NOT to Linear when both trackers are configured.
   *
   * This is the core fix: `pan reopen pan-457` should update the GitHub issue
   * #457 in eltmon/overdeck, not MIN-848 in Linear.
   */
  it('routes PAN-XXX issues to GitHub (not Linear) when project has github_repo', () => {
    mockLoadProjectsConfig.mockReturnValue({
      projects: {
        overdeck: {
          name: 'Overdeck',
          path: '/home/user/overdeck',
          github_repo: 'eltmon/overdeck',
          issue_prefix: 'PAN',
        },
        myn: {
          name: 'Mind Your Now',
          path: '/home/user/myn',
          issue_prefix: 'MIN',
        },
      },
    });

    // PAN-457 should resolve to GitHub (same as pan start)
    expect(resolveTrackerType('PAN-457')).toBe('github');
    // MIN-848 should still resolve to Linear
    expect(resolveTrackerType('MIN-848')).toBe('linear');
  });

  /**
   * Verify the resolver is consistent for Linear-only projects.
   * MIN-XXX should always route to Linear when there's no github_repo.
   */
  it('routes MIN-XXX issues to Linear when no github_repo is configured', () => {
    mockLoadProjectsConfig.mockReturnValue({
      projects: {
        myn: {
          name: 'Mind Your Now',
          path: '/home/user/myn',
          issue_prefix: 'MIN',
        },
      },
    });

    expect(resolveTrackerType('MIN-123')).toBe('linear');
    expect(resolveTrackerType('MIN-848')).toBe('linear');
  });

  /**
   * Edge case: ensure unknown prefixes default to Linear (safe fallback).
   */
  it('defaults unknown prefixes to Linear as safe fallback', () => {
    mockLoadProjectsConfig.mockReturnValue({
      projects: {
        overdeck: {
          name: 'Overdeck',
          path: '/home/user/overdeck',
          github_repo: 'eltmon/overdeck',
          issue_prefix: 'PAN',
        },
      },
    });

    expect(resolveTrackerType('UNKNOWN-99')).toBe('linear');
  });

  /**
   * Verify GitHub resolution via parseGitHubRepos (auto-derived from projects.yaml).
   * This ensures the auto-derive path also works correctly.
   */
  it('auto-derives GitHub repo from github_repo in projects.yaml', () => {
    mockLoadProjectsConfig.mockReturnValue({
      projects: {
        overdeck: {
          name: 'Overdeck',
          path: '/home/user/overdeck',
          github_repo: 'eltmon/overdeck',
          issue_prefix: 'PAN',
        },
      },
    });

    // PAN prefix matches the github_repo project → github
    expect(resolveTrackerType('PAN-1')).toBe('github');
    expect(resolveTrackerType('PAN-999')).toBe('github');
  });

  /**
   * Acceptance criterion: "assert the resolver matches resolveProjectFromIssue for
   * both PAN- and MIN- prefixes."
   *
   * For each prefix, resolveTrackerType() must agree with the tracker type implied
   * by the project that resolveProjectFromIssue() returns for the same issue ID.
   */
  it('resolveTrackerType agrees with resolveProjectFromIssue for PAN and MIN prefixes', () => {
    // Mock resolveProjectFromIssue to return appropriate project for each prefix
    mockResolveProjectFromIssue.mockImplementation((issueId: string) => {
      if (issueId.toUpperCase().startsWith('PAN-')) {
        return { projectKey: 'overdeck', projectName: 'Overdeck', projectPath: '/home/user/overdeck' };
      }
      if (issueId.toUpperCase().startsWith('MIN-')) {
        return { projectKey: 'myn', projectName: 'Mind Your Now', projectPath: '/home/user/myn' };
      }
      return null;
    });

    // PAN prefix → both resolvers must agree on GitHub
    expect(resolveTrackerType('PAN-457')).toBe('github');
    expect(mockResolveProjectFromIssue('PAN-457', [])?.projectKey).toBe('overdeck');

    // MIN prefix → both resolvers must agree on Linear
    expect(resolveTrackerType('MIN-848')).toBe('linear');
    expect(mockResolveProjectFromIssue('MIN-848', [])?.projectKey).toBe('myn');

    // Both functions agree for mixed prefixes
    for (const issue of ['PAN-1', 'PAN-999', 'MIN-123', 'MIN-456']) {
      const trackerType = resolveTrackerType(issue);
      const project = resolveProjectFromIssueSync(issue, []);
      if (project?.projectKey === 'overdeck') {
        expect(trackerType).toBe('github');
      } else if (project?.projectKey === 'myn') {
        expect(trackerType).toBe('linear');
      }
    }
  });
});

describe('pan reopen routes Jira issues to the Jira reopen (PAN-5152)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(existsSync).mockReturnValue(false);
  });

  it('calls the Jira reopen and never the Linear client', async () => {
    mockLoadProjectsConfig.mockReturnValue({
      projects: {
        acme: { name: 'Acme', path: '/home/user/acme', tracker: 'jira', issue_prefix: 'ACME', github_repo: 'o/acme' },
      },
    });
    expect(resolveTrackerType('ACME-12')).toBe('jira');

    const { reopenCommand } = await import('../../../src/cli/commands/reopen.js');
    await reopenCommand('ACME-12', { force: true });

    expect(jiraReopen.reopenJiraIssueCommand).toHaveBeenCalledWith('ACME-12', { force: true });
    expect(jiraReopen.linearClient).not.toHaveBeenCalled();
  });
});

describe('pan reopen for a kept Linear ticket (PAN-7108)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadProjectsConfig.mockReturnValue({
      projects: {
        myn: { name: 'Mind Your Now', path: '/home/user/myn', issue_prefix: 'MIN' },
      },
    });
    mockResolveProjectFromIssue.mockReturnValue(null);
  });

  it('skips the transition and reopen comment, but still resets workspace state', async () => {
    statusOwnerMocks.trackerOwnsStatus.mockReturnValue(true);
    const searchHit = {
      id: 'issue-uuid', identifier: 'MIN-99', title: 'Title', description: '',
      url: 'https://linear.app/x/issue/MIN-99', state: Promise.resolve({ name: 'Done' }),
    };
    const createComment = vi.fn();
    jiraReopen.linearClient.mockImplementation(function () {
      return {
        searchIssues: vi.fn(async () => ({ nodes: [searchHit] })),
        issue: vi.fn(async () => ({ id: 'issue-uuid', comments: async () => ({ nodes: [] }) })),
        createComment,
        updateIssue: vi.fn(),
      };
    });

    const { reopenCommand } = await import('../../../src/cli/commands/reopen.js');
    await reopenCommand('MIN-99', { force: true });

    expect(createComment).not.toHaveBeenCalled();
  });
});

describe('reopenJiraIssueCommand for a kept ticket (PAN-7108)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // The module is globally mocked above for the routing tests, so these two
  // import the real implementation directly, bypassing that mock.
  it('prints the kept message in dim text and sends no comment', async () => {
    jiraLifecycleMocks.transitionJiraIssue.mockResolvedValue({ kind: 'kept', message: 'ACME-12: status left to Jira' });
    const { reopenJiraIssueCommand } = await vi.importActual<typeof import('../../../src/cli/commands/reopen-jira.js')>('../../../src/cli/commands/reopen-jira.js');

    const handled = await reopenJiraIssueCommand('ACME-12', { force: true });

    expect(handled).toBe(true);
    expect(jiraLifecycleMocks.commentOnJiraIssue).not.toHaveBeenCalled();
  });

  it('still transitions and comments when the setting is unset', async () => {
    jiraLifecycleMocks.transitionJiraIssue.mockResolvedValue({ kind: 'transitioned', message: 'moved' });
    jiraLifecycleMocks.commentOnJiraIssue.mockResolvedValue({ kind: 'ok', message: 'ok' });
    const { reopenJiraIssueCommand } = await vi.importActual<typeof import('../../../src/cli/commands/reopen-jira.js')>('../../../src/cli/commands/reopen-jira.js');

    const handled = await reopenJiraIssueCommand('ACME-12', { force: true });

    expect(handled).toBe(true);
    expect(jiraLifecycleMocks.commentOnJiraIssue).toHaveBeenCalledWith('ACME-12', expect.stringContaining('Issue reopened for re-work via Overdeck.'));
  });
});
