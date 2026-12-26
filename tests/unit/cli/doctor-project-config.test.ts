/** PAN-4264 Work Item 21: pan doctor names projects with no resolvable tracker. */
import { describe, expect, it } from 'vitest';

import { checkProjectTrackerConfig, checkProjectTrackerConflict, checkStaleProjectTargets } from '../../../src/cli/commands/doctor-project-config.js';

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
