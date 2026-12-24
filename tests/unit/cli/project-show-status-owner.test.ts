/**
 * PAN-7108 (status-owner-verb.ac4): `pan project show <key>` prints who
 * owns the ticket's status for a kept project, and prints nothing extra
 * for a project with no status_owner set.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { projectShowCommand } from '../../../src/cli/commands/project.js';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig } from '../../../src/lib/projects.js';
import { OVERDECK_HOME } from '../../../src/lib/paths.js';

let out: string[];

function writeProjects(yaml: string) {
  writeFileSync(PROJECTS_CONFIG_FILE, yaml, 'utf-8');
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

describe('projectShowCommand (PAN-7108, status-owner-verb.ac4)', () => {
  it('prints "owned by Jira" for a kept Jira project', async () => {
    writeProjects(`
projects:
  jiraApp:
    name: Jira App
    path: /p/jira
    tracker: jira
    issue_prefix: JIR
    jira:
      site: https://test.atlassian.net
    status_owner: tracker
`);

    await projectShowCommand('jiraApp');

    expect(out.join('\n')).toContain('Ticket status: owned by Jira');
  });

  it('prints "written by Overdeck" when status_owner is unset', async () => {
    writeProjects(`
projects:
  jiraApp:
    name: Jira App
    path: /p/jira
    tracker: jira
    issue_prefix: JIR
    jira:
      site: https://test.atlassian.net
`);

    await projectShowCommand('jiraApp');

    expect(out.join('\n')).toContain('Ticket status: written by Overdeck');
  });

  it('prints no ticket status line for a GitHub project (status_owner not supported)', async () => {
    writeProjects(`
projects:
  ghApp:
    name: GH App
    path: /p/gh
    tracker: github
    issue_prefix: PAN
    github_repo: acme/gh
`);

    await projectShowCommand('ghApp');

    expect(out.join('\n')).not.toContain('Ticket status:');
  });
});
