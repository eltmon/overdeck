import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { JiraTracker } from '../../../../lib/tracker/jira.js';

const { mockFindJiraProjectsAsync, mockCreateJiraTrackerForProject } = vi.hoisted(() => ({
  mockFindJiraProjectsAsync: vi.fn(),
  mockCreateJiraTrackerForProject: vi.fn(),
}));

vi.mock('../../../../lib/tracker/tracker-projects.js', () => ({
  findJiraProjectsAsync: mockFindJiraProjectsAsync,
}));

vi.mock('../../../../lib/tracker/factory.js', () => ({
  createJiraTrackerForProject: mockCreateJiraTrackerForProject,
}));

import { withDeliberateLane } from '../../../../lib/network/network-call.js';
import { NOTHING_RESTS, setResting } from '../../../../lib/projects/resting.js';
import { fetchJiraDashboardIssues } from '../jira-issue-poller.js';
import { seedSharedPrefix } from '../../../../../tests/helpers/shared-prefix.js';

// Built at runtime so push protection never sees a token-shaped literal (NFR-3).
const fakeToken = ['fake', 'jira', 'token'].join('-');

const rawIssue = (key: string, status: string) => ({
  id: `id-${key}`,
  key,
  fields: {
    summary: `Summary of ${key}`,
    description: 'Body',
    status: { name: status, statusCategory: { key: 'indeterminate' } },
    labels: ['backend'],
    priority: { name: 'High' },
    created: '2026-11-01T10:00:00.000+0000',
    updated: '2026-11-02T10:00:00.000+0000',
  },
});

function stubTracker(issues: unknown[], status = 200): JiraTracker {
  const fetchImpl: typeof fetch = async () =>
    new Response(JSON.stringify({ issues, total: issues.length }), { status });
  return new JiraTracker({
    credentials: { token: fakeToken, site: 'https://jira.example.com' },
    projectKey: 'PROJ',
    project: { deployment: 'datacenter', status_map: { in_review: 'Code Review' } },
    fetchImpl,
  });
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  setResting(NOTHING_RESTS, 0);
  warn.mockRestore();
});

