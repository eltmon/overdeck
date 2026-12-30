/**
 * PAN-8020: `issues_repo`, with the registry of this Vitest worker's own home. Every rule of D-3 to D-5, D-8 and D-9,
 * and that a ticket with a wrong value reaches no tracker at all.
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  gh: vi.fn(async () => ({ stdout: '[]', stderr: '' })),
  linearKey: vi.fn(async () => 'key'),
  jira: vi.fn(async () => ({ kind: 'ok' })),
}));

vi.mock('../../github-quota/run-gh.js', async (original) => ({ ...(await original<object>()), runGh: calls.gh }));
vi.mock('../../lifecycle/types.js', async (original) => ({ ...(await original<object>()), getLinearApiKey: calls.linearKey }));
vi.mock('../../tracker/jira-lifecycle.js', async (original) => ({ ...(await original<object>()), transitionJiraIssue: calls.jira }));

import { handleIssueStatusChangedClosed } from '../../cloister/closed-issue-reaper.js';
import { requireIssueHome, requireIssueProjectPath } from '../../issue-home.js';
import { closeIssue } from '../../lifecycle/close-issue.js';
import { abortPlanningForIssue } from '../../overdeck/planning-sessions.js';
import { OVERDECK_HOME } from '../../paths.js';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig, type ProjectConfig } from '../../projects.js';
import { githubIssueWrite, githubIssueWriteRefusal } from '../../tracker/github-issue-write.js';
import { parseGitHubRepos, resolveGitHubIssue, resolveGitHubPullRequestRepo, resolveTrackerType } from '../../tracker-utils.js';
import { codeRepositoryOf, isSplitProject, issuesRepoProblems, issuesRepoStop, markTicketsWorkspace, splitProjectOf, ticketsRepositoryOf, workspacesOlderThanIssuesRepo } from '../issues-repo.js';
import { isIssueOurs, issueResponsibility } from '../responsible.js';
import { readTicketsMark } from '../tickets-mark.js';

let root: string;

const project = (extra: Partial<ProjectConfig> = {}): ProjectConfig => ({
  name: 'App', path: join(root, 'app'), issue_prefix: 'ABC', github_repo: 'o/code', issues_repo: 'o/tickets', ...extra,
});
const register = (projects: Record<string, ProjectConfig>) => saveProjectsConfig({ projects });
const ticket = (id: string) => {
  const found = resolveGitHubIssue(id);
  return found.isGitHub ? `${found.owner}/${found.repo}#${found.number}` : null;
};

beforeEach(() => {
  vi.clearAllMocks();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'issues-repo-')));
  mkdirSync(OVERDECK_HOME, { recursive: true });
  mkdirSync(join(root, 'app'));
});

afterEach(() => {
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  rmSync(root, { recursive: true, force: true });
});

describe('a split project', () => {
  it('has its tickets in issues_repo and its pull requests in github_repo', () => {
    register({ app: project() });
    expect(ticket('ABC-12')).toBe('o/tickets#12');
    expect(resolveGitHubPullRequestRepo('ABC-12')).toEqual({ owner: 'o', repo: 'code' });
    expect(resolveTrackerType('ABC-12')).toBe('github');
    expect(splitProjectOf('abc-12')?.key).toBe('app');
    expect(requireIssueHome('ABC-12')?.projectKey).toBe('app');
  });

  it('has no pull request side without github_repo', () => {
    register({ app: project({ github_repo: undefined }) });
    expect(ticket('ABC-12')).toBe('o/tickets#12');
    expect(resolveGitHubPullRequestRepo('ABC-12')).toBeNull();
    expect(resolveTrackerType('ABC-12')).toBe('github');
    expect(isSplitProject(project({ github_repo: undefined }))).toBe(false);
  });
});

describe('a project that is not split', () => {
  it.each<[string, Partial<ProjectConfig>]>([
    ['no issues_repo', { issues_repo: undefined }],
    ['the same value', { issues_repo: 'o/code' }],
    ['the same value in another case', { issues_repo: 'O/Code' }],
  ])('is as before with %s', (_name, extra) => {
    register({ app: project(extra) });
    expect(isSplitProject(project(extra))).toBe(false);
    expect(ticket('ABC-12')).toBe('o/code#12');
    expect(resolveGitHubPullRequestRepo('ABC-12')).toEqual({ owner: 'o', repo: 'code' });
    expect(resolveTrackerType('ABC-12')).toBe('github');
    expect(issuesRepoProblems({ app: project(extra) })).toEqual([]);
  });

  it.each<[string, Partial<ProjectConfig>, string]>([
    ['jira', { tracker: 'jira' }, 'Jira'],
    ['linear', { tracker: 'linear', status_owner: 'tracker' }, 'Linear'],
  ])('ignores issues_repo when the tickets are in %s', (tracker, extra, name) => {
    register({ app: project(extra) });
    expect(ticket('ABC-12')).toBeNull();
    expect(resolveTrackerType('ABC-12')).toBe(tracker);
    expect(ticketsRepositoryOf(project(extra))).toBeNull();
    expect(codeRepositoryOf(project(extra))).toEqual({ owner: 'o', repo: 'code' });
    expect(resolveGitHubPullRequestRepo('ABC-12')).toEqual({ owner: 'o', repo: 'code' });
    expect(splitProjectOf('ABC-12')).toBeNull();
    expect(requireIssueHome('ABC-12')?.projectKey).toBe('app');
    expect(issuesRepoProblems({ app: project(extra) })).toEqual([{ key: 'app', level: 'warn', problem: `app: issues_repo is ignored, because the tickets are in ${name}.` }]);
  });
});

const wrong: Array<[string, () => Record<string, ProjectConfig>, RegExp]> = [
  ['issues_repo has no slash', () => ({ app: project({ issues_repo: 'tickets' }) }), /issues_repo of app in projects\.yaml is not owner\/repo/],
  ['issues_repo is an address', () => ({ app: project({ issues_repo: 'https://github.com/o/tickets' }) }), /is not owner\/repo/],
  ['two projects of a prefix have different ones', () => ({ app: project(), web: project({ issues_repo: 'o/other' }) }), /app and web share its prefix, but do not have the same issues_repo/],
  ['only one project of a prefix has it', () => ({ web: project({ issues_repo: undefined }), app: project() }), /web and app share its prefix/],
];

describe.each(wrong)('fails closed when %s', (_name, projects, problem) => {
  beforeEach(() => register(projects()));

  it('knows no repository, and never another tracker', () => {
    expect(ticket('ABC-12')).toBeNull();
    expect(parseGitHubRepos().filter(({ prefix }) => prefix === 'ABC')).toEqual([]);
    expect(resolveTrackerType('ABC-12')).toBe('github');
    expect(() => requireIssueHome('ABC-12')).toThrow(problem);
    expect(() => requireIssueProjectPath('ABC-12')).toThrow(problem);
  });

  it('closes nothing and aborts nothing on a tracker', async () => {
    const [step] = await Effect.runPromise(closeIssue({ issueId: 'ABC-12', projectPath: join(root, 'app') }));
    expect(step).toMatchObject({ success: false });
    const lifecycle = { removeLabel: vi.fn(), transitionTo: vi.fn() };
    const linear = { getIssue: vi.fn() };
    await expect(Effect.runPromise(abortPlanningForIssue({ id: 'ABC-12', body: {}, lifecycle, linear, eventStore: {} }))).rejects.toThrow(problem);
    for (const call of [calls.gh, calls.linearKey, calls.jira, lifecycle.removeLabel, lifecycle.transitionTo, linear.getIssue]) expect(call).not.toHaveBeenCalled();
  });
});

describe('a workspace from before issues_repo', () => {
  it.each(['feature-abc-12', 'feature-abc-12-strike'])('stops every write for its ticket: %s', async (folder) => {
    register({ app: project() });
    mkdirSync(join(root, 'app', 'workspaces', folder, 'src'), { recursive: true });
    expect(issueResponsibility('ABC-12')).toMatchObject({ ours: false, reason: expect.stringContaining('older than issues_repo') });
    expect(await githubIssueWriteRefusal('ABC-12')).toContain('ABC-12');
    expect(await githubIssueWrite('ABC-12')).toMatchObject({ may: false, kind: 'elsewhere' });
    expect(await handleIssueStatusChangedClosed('ABC-12')).toEqual([]);
    expect(calls.gh).not.toHaveBeenCalled();
    // What the patrols of the reaper and of the automatic close-out ask for each candidate.
    expect(isIssueOurs('ABC-12')).toBe(false);
    expect(await githubIssueWriteRefusal('ABC-13')).toBeNull();
    expect(isIssueOurs('ABC-13')).toBe(true);
  });

  it('is not a reason in a project that is not split', () => {
    register({ app: project({ issues_repo: undefined }) });
    mkdirSync(join(root, 'app', 'workspaces', 'feature-abc-12', 'src'), { recursive: true });
    expect(isIssueOurs('ABC-12')).toBe(true);
    expect(workspacesOlderThanIssuesRepo('app', project({ issues_repo: undefined }))).toEqual([]);
  });

  const TIME = '2026-12-30T00:00:00.000Z';
  const markOf = (repository: string) => JSON.stringify({ repository, createdAt: TIME });
  it.each<[string, Record<string, string>, boolean]>([
    ['code and no mark', { 'src/a.ts': '' }, true],
    ['code and the mark of these tickets', { 'src/a.ts': '', '.overdeck/tickets-repository': markOf('O/Tickets') }, false],
    ['code and the mark of other tickets', { 'src/a.ts': '', '.overdeck/tickets-repository': markOf('o/code') }, true],
    ['code and a mark that cannot be read', { 'src/a.ts': '', '.overdeck/tickets-repository': '{' }, true],
    ['only the journal of a refused adoption', { '.overdeck/pipeline.jsonl': '{}' }, false],
    ['only a plan, without a worktree', { '.pan/specs/2026-01-01-ABC-12-x.xbrief.json': '{}' }, true],
    ['only the draft of a plan', { '.pan/drafts/ABC-12.md': 'text' }, true],
    ['only the runtime copy of a plan', { '.overdeck/spec.vbrief.json': '{}' }, true],
  ])('is told by what the folder holds: %s', (_name, files, old) => {
    register({ app: project() });
    const folder = join(root, 'app', 'workspaces', 'feature-abc-12');
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(folder, name)), { recursive: true });
      writeFileSync(join(folder, name), content);
    }
    const stop = issuesRepoStop('ABC-12');
    expect(stop !== null).toBe(old);
    expect(stop ?? '').not.toMatch(/o\/tickets|o\/code/i);
    if (old) expect(stop).toContain('Remove that workspace, then start the ticket again.');
    expect(workspacesOlderThanIssuesRepo('app', project())).toEqual(old ? ['ABC-12'] : []);
  });

  it('is marked once, and never for a ticket that lives with its code', () => {
    const folder = join(root, 'app', 'workspaces', 'feature-abc-12');
    register({ app: project({ issues_repo: undefined }) });
    expect(markTicketsWorkspace(folder, 'ABC-12')).toBe(false);
    expect(existsSync(folder)).toBe(false);
    register({ app: project() });
    expect(markTicketsWorkspace(folder, 'ABC-12')).toBe(true);
    expect(readTicketsMark(folder)).toEqual({ repository: 'o/tickets', createdAt: expect.stringMatching(/^\d{4}-.*Z$/) });
    writeFileSync(join(folder, '.overdeck', 'tickets-repository'), markOf('o/tickets'));
    markTicketsWorkspace(folder, 'ABC-12');
    expect(readTicketsMark(folder)?.createdAt).toBe(TIME);
  });
});

describe('what doctor names', () => {
  it('a tickets repository that two projects name, also when it is the code repository of the other', () => {
    const problems = issuesRepoProblems({ app: project(), web: project({ issue_prefix: 'WEB', issues_repo: 'O/Tickets' }) });
    expect(problems.map(({ key }) => key)).toEqual(['app', 'web']);
    expect(problems[0]!.problem).toContain('o/tickets belongs to web too');
    expect(issuesRepoProblems({ app: project(), web: project({ issue_prefix: 'WEB', github_repo: 'o/tickets', issues_repo: undefined }) })
      .map(({ key }) => key)).toEqual(['app']);
  });
});
