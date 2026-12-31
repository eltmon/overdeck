/** PAN-8088: what `GET /api/registered-projects` sends to tell the address of an own issue. */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseTrackerIssueUrl, resolveTrackerIssueId } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { listProjects, trackerKeys } = vi.hoisted(() => ({ listProjects: vi.fn(), trackerKeys: { jiraBaseUrl: undefined as string | undefined } }));

vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../lib/projects.js')>(),
  listProjectsSync: listProjects,
}));
vi.mock('../../../../lib/config-yaml.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../lib/config-yaml.js')>(),
  loadConfigSync: () => ({ config: { trackerKeys } }),
}));

import { jiraBindingsPath } from '../../../../lib/tracker/jira-bindings.js';
import { registeredProjectRows } from '../misc/meta.js';

let home = '';
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'overdeck-project-rows-'));
  vi.stubEnv('OVERDECK_HOME', home);
  trackerKeys.jiraBaseUrl = undefined;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function withProjects(projects: Record<string, Record<string, unknown>>): void {
  listProjects.mockReturnValue(Object.entries(projects).map(([key, config]) => ({ key, config: { name: key, path: `/p/${key}`, ...config } })));
}

describe('registeredProjectRows', () => {
  it('names a folder without Git, and says nothing for a repository or a missing folder (PAN-8091)', async () => {
    await mkdir(join(home, 'notes'));
    await mkdir(join(home, 'app', '.git'), { recursive: true });
    withProjects({ notes: { path: join(home, 'notes') }, app: { path: join(home, 'app') }, gone: { path: join(home, 'gone') } });

    const rows = registeredProjectRows();

    expect(rows[0]).toMatchObject({ key: 'notes', plainFolder: true });
    for (const row of rows.slice(1)) expect(row).not.toHaveProperty('plainFolder');
  });

  it('own-issue-address.ac4: says GitHub for a linear project that reads its issues there', () => {
    withProjects({ lex: { issue_prefix: 'LEX', tracker: 'linear', github_repo: 'eltmon/lexerra' } });

    const rows = registeredProjectRows();

    expect(rows[0]).toMatchObject({ tracker: 'linear', issueTracker: 'github' });
    expect(rows[0]).not.toHaveProperty('jiraSite');
    const resolve = (url: string) => resolveTrackerIssueId(parseTrackerIssueUrl(url)!, rows);
    expect(resolve('https://github.com/eltmon/lexerra/issues/1')).toBe('LEX-1');
    expect(resolve('https://linear.app/x/issue/LEX-1')).toBeNull();
  });

  it('own-issue-address.ac5: gives a Jira project its own site, else the one of Settings', () => {
    trackerKeys.jiraBaseUrl = 'https://settings.atlassian.net/';
    withProjects({
      own: { issue_prefix: 'ABC', tracker: 'jira', jira: { site: 'https://someone@host.example/jira/' } },
      settings: { issue_prefix: 'DEF', tracker: 'jira' },
    });

    expect(registeredProjectRows().map(({ issueTracker, jiraSite }) => ({ issueTracker, jiraSite }))).toEqual([
      { issueTracker: 'jira', jiraSite: 'https://host.example/jira' },
      { issueTracker: 'jira', jiraSite: 'https://settings.atlassian.net' },
    ]);
  });

  it('own-issue-address.ac5: still lists the projects when the Jira bindings cannot be read', async () => {
    await mkdir(dirname(jiraBindingsPath()), { recursive: true });
    await writeFile(jiraBindingsPath(), 'not json');
    withProjects({ jira: { issue_prefix: 'ABC', tracker: 'jira' }, other: { issue_prefix: 'PAN', github_repo: 'eltmon/overdeck' } });

    expect(registeredProjectRows().map(({ key, jiraSite }) => ({ key, jiraSite }))).toEqual([
      { key: 'jira', jiraSite: null },
      { key: 'other', jiraSite: undefined },
    ]);
  });
});