describe('fetchJiraDashboardIssues', () => {
  it('maps Jira issues to dashboard rows with their canonical status', async () => {
    mockFindJiraProjectsAsync.mockResolvedValue([{ key: 'proj', config: { name: 'Proj', path: '/p', tracker: 'jira', issue_prefix: 'PROJ' } }]);
    mockCreateJiraTrackerForProject.mockReturnValue(stubTracker([rawIssue('PROJ-1', 'In Progress'), rawIssue('PROJ-2', 'Code Review')]));

    const { rows } = await fetchJiraDashboardIssues();
    expect(rows.map(row => [row.identifier, row.canonicalStatus, row.status, row.source])).toEqual([
      ['PROJ-1', 'in_progress', 'In Progress', 'jira'],
      ['PROJ-2', 'in_review', 'In Review', 'jira'],
    ]);
    expect(rows[0]).toMatchObject({
      id: 'jira-id-PROJ-1',
      state: 'in_progress',
      rawTrackerState: 'In Progress',
      priority: 2,
      labels: ['backend'],
      url: 'https://jira.example.com/browse/PROJ-1',
      project: { id: 'jira-proj', name: 'Proj', color: '#2684FF', icon: 'jira' },
    });
  });

  it('keeps the other projects, and the known rows of the one that fails', async () => {
    mockFindJiraProjectsAsync.mockResolvedValue([
      { key: 'broken', config: { name: 'Broken', path: '/b', tracker: 'jira', issue_prefix: 'BRK' } },
      { key: 'proj', config: { name: 'Proj', path: '/p', tracker: 'jira', issue_prefix: 'PROJ' } },
    ]);
    mockCreateJiraTrackerForProject.mockImplementation((key: string) =>
      key === 'broken' ? stubTracker([], 500) : stubTracker([rawIssue('PROJ-1', 'In Progress')]));

    const known = [{ identifier: 'BRK-7', project: { id: 'jira-broken' } }, { identifier: 'PROJ-9', project: { id: 'jira-proj' } }];
    const { rows, failures } = await fetchJiraDashboardIssues(known);
    expect(rows.map(row => row.identifier)).toEqual(['BRK-7', 'PROJ-1']);
    expect(failures).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[jira-poll\] broken: /));
  });

  it('does not ask for a project that rests, which keeps its rows, until a person wants to know (PAN-7684)', async () => {
    mockFindJiraProjectsAsync.mockResolvedValue(['resting', 'awake'].map((key) => ({ key, config: { name: key, path: `/${key}`, tracker: 'jira' } })));
    mockCreateJiraTrackerForProject.mockImplementation((key: string) => stubTracker([rawIssue(`${key.toUpperCase()}-1`, 'In Progress')]));
    setResting({ projects: ['resting'], repositories: [], linear: false }, 24 * 60 * 60_000);
    const known = [{ identifier: 'RESTING-7', project: { id: 'jira-resting' } }, { identifier: 'AWAKE-7', project: { id: 'jira-awake' } }];

    const { rows, failures, leftOut } = await fetchJiraDashboardIssues(known);
    expect(leftOut).toEqual(['resting']);
    expect(rows.map((row) => row.identifier)).toEqual(['RESTING-7', 'AWAKE-1']);
    expect(failures).toEqual([]);
    expect(mockCreateJiraTrackerForProject.mock.calls.map(([key]) => key)).toEqual(['awake']);

    const asked = await withDeliberateLane(() => fetchJiraDashboardIssues(known));
    expect(asked.rows.map((row) => row.identifier)).toEqual(['RESTING-1', 'AWAKE-1']);
    expect(asked.leftOut).toEqual([]);
  });

  it('logs and skips a project whose tracker cannot be built', async () => {
    mockFindJiraProjectsAsync.mockResolvedValue([{ key: 'nokey', config: { name: 'No key', path: '/n', tracker: 'jira' } }]);
    mockCreateJiraTrackerForProject.mockImplementation(() => { throw new Error('Project nokey has no issue_prefix'); });

    await expect(fetchJiraDashboardIssues()).resolves.toMatchObject({ rows: [], failures: [expect.any(Error)] });
    expect(warn).toHaveBeenCalledWith('[jira-poll] nokey: Project nokey has no issue_prefix');
  });

  describe('projects that share a prefix (PAN-7807)', () => {
    const keys = ['monolith', 'shared-lib', 'analytics', 'assistant'];
    const config = { tracker: 'jira' as const, issue_prefix: 'ACME' };
    let cleanup: () => void;
    beforeEach(() => {
      cleanup = seedSharedPrefix(Object.fromEntries(keys.map((key) => [key, config])), { 'ACME-3': 'monolith', 'ACME-6': 'shared-lib' });
      mockFindJiraProjectsAsync.mockResolvedValue(keys.map((key) => ({ key, config: { name: key, path: `/nowhere/${key}`, ...config } })));
    });
    afterEach(() => cleanup());
    const projects = (rows: Array<Record<string, unknown>>) => rows.map((row) => [row.identifier, (row.project as { id: string }).id, (row.project as { name: string }).name]);

    it('asks once, and each ticket has one row under its home', async () => {
      mockCreateJiraTrackerForProject.mockReturnValue(stubTracker(['ACME-3', 'ACME-6', 'ACME-7'].map((key) => rawIssue(key, 'In Progress'))));
      const { rows, leftOut } = await fetchJiraDashboardIssues();
      expect(mockCreateJiraTrackerForProject).toHaveBeenCalledTimes(1);
      expect(projects(rows)).toEqual([['ACME-3', 'jira-monolith', 'monolith'], ['ACME-6', 'jira-shared-lib', 'shared-lib'], ['ACME-7', 'jira-ACME', 'ACME']]);
      expect(leftOut).toEqual([]);

      mockCreateJiraTrackerForProject.mockImplementation(() => { throw new Error('down'); });
      const kept = await fetchJiraDashboardIssues(rows);
      expect(projects(kept.rows)).toEqual(projects(rows));
      expect(kept.failures).toHaveLength(1);
    });

    it('asks through the first project that does not rest, and leaves them out when all rest', async () => {
      mockCreateJiraTrackerForProject.mockReturnValue(stubTracker([rawIssue('ACME-3', 'In Progress')]));
      setResting({ projects: ['monolith'], repositories: [], linear: false }, 60_000);
      expect((await fetchJiraDashboardIssues()).leftOut).toEqual([]);
      expect(mockCreateJiraTrackerForProject.mock.calls[0]![0]).toBe('shared-lib');
      setResting({ projects: keys, repositories: [], linear: false }, 60_000);
      expect((await fetchJiraDashboardIssues()).leftOut).toEqual(keys);
      expect(mockCreateJiraTrackerForProject).toHaveBeenCalledTimes(1);
    });
  });
});
