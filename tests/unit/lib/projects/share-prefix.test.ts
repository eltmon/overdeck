/**
 * PAN-7807 FR-7: a project joins the Jira, Linear or Rally prefix of another one without a file edit.
 * A real projects.yaml and real folders in the temp Overdeck home.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { stringify } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { projectSharePrefixCommand } from '../../../../src/cli/commands/project-share-prefix.js';
import { issueMembersPath, readStoredHome } from '../../../../src/lib/issue-home-record.js';
import { OVERDECK_HOME } from '../../../../src/lib/paths.js';
import { getProjectSync, invalidateProjectsConfigCache, PROJECTS_CONFIG_FILE, resolveProjectFromIssueSync } from '../../../../src/lib/projects.js';
import { sharePrefix, SharePrefixRefusedError } from '../../../../src/lib/projects/share-prefix.js';

let root: string;
const yaml = () => readFileSync(PROJECTS_CONFIG_FILE, 'utf-8');

function register(projects: Record<string, object>): void {
  mkdirSync(OVERDECK_HOME, { recursive: true });
  writeFileSync(PROJECTS_CONFIG_FILE, stringify({
    projects: Object.fromEntries(Object.entries(projects).map(([key, config]) => [key, { name: key, path: join(root, key), ...config }])),
  }));
  invalidateProjectsConfigCache();
}

function touch(...path: string[]): void {
  mkdirSync(join(root, ...path, '..'), { recursive: true });
  writeFileSync(join(root, ...path), 'x');
}

const jira = { tracker: 'jira', issue_prefix: 'ACME', github_repo: 'acme/monolith', status_owner: 'tracker', jira: { site: 'https://acme.atlassian.net', status_map: { done: 'Shipped' } } };
const github = { tracker: 'github', github_repo: 'acme/analytics', issue_prefix: 'ANALYTICS' };

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'share-prefix-')); });
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(root, { recursive: true, force: true });
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  rmSync(join(issueMembersPath('x'), '..'), { recursive: true, force: true });
  invalidateProjectsConfigCache();
});

describe('sharePrefix', () => {
  it('copies the prefix facts of the first project and keeps its tickets at home', async () => {
    register({ monolith: jira, analytics: github });
    mkdirSync(join(root, 'monolith', 'workspaces', 'feature-acme-3'), { recursive: true });
    mkdirSync(join(root, 'monolith', 'workspaces', 'feature-other-9'), { recursive: true });
    touch('monolith', '.pan', 'drafts', 'acme-4.md');
    touch('monolith', '.pan', 'specs', '2026-12-28-ACME-5-a-plan.xbrief.json');

    const result = await sharePrefix('analytics', 'acme', { switchTracker: true });

    expect(result).toMatchObject({ prefix: 'ACME', sharedWith: ['monolith'], tracker: 'jira', homes: ['ACME-3', 'ACME-4', 'ACME-5'] });
    expect(getProjectSync('analytics')).toEqual({
      name: 'analytics', path: join(root, 'analytics'), github_repo: 'acme/analytics',
      issue_prefix: 'ACME', tracker: 'jira', jira: jira.jira, status_owner: 'tracker',
    });
    for (const id of ['ACME-3', 'ACME-4', 'ACME-5']) expect(readStoredHome(id)).toEqual({ kind: 'home', home: 'monolith' });
    expect(readStoredHome('OTHER-9')).toEqual({ kind: 'none' });
    expect(resolveProjectFromIssueSync('ACME-4')?.projectKey).toBe('monolith');
    expect(resolveProjectFromIssueSync('ACME-6')).toBeNull();
  });

  it('gives no homes for a prefix that was shared before, and changes nothing the second time', async () => {
    register({ monolith: jira, analytics: github, assistant: {} });
    await sharePrefix('assistant', 'ACME', {});
    touch('monolith', '.pan', 'drafts', 'acme-4.md');
    expect((await sharePrefix('analytics', 'ACME', { switchTracker: true })).homes).toEqual([]);
    expect(existsSync(issueMembersPath('ACME-4'))).toBe(false);
    const before = yaml();
    await sharePrefix('analytics', 'ACME', {});
    expect(yaml()).toBe(before);
  });

  it('leaves a ticket in the joining project when its workspace is there and the first project has only a draft', async () => {
    register({ monolith: jira, analytics: { ...jira, github_repo: 'acme/analytics' } });
    touch('monolith', '.pan', 'drafts', 'acme-4.md');
    touch('monolith', '.pan', 'drafts', 'acme-5.md');
    mkdirSync(join(root, 'analytics', 'workspaces', 'feature-acme-4'), { recursive: true });

    expect((await sharePrefix('analytics', 'ACME')).homes).toEqual(['ACME-5']);
    expect(resolveProjectFromIssueSync('ACME-4')?.projectKey).toBe('analytics');
  });

  it('corrects a Jira site that differs from the one of the first project', async () => {
    register({ monolith: jira, analytics: { ...jira, github_repo: 'acme/analytics', jira: { site: 'https://old.atlassian.net' } } });
    await sharePrefix('analytics', 'ACME', {});
    expect(getProjectSync('analytics')?.jira).toEqual(jira.jira);
  });

  it('adds a Rally prefix to the list and copies the Rally project', async () => {
    const rally = { tracker: 'rally', status_owner: 'tracker', rally_project: '/project/1', issue_prefixes: ['US', 'DE'] };
    register({ monolith: rally, analytics: github });
    await sharePrefix('analytics', 'US', { switchTracker: true });
    await sharePrefix('analytics', 'DE', {});
    expect(getProjectSync('analytics')).toMatchObject({ tracker: 'rally', rally_project: '/project/1', issue_prefixes: ['US', 'DE'] });
    expect(getProjectSync('analytics')?.issue_prefix).toBeUndefined();
  });

  it.each([
    ['a GitHub prefix', { monolith: { ...github, issue_prefix: 'ACME' }, analytics: {} }, {}, /GitHub.*belong to one repository/],
    ['a GitLab prefix', { monolith: { tracker: 'gitlab', gitlab_repo: 'a/b', issue_prefix: 'ACME' }, analytics: {} }, {}, /GitLab.*belong to one repository/],
    ['a project that reads its issues on GitHub', { monolith: jira, analytics: github }, {}, /reads its issues from GitHub \(ANALYTICS\).*--switch-tracker/],
    ['a project with another Jira prefix', { monolith: jira, analytics: { tracker: 'jira', issue_prefix: 'DATA' } }, {}, /Jira \(DATA\).*--switch-tracker/],
    ['a prefix nobody uses', { analytics: github }, { switchTracker: true }, /No other project has the issue prefix ACME/],
    ['Linear tickets next to GitHub code', { monolith: { tracker: 'linear', issue_prefix: 'ACME' }, analytics: { github_repo: 'a/b' } }, { switchTracker: true }, /status-owner monolith tracker/],
  ])('refuses %s and writes nothing', async (_what, projects, options, reason) => {
    register(projects);
    const before = yaml();
    await expect(sharePrefix('analytics', 'ACME', options)).rejects.toThrow(reason);
    await expect(sharePrefix('analytics', 'ACME', options)).rejects.toBeInstanceOf(SharePrefixRefusedError);
    expect(yaml()).toBe(before);
  });

  it('refuses a project with workspaces of its old prefix', async () => {
    register({ monolith: jira, analytics: github });
    mkdirSync(join(root, 'analytics', 'workspaces', 'feature-analytics-7'), { recursive: true });
    await expect(sharePrefix('analytics', 'ACME', { switchTracker: true })).rejects.toThrow(/workspaces of its old prefix: ANALYTICS-7/);
  });
});

describe('pan project share-prefix', () => {
  it('exits 1 with the reason and leaves projects.yaml as it was', async () => {
    register({ monolith: jira, analytics: github });
    const before = yaml();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    await projectSharePrefixCommand('analytics', 'ACME', {});
    expect(error.mock.calls.flat().join(' ')).toContain('--switch-tracker');
    expect(exit.mock.calls[0]?.[0] ?? process.exitCode).toBe(1);
    expect(yaml()).toBe(before);
  });

  it('says how to choose the homes', async () => {
    register({ monolith: jira, analytics: github });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await projectSharePrefixCommand('analytics', 'ACME', { switchTracker: true });
    expect(log.mock.calls.flat().join('\n')).toContain('pan project home ACME-1=analytics');
  });
});
