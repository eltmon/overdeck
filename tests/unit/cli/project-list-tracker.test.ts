/**
 * PAN-7808: `pan project list` names, under each project's path, the tracker
 * Overdeck reads the project's issues from. Whole lines are compared, so a
 * wrong line cannot hide next to a right one.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { projectListCommand } from '../../../src/cli/commands/project.js';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig } from '../../../src/lib/projects.js';
import { OVERDECK_HOME } from '../../../src/lib/paths.js';

const TRACKER_LINE = /^(GitHub|GitLab|Linear|Rally|Jira|Prefix):/;

let out: string[];

function writeProject(fields: Record<string, unknown>) {
  const projects = { app: { name: 'App', path: '/p/app', ...fields } };
  // JSON is valid YAML.
  writeFileSync(PROJECTS_CONFIG_FILE, JSON.stringify({ projects }), 'utf-8');
  return projects;
}

function trackerLines(): string[] {
  return out.map((line) => stripVTControlCharacters(line).trim()).filter((line) => TRACKER_LINE.test(line));
}

beforeEach(() => {
  mkdirSync(OVERDECK_HOME, { recursive: true });
  saveProjectsConfig({ projects: {} });
  out = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.map(String).join(' ')); });
});

afterEach(() => {
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  vi.restoreAllMocks();
});

describe('projectListCommand tracker line (PAN-7808)', () => {
  it.each<[string, Record<string, unknown>, string[]]>([
    ['github_repo', { github_repo: 'acme/app' }, ['GitHub: ABC']],
    ['tracker: github', { tracker: 'github', github_repo: 'acme/app' }, ['GitHub: ABC']],
    ['tracker: linear', { tracker: 'linear' }, ['Linear: ABC']],
    ['linear_project', { linear_project: 'App', gitlab_repo: 'acme/app' }, ['Linear: ABC']],
    ['tracker: linear with github_repo', { tracker: 'linear', github_repo: 'acme/app' }, ['GitHub: ABC']],
    [
      'tracker: linear with github_repo and status_owner: tracker',
      { tracker: 'linear', github_repo: 'acme/app', status_owner: 'tracker' },
      ['Linear: ABC'],
    ],
    ['tracker: gitlab', { tracker: 'gitlab', gitlab_repo: 'acme/app' }, ['GitLab: ABC']],
    ['rally_project', { rally_project: '/project/1' }, ['Rally: ABC', 'Rally: /project/1']],
    ['nothing else', {}, ['Prefix: ABC']],
    ['a multi-repo workspace', { workspace: { type: 'polyrepo' } }, ['Prefix: ABC']],
  ])('names the tracker each project reads: %s', async (_name, fields, lines) => {
    writeProject({ issue_prefix: 'ABC', ...fields });

    await projectListCommand();

    expect(trackerLines()).toEqual(lines);
  });

  it('prints no tracker line for a project without issue_prefix', async () => {
    writeProject({ github_repo: 'acme/app' });

    await projectListCommand();

    expect(trackerLines()).toEqual([]);
  });

  it('keeps the Jira line', async () => {
    writeProject({ tracker: 'jira', issue_prefix: 'JIR', jira: { site: 'https://test.atlassian.net' } });

    await projectListCommand();

    expect(trackerLines()).toEqual(['Jira: JIR @ https://test.atlassian.net']);
  });

  it('--json prints the config map unchanged', async () => {
    const projects = writeProject({ issue_prefix: 'ABC', github_repo: 'acme/app' });

    await projectListCommand({ json: true });

    expect(JSON.parse(out.join('\n'))).toEqual(projects);
  });
});
