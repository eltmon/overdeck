/**
 * PAN-8091: the one door for `issues_repo`. A real projects.yaml and real folders; the GitHub read is injected.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { githubRest } from '../../github-quota/github-rest.js';
import { OVERDECK_HOME } from '../../paths.js';
import { getProjectSync, invalidateProjectsConfigCache, PROJECTS_CONFIG_FILE, saveProjectsConfig, type ProjectConfig } from '../../projects.js';
import { checkRepositories, issuesRepoRefusal, IssuesRepoRefusedError, issuesRepoView, resetRepositoryChecksForTests, setIssuesRepo } from '../issues-repo-setup.js';

let root: string;
/** What GitHub says about each repository: private, public, missing (404), or an error. */
let github: Record<string, 'private' | 'public' | Error>;
let onRead: () => void;

const rest = vi.fn(async ({ repo }: { repo: string }) => {
  onRead();
  const answer = github[repo];
  if (answer instanceof Error) throw answer;
  return answer === undefined ? { status: 404 } : { status: 200, body: { private: answer === 'private' }, nextPath: null };
});
const deps = { rest: rest as unknown as typeof githubRest };
const reads = () => rest.mock.calls.map(([request]) => request.repo).sort();

const web = (extra: Partial<ProjectConfig> = {}): ProjectConfig => ({ name: 'Web', path: join(root, 'web'), issue_prefix: 'WEB', github_repo: 'acme/web', ...extra });
const register = (projects: Record<string, ProjectConfig>) => saveProjectsConfig({ projects });
const yaml = () => readFileSync(PROJECTS_CONFIG_FILE, 'utf-8');
const put = (...path: string[]) => {
  mkdirSync(dirname(join(root, ...path)), { recursive: true });
  writeFileSync(join(root, ...path), 'x');
};

async function refusalOf(value: string | null): Promise<string> {
  const before = yaml();
  const error = await setIssuesRepo('web', value, deps).then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(IssuesRepoRefusedError);
  expect(yaml()).toBe(before);
  return (error as Error).message;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'issues-repo-setup-')));
  mkdirSync(OVERDECK_HOME, { recursive: true });
  mkdirSync(join(root, 'web'));
  github = { 'acme/web': 'public', 'acme/tickets': 'private' };
  onRead = () => undefined;
  rest.mockClear();
  resetRepositoryChecksForTests();
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  rmSync(root, { recursive: true, force: true });
  invalidateProjectsConfigCache();
});

describe('setIssuesRepo', () => {
  it('reads both repositories and saves the trimmed value', async () => {
    register({ web: web() });
    const result = await setIssuesRepo('web', ' acme/tickets ', deps);
    expect(result).toEqual({ view: { value: 'acme/tickets', code: 'acme/web', unsupported: null, openWorkspaces: [] }, warning: null });
    expect(getProjectSync('web')).toEqual(web({ issues_repo: 'acme/tickets' }));
    expect(reads()).toEqual(['acme/tickets', 'acme/web']);
    expect(rest.mock.calls[0]![0]).toMatchObject({ caller: 'other', path: 'repos/acme/tickets' });
  });

  it('saves a public tickets repository with a warning', async () => {
    github['acme/tickets'] = 'public';
    register({ web: web() });
    expect((await setIssuesRepo('web', 'acme/tickets', deps)).warning).toBe('acme/tickets is public. Everyone can read the tickets in it.');
    expect(getProjectSync('web')?.issues_repo).toBe('acme/tickets');
  });

  it.each([['acme/tickets'], ['acme/web']])('saves nothing when GitHub does not find or does not answer for %s', async (name) => {
    register({ web: web() });
    delete github[name];
    expect(await refusalOf('acme/tickets')).toBe(`GitHub shows no repository ${name} to this computer. Check the name and your access. Nothing was saved.`);
    github[name] = new Error('GitHub REST 403 GET repos/:o/:r');
    expect(await refusalOf('acme/tickets')).toBe(`GitHub did not answer about ${name}, so nothing was saved. Try again. (GitHub REST 403 GET repos/:o/:r)`);
  });

  it.each<[string, Partial<ProjectConfig>]>([
    ['a project that stays on this computer', { push_policy: 'never' }],
    ['a project without a code repository', { github_repo: undefined }],
  ])('reads only the tickets repository of %s', async (_name, extra) => {
    register({ web: web(extra) });
    await setIssuesRepo('web', 'acme/tickets', deps);
    expect(getProjectSync('web')?.issues_repo).toBe('acme/tickets');
    expect(reads()).toEqual(['acme/tickets']);
  });

  it('removes the setting with null, and with the name of the code in any case, without a GitHub read', async () => {
    for (const value of [null, 'Acme/Web']) {
      register({ web: web({ issues_repo: 'acme/tickets' }) });
      expect((await setIssuesRepo('web', value, deps)).view.value).toBeNull();
      expect(getProjectSync('web')).toEqual(web());
      expect(yaml()).not.toContain('issues_repo');
    }
    expect(rest).not.toHaveBeenCalled();
  });

  it('changes and reads nothing for the value it has, also with open workspaces', async () => {
    register({ web: web({ issues_repo: 'acme/tickets' }) });
    put('web', 'workspaces', 'feature-web-3', 'README.md');
    const before = yaml();
    expect((await setIssuesRepo('web', 'acme/tickets', deps)).view.openWorkspaces).toEqual(['WEB-3']);
    expect(yaml()).toBe(before);
    expect(rest).not.toHaveBeenCalled();
  });
});

