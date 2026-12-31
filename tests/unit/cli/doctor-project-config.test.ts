/** PAN-4264 Work Item 21: pan doctor names projects with no resolvable tracker. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { checkIssuesRepos, checkProjectTrackerConfig, checkProjectTrackerConflict, checkStaleProjectTargets } from '../../../src/cli/commands/doctor-project-config.js';

describe('checkProjectTrackerConfig (PAN-4264)', () => {
  it('warns naming each project with no tracker', () => {
    const result = checkProjectTrackerConfig(() => [
      { key: 'overdeck', config: { name: 'Overdeck', path: '/o', github_repo: 'eltmon/overdeck' } },
      { key: 'orca', config: { name: 'orca', path: '/orca' } },
      { key: 'puzzdom', config: { name: 'puzzdom', path: '/puzzdom' } },
    ]);
    expect(result.status).toBe('warn');
    expect(result.message).toContain('orca, puzzdom');
    expect(result.message).not.toContain('Overdeck');
    expect(result.fix).toContain('projects.yaml');
  });

  it('is ok when every project resolves a tracker', () => {
    expect(checkProjectTrackerConfig(() => [
      { key: 'myn', config: { name: 'MYN', path: '/m', issue_prefix: 'MIN' } },
    ]).status).toBe('ok');
  });
});

describe('checkStaleProjectTargets (PAN-6697)', () => {
  const listProjects = () => [{ key: 'repo', config: { name: 'repo', path: '/repo' } }];

  it('is ok with "No stale project targets" when none are stale', () => {
    const result = checkStaleProjectTargets(listProjects, () => []);
    expect(result.status).toBe('ok');
    expect(result.message).toBe('No stale project targets');
  });

  it('warns naming the project and path, with a fix command, for a stale target', () => {
    const result = checkStaleProjectTargets(listProjects, () => [
      { projectKey: 'repo', path: '/gone', isPrimary: false },
    ]);
    expect(result.status).toBe('warn');
    expect(result.message).toContain('repo: /gone');
    expect(result.fix).toContain('pan project remove-target repo --path /gone');
  });

  it('ends the fix line with --primary for a stale primary target', () => {
    const result = checkStaleProjectTargets(listProjects, () => [
      { projectKey: 'repo', path: '/gone', isPrimary: true },
    ]);
    expect(result.fix).toMatch(/--primary$/);
  });

  it('warns with a "Could not read project targets" message instead of throwing when findStale throws', () => {
    const result = checkStaleProjectTargets(listProjects, () => {
      throw new Error('db locked');
    });
    expect(result.status).toBe('warn');
    expect(result.message.startsWith('Could not read project targets')).toBe(true);
    expect(result.message).toContain('db locked');
    expect(result.fix).toBeUndefined();
  });
});

describe('checkProjectTrackerConflict (PAN-7293)', () => {
  const project = (config: object) => () => [{ key: 'app', config: { name: 'App', path: '/p', github_repo: 'acme/app', ...config } as never }];

  it('names a project that says Linear while its issues are read from GitHub, with both ways out', () => {
    const result = checkProjectTrackerConflict(project({ tracker: 'linear' }));
    expect(result.status).toBe('warn');
    expect(result.message).toContain('app names Linear as its tracker, but Overdeck reads its issues from GitHub (acme/app)');
    expect(result.message).toContain('`tracker: github`');
    expect(result.message).toContain('`status_owner: tracker`');
  });

  it.each([{ tracker: 'github' }, {}, { tracker: 'linear', status_owner: 'tracker' }, { tracker: 'jira' }, { tracker: 'linear', github_repo: undefined }])('is satisfied with %j', (config) => {
    expect(checkProjectTrackerConflict(project(config)).status).toBe('ok');
  });
});

describe('checkIssuesRepos (PAN-8020)', () => {
  const app = (extra: object = {}) => ({ name: 'App', path: '/p', issue_prefix: 'ABC', github_repo: 'o/code', issues_repo: 'o/tickets', ...extra });
  const check = (projects: Record<string, object>) => checkIssuesRepos(() => Object.entries(projects).map(([key, config]) => ({ key, config: config as never })));

  it('prints nothing for projects that use it correctly or not at all', () => {
    expect(check({ app: app(), web: app({ issue_prefix: 'WEB', issues_repo: undefined, github_repo: 'o/web' }) })).toEqual([]);
  });

  it('prints one line per project for a wrong, an ignored and a shared one', () => {
    const results = check({
      wrong: app({ issue_prefix: 'WR', issues_repo: 'tickets' }),
      ignored: app({ issue_prefix: 'IG', tracker: 'jira' }),
      one: app({ issue_prefix: 'ONE' }),
      two: app({ issue_prefix: 'TWO' }),
    });
    expect(results.map(({ status, message }) => [status, message.split(':')[0]])).toEqual([['error', 'wrong'], ['warn', 'ignored'], ['error', 'one'], ['error', 'two']]);
  });

  it('names the workspaces that are older than the setting', () => {
    const path = mkdtempSync(join(tmpdir(), 'doctor-issues-repo-'));
    try {
      for (const name of ['feature-abc-12', 'feature-abc-7-strike', 'feature-old-3', 'main']) mkdirSync(join(path, 'workspaces', name, 'src'), { recursive: true });
      expect(check({ app: app({ path }) })).toMatchObject([{ status: 'error', message: expect.stringMatching(/^app: ABC-12, ABC-7 have workspaces/), fix: expect.stringContaining('Remove those workspaces') }]);
      mkdirSync(join(path, 'workspaces', 'feature-abc-12', '.overdeck'));
      writeFileSync(join(path, 'workspaces', 'feature-abc-12', '.overdeck', 'tickets-repository'), JSON.stringify({ repository: app({ path }).issues_repo, createdAt: '2026-12-30T00:00:00.000Z' }));
      expect(check({ app: app({ path }) })).toMatchObject([{ message: expect.stringMatching(/^app: ABC-7 has a workspace/) }]);
      expect(check({ app: app({ path, issues_repo: undefined }) })).toEqual([]);
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
  });
});
