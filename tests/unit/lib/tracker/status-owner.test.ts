import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { invalidateProjectsConfigCache, loadProjectsConfigSync, PROJECTS_CONFIG_FILE, saveProjectsConfig } from '../../../../src/lib/projects.js';
import { OVERDECK_HOME } from '../../../../src/lib/paths.js';
import { usersHomeInUse } from '../../../helpers/users-home.js';
import {
  projectStatusOwner,
  setProjectStatusOwner,
  StatusOwnerUnsupportedError,
  ticketStatusKeptReason,
  trackerOwnsStatus,
} from '../../../../src/lib/tracker/status-owner.js';

// PAN-7108: the one policy that decides whether Overdeck or the tracker owns a ticket's status.
describe('status-owner', () => {
  beforeEach(() => {
    mkdirSync(OVERDECK_HOME, { recursive: true });
    saveProjectsConfig({ projects: {} });
  });

  afterEach(() => {
    rmSync(PROJECTS_CONFIG_FILE, { force: true });
  });

  function writeProjects(yaml: string) {
    writeFileSync(PROJECTS_CONFIG_FILE, yaml, 'utf-8');
    invalidateProjectsConfigCache();
  }

  describe('trackerOwnsStatus', () => {
    it('is true for a Jira project set to status_owner: tracker', () => {
      writeProjects(`
projects:
  jiraApp:
    name: Jira App
    path: /p/jira
    tracker: jira
    issue_prefix: JIR
    status_owner: tracker
`);
      expect(trackerOwnsStatus('JIR-1')).toBe(true);
    });

    it('is true for a Linear project set to status_owner: tracker', () => {
      writeProjects(`
projects:
  linearApp:
    name: Linear App
    path: /p/linear
    tracker: linear
    issue_prefix: MIN
    status_owner: tracker
`);
      expect(trackerOwnsStatus('MIN-1')).toBe(true);
    });

    it('is true for a Rally project set to status_owner: tracker', () => {
      writeProjects(`
projects:
  rallyApp:
    name: Rally App
    path: /p/rally
    tracker: rally
    issue_prefix: RAL
    rally_project: /project/822404704163
    status_owner: tracker
`);
      expect(trackerOwnsStatus('RAL-1')).toBe(true);
    });

    it('is false when status_owner is unset', () => {
      writeProjects(`
projects:
  jiraApp:
    name: Jira App
    path: /p/jira
    tracker: jira
    issue_prefix: JIR
`);
      expect(trackerOwnsStatus('JIR-1')).toBe(false);
    });

    it('is false for a GitHub project even with status_owner: tracker', () => {
      writeProjects(`
projects:
  ghApp:
    name: GitHub App
    path: /p/gh
    github_repo: acme/gh-app
    issue_prefix: GH
    status_owner: tracker
`);
      expect(trackerOwnsStatus('GH-1')).toBe(false);
    });

    // PAN-7293 reversed D-3 of PAN-7108 for this case: only the setting says where the tickets are.
    it('is true for tracker: linear with a github_repo and status_owner: tracker', () => {
      writeProjects(`
projects:
  hybridApp:
    name: Hybrid App
    path: /p/hybrid
    tracker: linear
    github_repo: acme/hybrid-app
    issue_prefix: HYB
    status_owner: tracker
`);
      expect(trackerOwnsStatus('HYB-1')).toBe(true);
    });

    it('is false for an issue whose prefix matches no registered project', () => {
      expect(trackerOwnsStatus('ZZZ-1')).toBe(false);
    });
  });

  describe('setProjectStatusOwner', () => {
    it.each([
      ['tracker: linear'],
      ['tracker: rally'],
      ['rally_project: /project/1'],
    ])('accepts a project with a github_repo and %s, and can take it back (PAN-7293)', async (line) => {
      writeProjects(`
projects:
  hybridApp:
    name: Hybrid App
    path: /p/hybrid
    ${line}
    github_repo: acme/hybrid-app
    issue_prefix: HYB
`);
      expect(trackerOwnsStatus('HYB-1')).toBe(false);
      await setProjectStatusOwner('hybridApp', 'tracker');
      expect(trackerOwnsStatus('HYB-1')).toBe(true);
      await setProjectStatusOwner('hybridApp', 'overdeck');
      expect(trackerOwnsStatus('HYB-1')).toBe(false);
    });

    it('writes status_owner: tracker for a Jira project', async () => {
      writeProjects(`
projects:
  jiraApp:
    name: Jira App
    path: /p/jira
    tracker: jira
    issue_prefix: JIR
`);
      await setProjectStatusOwner('jiraApp', 'tracker');
      expect(trackerOwnsStatus('JIR-1')).toBe(true);
    });

    // status-owner-policy.ac3: the raw YAML itself carries the key, and nothing else moves.
    it('ac3: the raw YAML gets status_owner: tracker, with every other field unchanged', async () => {
      writeProjects(`
projects:
  jiraApp:
    name: Jira App
    path: /p/jira
    tracker: jira
    issue_prefix: JIR
`);
      await setProjectStatusOwner('jiraApp', 'tracker');
      const raw = readFileSync(PROJECTS_CONFIG_FILE, 'utf-8');
      expect(raw).toMatch(/status_owner:\s*tracker/);
      expect(raw).toMatch(/name:\s*Jira App/);
      expect(raw).toMatch(/path:\s*\/p\/jira/);
      expect(raw).toMatch(/issue_prefix:\s*JIR/);
    });

    it('removes status_owner when set to overdeck', async () => {
      writeProjects(`
projects:
  jiraApp:
    name: Jira App
    path: /p/jira
    tracker: jira
    issue_prefix: JIR
    status_owner: tracker
`);
      await setProjectStatusOwner('jiraApp', 'overdeck');
      expect(trackerOwnsStatus('JIR-1')).toBe(false);
    });

    // status-owner-policy.ac3: the raw YAML's status_owner key is gone, not merely falsy.
    it('ac3: the raw YAML has no status_owner key at all once removed', async () => {
      writeProjects(`
projects:
  jiraApp:
    name: Jira App
    path: /p/jira
    tracker: jira
    issue_prefix: JIR
    status_owner: tracker
`);
      await setProjectStatusOwner('jiraApp', 'overdeck');
      const raw = readFileSync(PROJECTS_CONFIG_FILE, 'utf-8');
      expect(raw).not.toMatch(/status_owner/);
      expect(raw).toMatch(/name:\s*Jira App/);
    });

    it('throws StatusOwnerUnsupportedError naming GitHub for a GitHub project, leaving projects.yaml unwritten', async () => {
      writeProjects(`
projects:
  ghApp:
    name: GitHub App
    path: /p/gh
    github_repo: acme/gh-app
    issue_prefix: GH
`);
      await expect(setProjectStatusOwner('ghApp', 'tracker')).rejects.toThrow(StatusOwnerUnsupportedError);
      await expect(setProjectStatusOwner('ghApp', 'tracker')).rejects.toThrow(/GitHub/);
      expect(trackerOwnsStatus('GH-1')).toBe(false);
    });

    // status-owner-policy.ac4: GitLab is refused the same way GitHub is, and nothing is written.
    it('ac4: throws StatusOwnerUnsupportedError naming GitLab for a GitLab project, leaving projects.yaml unwritten', async () => {
      writeProjects(`
projects:
  glApp:
    name: GitLab App
    path: /p/gl
    tracker: gitlab
    gitlab_repo: acme/gl-app
    issue_prefix: GL
`);
      const before = readFileSync(PROJECTS_CONFIG_FILE, 'utf-8');
      await expect(setProjectStatusOwner('glApp', 'tracker')).rejects.toThrow(StatusOwnerUnsupportedError);
      await expect(setProjectStatusOwner('glApp', 'tracker')).rejects.toThrow(/GitLab/);
      expect(trackerOwnsStatus('GL-1')).toBe(false);
      expect(readFileSync(PROJECTS_CONFIG_FILE, 'utf-8')).toBe(before);
    });

    it('throws for an unknown project key', async () => {
      await expect(setProjectStatusOwner('nope', 'tracker')).rejects.toThrow('Unknown project: nope');
    });
  });

  // PAN-7807: the status owner is a fact of the prefix, not of one project or ticket.
  describe('a prefix that several projects share', () => {
    const shared = (owners: Array<'tracker' | undefined>) => writeProjects(`projects:\n${owners.map((owner, i) => `
  app${i}:
    name: App ${i}
    path: /p/app${i}
    tracker: jira
    github_repo: acme/app${i}
    issue_prefix: ACME
${owner ? '    status_owner: tracker\n' : ''}`).join('')}`);

    it('leaves every ticket to the tracker when one project says so, also a homeless one', () => {
      shared([undefined, 'tracker']);
      expect(trackerOwnsStatus('ACME-3')).toBe(true);
      const { projects } = loadProjectsConfigSync();
      expect(projectStatusOwner('app0', projects['app0']!)).toBe('tracker');
      shared([undefined, undefined]);
      expect(trackerOwnsStatus('ACME-3')).toBe(false);
    });

    it('is set and unset for all of them at once', async () => {
      shared([undefined, undefined]);
      await setProjectStatusOwner('app1', 'tracker');
      expect(Object.values(loadProjectsConfigSync().projects).map((project) => project.status_owner)).toEqual(['tracker', 'tracker']);
      await setProjectStatusOwner('app0', 'overdeck');
      expect(Object.values(loadProjectsConfigSync().projects).map((project) => project.status_owner)).toEqual([undefined, undefined]);
      expect(trackerOwnsStatus('ACME-3')).toBe(false);
    });
  });
});

it.each(['github', 'gitlab', 'jira', 'linear', 'rally'])('keeps a %s ticket of another dashboard, with the reason (PAN-7850)', (tracker) => {
  const project = { name: 'App', path: '/p/app', issue_prefix: 'APP', tracker, github_repo: 'acme/app' };
  mkdirSync(OVERDECK_HOME, { recursive: true });
  writeFileSync(PROJECTS_CONFIG_FILE, JSON.stringify({ projects: { app: project } }));
  expect(trackerOwnsStatus('APP-1')).toBe(false);
  const restore = usersHomeInUse(JSON.stringify({ projects: { real: { path: '/p/real', github_repo: 'acme/app' } } }));
  try {
    expect(trackerOwnsStatus('APP-1')).toBe(true);
    expect(ticketStatusKeptReason('APP-1')).toContain('only looks at app');
  } finally {
    restore();
    rmSync(PROJECTS_CONFIG_FILE, { force: true });
  }
});