describe('open workspaces', () => {
  const text = 'web has open workspaces: WEB-3, WEB-9. Finish or remove them first.';

  it.each<[string, Partial<ProjectConfig>, string | null]>([
    ['set', {}, 'acme/tickets'],
    ['changed', { issues_repo: 'acme/old' }, 'acme/tickets'],
    ['removed', { issues_repo: 'acme/old' }, null],
  ])('refuse when the value is %s', async (_name, extra, value) => {
    register({ web: web(extra) });
    put('web', 'workspaces', 'feature-web-9-strike', 'README.md');
    put('web', 'workspaces', 'feature-web-3', '.pan', 'drafts', 'web-3.md');
    put('web', 'workspaces', 'feature-other-4', 'README.md');
    expect(await refusalOf(value)).toBe(text);
    expect(rest).not.toHaveBeenCalled();
  });

  it('do not count with only a journal', async () => {
    register({ web: web() });
    put('web', 'workspaces', 'feature-web-3', '.overdeck', 'pipeline.jsonl');
    await setIssuesRepo('web', 'acme/tickets', deps);
    expect(getProjectSync('web')?.issues_repo).toBe('acme/tickets');
  });

  it('refuse when one appears while GitHub is asked', async () => {
    register({ web: web() });
    onRead = () => put('web', 'workspaces', 'feature-web-3', 'README.md');
    expect(await refusalOf('acme/tickets')).toBe('web has open workspaces: WEB-3. Finish or remove them first.');
  });
});

describe('a value or a project that cannot have it', () => {
  const several = 'web has several repositories, so it cannot have a tickets repository yet.';
  const elsewhere = (tracker: string) => `The tickets of web are in ${tracker}, so it cannot have a tickets repository on GitHub.`;

  it.each<[string, Partial<ProjectConfig>, string]>([
    ['Jira', { tracker: 'jira' }, elsewhere('Jira')],
    ['Linear', { tracker: 'linear', status_owner: 'tracker' }, elsewhere('Linear')],
    ['Rally', { rally_project: 'R1', github_repo: undefined }, elsewhere('Rally')],
    ['GitLab issues', { tracker: 'gitlab', github_repo: undefined, gitlab_repo: 'acme/web' }, elsewhere('GitLab')],
    ['GitLab code', { github_repo: undefined, gitlab_repo: 'acme/web' }, 'The code of web is on GitLab, so it cannot have a tickets repository on GitHub.'],
    ['several repositories', { workspace: { repos: [{ name: 'api', path: 'api' }] } as ProjectConfig['workspace'] }, several],
    ['a polyrepo', { workspace: { type: 'polyrepo' } as ProjectConfig['workspace'] }, several],
  ])('is refused before a GitHub read: %s', async (_name, extra, text) => {
    register({ web: web(extra) });
    expect(await refusalOf('acme/tickets')).toBe(text);
    expect(issuesRepoView('web', web(extra)).unsupported).toBe(text);
    expect(rest).not.toHaveBeenCalled();
  });

  it.each(['tickets', 'https://github.com/acme/tickets', 'acme/tickets/issues', ' '])('is refused before a GitHub read: %j', async (value) => {
    register({ web: web() });
    expect(await refusalOf(value)).toBe('Write the tickets repository as owner/repo, for example acme/web-private.');
    expect(rest).not.toHaveBeenCalled();
  });

  it('is refused for the tickets of another project, whether they are apart from its code or not', async () => {
    const other = { name: 'Api', path: join(root, 'api'), issue_prefix: 'API', github_repo: 'acme/api' };
    register({ web: web(), api: { ...other, issues_repo: 'acme/tickets' } });
    expect(await refusalOf('Acme/Tickets')).toBe('Acme/Tickets already holds the tickets of api. One tickets repository belongs to one project.');
    register({ web: web(), api: other });
    expect(await refusalOf('acme/api')).toBe('acme/api already holds the tickets of api. One tickets repository belongs to one project.');
    expect(rest).not.toHaveBeenCalled();
  });

  it('is refused when a second project has the same prefix', () => {
    const projects = { web: web(), copy: web({ name: 'Copy', path: join(root, 'copy') }) };
    expect(issuesRepoRefusal(projects, 'web', 'acme/tickets')).toContain('web and copy share its prefix');
  });

  it('is accepted for a project that names Linear but reads its issues from GitHub', () => {
    expect(issuesRepoRefusal({ web: web({ tracker: 'linear' }) }, 'web', 'acme/tickets')).toBeNull();
  });
});

describe('checkRepositories', () => {
  const pair = { tickets: 'acme/tickets', code: 'acme/web' };

  it('keeps a good answer for 60 seconds per pair, and asks once for two callers at the same time', async () => {
    vi.useFakeTimers();
    await Promise.all([checkRepositories(pair, {}, deps), checkRepositories(pair, {}, deps)]);
    await vi.advanceTimersByTimeAsync(59_000);
    await checkRepositories(pair, {}, deps);
    expect(rest).toHaveBeenCalledTimes(2);
    await checkRepositories({ ...pair, code: null }, {}, deps);
    expect(rest).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1_000);
    await checkRepositories(pair, {}, deps);
    expect(rest).toHaveBeenCalledTimes(5);
  });

  it('keeps a refusal for 5 seconds, and asks again at once with fresh', async () => {
    vi.useFakeTimers();
    delete github['acme/tickets'];
    expect((await checkRepositories(pair, {}, deps)).refusal).toContain('GitHub shows no repository acme/tickets');
    github['acme/tickets'] = 'private';
    await vi.advanceTimersByTimeAsync(4_000);
    expect((await checkRepositories(pair, {}, deps)).refusal).not.toBeNull();
    expect((await checkRepositories(pair, { fresh: true }, deps)).refusal).toBeNull();
    delete github['acme/tickets'];
    await checkRepositories(pair, { fresh: true }, deps);
    github['acme/tickets'] = 'private';
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await checkRepositories(pair, {}, deps)).refusal).toBeNull();
  });
});
