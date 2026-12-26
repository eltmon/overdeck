/**
 * PAN-7108 (WI-16): `pan project status-owner <key> [value]` prints the
 * current owner and tracker without a value, saves and prints the new owner
 * with one, and refuses (exit 1, no write) for an unsupported tracker, an
 * unknown key or any other value.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { projectStatusOwnerCommand } from '../../../src/cli/commands/project-status-owner.js';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig } from '../../../src/lib/projects.js';
import { OVERDECK_HOME } from '../../../src/lib/paths.js';

let out: string[];
let err: string[];

function writeProjects(yaml: string) {
  writeFileSync(PROJECTS_CONFIG_FILE, yaml, 'utf-8');
}

beforeEach(() => {
  mkdirSync(OVERDECK_HOME, { recursive: true });
  saveProjectsConfig({ projects: {} });
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { err.push(args.map(String).join(' ')); });
});

afterEach(() => {
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  vi.restoreAllMocks();
});

describe('projectStatusOwnerCommand', () => {
  it('ac1: prints the owner and the tracker with no value', async () => {
    writeProjects(`
projects:
  jiraApp:
    name: Jira App
    path: /p/jira
    tracker: jira
    issue_prefix: JIR
    status_owner: tracker
`);

    await projectStatusOwnerCommand('jiraApp');

    expect(out.join('\n')).toContain('jiraApp: status_owner is tracker — Jira owns');
  });

  it('ac1: prints overdeck as the owner when unset', async () => {
    writeProjects(`
projects:
  jiraApp:
    name: Jira App
    path: /p/jira
    tracker: jira
    issue_prefix: JIR
`);

    await projectStatusOwnerCommand('jiraApp');

    expect(out.join('\n')).toContain('jiraApp: status_owner is overdeck — Overdeck writes');
  });

  it('ac2: saves tracker and prints the new owner', async () => {
    writeProjects(`
projects:
  jiraApp:
    name: Jira App
    path: /p/jira
    tracker: jira
    issue_prefix: JIR
`);

    await projectStatusOwnerCommand('jiraApp', 'tracker');

    expect(out.join('\n')).toContain('jiraApp: status_owner is tracker — Jira owns');
    out.length = 0;
    await projectStatusOwnerCommand('jiraApp');
    expect(out.join('\n')).toContain('tracker');
  });

  it('ac2: saves overdeck and prints the new owner', async () => {
    writeProjects(`
projects:
  jiraApp:
    name: Jira App
    path: /p/jira
    tracker: jira
    issue_prefix: JIR
    status_owner: tracker
`);

    await projectStatusOwnerCommand('jiraApp', 'overdeck');

    expect(out.join('\n')).toContain('jiraApp: status_owner is overdeck — Overdeck writes');
    out.length = 0;
    await projectStatusOwnerCommand('jiraApp');
    expect(out.join('\n')).toContain('overdeck');
  });

  it('ac3: refuses a GitHub project with a reason, exits 1, and writes nothing', async () => {
    writeProjects(`
projects:
  ghApp:
    name: GitHub App
    path: /p/gh
    github_repo: acme/gh-app
    issue_prefix: GH
`);

    await expect(projectStatusOwnerCommand('ghApp', 'tracker')).rejects.toThrow();

    expect(err.join('\n')).toMatch(/GitHub/);
    out.length = 0;
    await projectStatusOwnerCommand('ghApp');
    expect(out.join('\n')).toContain('overdeck');
  });

  it('ac3: refuses an unknown key, exits 1', async () => {
    await expect(projectStatusOwnerCommand('nope')).rejects.toThrow();
    expect(err.join('\n')).toContain('Unknown project: nope');
  });

  it('ac3: refuses any other value, exits 1, and writes nothing', async () => {
    writeProjects(`
projects:
  jiraApp:
    name: Jira App
    path: /p/jira
    tracker: jira
    issue_prefix: JIR
`);

    await expect(projectStatusOwnerCommand('jiraApp', 'sometimes')).rejects.toThrow();

    expect(err.join('\n')).toContain('Invalid value');
    out.length = 0;
    await projectStatusOwnerCommand('jiraApp');
    expect(out.join('\n')).toContain('overdeck');
  });
});
