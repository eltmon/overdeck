/** PAN-8020: `issuesRepo` of a registered project, and the links that the dashboard makes of it. */
import { mkdirSync, rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { parseTrackerIssueUrl, resolveTrackerIssueId } from '@overdeck/contracts';

import { OVERDECK_HOME } from '../../../../lib/paths.js';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig, type ProjectConfig } from '../../../../lib/projects.js';
import { registeredProjectRows } from '../misc/meta.js';

const rows = (extra: Partial<ProjectConfig>) => {
  mkdirSync(OVERDECK_HOME, { recursive: true });
  saveProjectsConfig({ projects: { app: { name: 'App', path: '/nowhere/app', issue_prefix: 'ABC', github_repo: 'o/code', ...extra } } });
  return registeredProjectRows();
};
const idOf = (repository: string, projects: ReturnType<typeof rows>) => resolveTrackerIssueId(parseTrackerIssueUrl(`https://github.com/${repository}/issues/12`)!, projects);

afterEach(() => rmSync(PROJECTS_CONFIG_FILE, { force: true }));

describe('GET /api/registered-projects', () => {
  it('names the tickets repository of a split project, and a link to it opens the ticket', () => {
    const split = rows({ issues_repo: 'o/tickets' });
    expect(split).toMatchObject([{ key: 'app', githubRepo: 'o/code', issuesRepo: 'o/tickets', tracker: 'github' }]);
    expect(idOf('o/tickets', split)).toBe('ABC-12');
    expect(idOf('o/code', split)).toBeNull();
  });

  it('says null for every other project, whose links stay as they were', () => {
    for (const extra of [{}, { issues_repo: 'O/Code' }, { issues_repo: 'o/tickets', tracker: 'linear' as const, status_owner: 'tracker' as const }]) expect(rows(extra)).toMatchObject([{ issuesRepo: null }]);
    expect(idOf('o/code', rows({}))).toBe('ABC-12');
  });

  it('opens no ticket at all while issues_repo is wrong', () => {
    const wrong = rows({ issues_repo: 'tickets' });
    expect(wrong).toMatchObject([{ issuesRepo: '' }]);
    expect(idOf('o/code', wrong)).toBeNull();
  });
});
