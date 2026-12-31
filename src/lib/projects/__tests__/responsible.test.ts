/**
 * PAN-7850: which of two homes acts on a project. OVERDECK_HOME is the folder of this Vitest worker, so this
 * process runs in an other home; HOME is a temp folder with the home of the user in it.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OVERDECK_HOME } from '../../paths.js';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig, type ProjectConfig } from '../../projects.js';
import { assertIssueOurs, isIssueOurs, isPrefixOurs, issueResponsibility, pathResponsibility, projectResponsibility, registerThisHome } from '../responsible.js';

const DAY_MS = 24 * 60 * 60 * 1000;
let root: string;
let usersHome: string;
let self: string;

/** A home with a dashboard that wrote its log `daysAgo` days ago. */
function home(path: string, projects: Record<string, Partial<ProjectConfig>> | string, daysAgo = 0): string {
  mkdirSync(join(path, 'logs'), { recursive: true });
  const log = join(path, 'logs', 'dashboard.log');
  writeFileSync(log, '');
  const at = new Date(Date.now() - daysAgo * DAY_MS); // wall-clock-ok: the age of a file, nothing waits
  utimesSync(log, at, at);
  writeFileSync(join(path, 'projects.yaml'), typeof projects === 'string' ? projects : JSON.stringify({ projects }));
  return path;
}

function registered(path: string, since: string): void {
  mkdirSync(join(usersHome, 'homes'), { recursive: true });
  writeFileSync(join(usersHome, 'homes', `${path.replace(/\W/g, '')}.json`), JSON.stringify({ path, since }));
}

const reasonOf = (answer: ReturnType<typeof projectResponsibility>): string => (answer.ours ? 'ours' : answer.reason);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'responsible-')));
  usersHome = join(root, '.overdeck');
  vi.stubEnv('HOME', root);
  mkdirSync(OVERDECK_HOME, { recursive: true });
  self = realpathSync(OVERDECK_HOME);
  mkdirSync(join(root, 'app'));
  saveProjectsConfig({ projects: { app: { name: 'App', path: join(root, 'app'), issue_prefix: 'APP', github_repo: 'Acme/App' } } });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  rmSync(root, { recursive: true, force: true });
});

describe('a project that the home of the user registers too', () => {
  it.each<[string, Partial<ProjectConfig>]>([
    ['the same GitHub repository in another case', { path: '/elsewhere', github_repo: 'acme/app' }],
    ['the same folder through a link', { path: '~/link' }],
    ['the same folder as a repository of a project with several', { path: '~', workspace: { repos: [{ name: 'app', path: 'app' }] } }],
  ])('is not ours: %s', (_name, project) => {
    symlinkSync(join(root, 'app'), join(root, 'link'));
    home(usersHome, { real: project });
    expect(reasonOf(projectResponsibility('app'))).toMatch(/only looks at app: the dashboard of ~\/\.overdeck is responsible for it\. To change that, remove the project from ~\/\.overdeck\/projects\.yaml\.$/);
    expect(issueResponsibility('app-7').ours).toBe(false);
    expect(pathResponsibility(join(root, 'app', 'workspaces', 'feature-app-7')).ours).toBe(false);
  });

  it('is ours when that dashboard was silent for more than 30 days', () => {
    home(usersHome, { real: { path: '/elsewhere', github_repo: 'acme/app' } }, 31);
    expect(projectResponsibility('app')).toEqual({ ours: true });
  });

  it('is not ours after 29 days', () => {
    home(usersHome, { real: { path: '/elsewhere', github_repo: 'acme/app' } }, 29);
    expect(projectResponsibility('app').ours).toBe(false);
  });
});

describe('with the home of the user in use', () => {
  it('a project that only this home registers is ours, also with the same ticket prefix there', () => {
    home(usersHome, { real: { path: '/elsewhere', issue_prefix: 'APP', github_repo: 'acme/other' } });
    expect(projectResponsibility('app')).toEqual({ ours: true });
    expect(issueResponsibility('APP-1')).toEqual({ ours: true });
  });

  it('an issue and a folder of no project here are not ours', () => {
    home(usersHome, {});
    expect(reasonOf(issueResponsibility('pan-1'))).toMatch(/only looks at PAN-1: no project in its projects\.yaml owns it\.$/);
    expect(pathResponsibility('/no/project').ours).toBe(false);
    expect(projectResponsibility('gone').ours).toBe(false);
  });

  it('nothing is ours while its projects.yaml cannot be read', () => {
    home(usersHome, 'projects: [');
    expect(reasonOf(projectResponsibility('app'))).toContain('~/.overdeck/projects.yaml cannot be read');
  });

  it('nothing is ours while our own projects.yaml cannot be read', () => {
    home(usersHome, {});
    writeFileSync(PROJECTS_CONFIG_FILE, 'projects: [');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(reasonOf(issueResponsibility('APP-1'))).toContain('its projects.yaml cannot be read');
  });
});

describe('two other homes with the same project', () => {
  const EARLY = '2026-01-01T00:00:00.000Z';
  const LATE = '2026-02-01T00:00:00.000Z';
  const both = (mine: string | null, theirs: string) => {
    const second = home(join(root, 'second'), { app: { path: join(root, 'app') } });
    registered(second, theirs);
    if (mine) registered(self, mine);
  };

  it('is ours when this home was registered first', () => {
    both(EARLY, LATE);
    expect(projectResponsibility('app')).toEqual({ ours: true });
  });

  it('is not ours when the other one was, or when this one never registered', () => {
    both(LATE, EARLY);
    expect(reasonOf(projectResponsibility('app'))).toContain('the dashboard of ~/second is responsible for it');
    rmSync(join(usersHome, 'homes', `${self.replace(/\W/g, '')}.json`));
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6_000);
    expect(projectResponsibility('app').ours).toBe(false);
  });

  it('goes by path when both have the same time', () => {
    both(EARLY, EARLY);
    expect(projectResponsibility('app').ours).toBe(self < join(root, 'second'));
  });
});

it('everything is ours in the only home, and in the home of the user itself', () => {
  expect(issueResponsibility('ANY-1')).toEqual({ ours: true });
  registered(home(join(root, 'second'), 'projects: ['), '2026-01-01T00:00:00.000Z');
  mkdirSync(join(root, 'linked'));
  symlinkSync(self, join(root, 'linked', '.overdeck'));
  vi.stubEnv('HOME', join(root, 'linked'));
  expect(issueResponsibility('ANY-1')).toEqual({ ours: true });
});

describe('the refusal of a start', () => {
  it('names the reason, and leaves the roles alone whose id is an agent', () => {
    home(usersHome, {});
    for (const role of ['plan', 'work', 'review', 'test', 'ship', 'strike'] as const) {
      expect(() => assertIssueOurs('PAN-1', role)).toThrow('only looks at PAN-1');
    }
    for (const role of ['worker', 'sequencer', 'knowledge', 'flywheel'] as const) {
      expect(() => assertIssueOurs('worker-1', role)).not.toThrow();
    }
  });
});

it('a patrol logs the reason once per project, and once per ticket prefix without one', () => {
  home(usersHome, { real: { path: join(root, 'app') } });
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  for (let tick = 0; tick < 2; tick++) {
    for (const id of ['APP-1', 'APP-2', 'APP-3', 'NONE-1', 'NONE-2']) expect(isIssueOurs(id)).toBe(false);
  }
  const lines = log.mock.calls.map(([line]) => String(line));
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain('only looks at app:');
  expect(lines[1]).toContain('only looks at NONE-1:');
});

it('a ticket without a chosen project of a shared prefix is ours when all its projects are (PAN-7807)', () => {
  saveProjectsConfig({ projects: {
    app: { name: 'App', path: join(root, 'app'), issue_prefix: 'APP', github_repo: 'Acme/App', tracker: 'jira' },
    api: { name: 'Api', path: join(root, 'api'), issue_prefix: 'APP', github_repo: 'Acme/Api', tracker: 'jira' },
  } });
  home(usersHome, {});
  expect(issueResponsibility('APP-7')).toEqual({ ours: true });
  home(usersHome, { real: { path: '/elsewhere/api', github_repo: 'acme/api' } });
  expect(reasonOf(issueResponsibility('APP-7'))).toContain('only looks at api:');
  expect(isPrefixOurs('APP')).toBe(true);
  home(usersHome, { real: { path: '/elsewhere/api', github_repo: 'acme/api' }, more: { path: '/elsewhere/app', github_repo: 'acme/app' } });
  expect(isPrefixOurs('APP')).toBe(false);
});

describe('registerThisHome', () => {
  it('writes one fact and never changes it', async () => {
    await registerThisHome();
    const [file] = readdirSync(join(usersHome, 'homes'));
    expect(file).toMatch(/^[0-9a-f]{16}\.json$/);
    const first = readFileSync(join(usersHome, 'homes', file!), 'utf-8');
    expect(JSON.parse(first)).toMatchObject({ path: self });
    vi.spyOn(Date.prototype, 'toISOString').mockReturnValue('2030-01-01T00:00:00.000Z');
    await registerThisHome();
    expect(readFileSync(join(usersHome, 'homes', file!), 'utf-8')).toBe(first);
  });

  it('writes nothing for the home of the user', async () => {
    symlinkSync(self, usersHome);
    await registerThisHome();
    expect(readdirSync(self)).not.toContain('homes');
  });
});

describe('tickets in issues_repo (PAN-8020)', () => {
  const split = (extra: Partial<ProjectConfig> = {}): void => saveProjectsConfig({
    projects: { app: { name: 'App', path: join(root, 'app'), issue_prefix: 'APP', github_repo: 'acme/app', issues_repo: 'acme/tickets', ...extra } },
  });

  it('is not ours when the home of the user has only the tickets repository in common', () => {
    split();
    home(usersHome, { real: { path: '/elsewhere', github_repo: 'acme/other', issues_repo: 'Acme/Tickets' } });
    expect(projectResponsibility('app').ours).toBe(false);
  });

  it.each([['this home', () => undefined], ['the home of the user', () => vi.stubEnv('OVERDECK_HOME', '')]])('asks both stops in %s', (_name, use) => {
    use();
    split({ issues_repo: 'tickets' });
    expect(reasonOf(issueResponsibility('app-7'))).toContain('is not owner/repo');
    split();
    expect(issueResponsibility('APP-7')).toEqual({ ours: true });
    mkdirSync(join(root, 'app', 'workspaces', 'feature-app-7', 'src'), { recursive: true });
    expect(reasonOf(issueResponsibility('app-7'))).toContain('older than issues_repo');
    expect(() => assertIssueOurs('APP-7', 'work')).toThrow('older than issues_repo');
    expect(issueResponsibility('APP-8')).toEqual({ ours: true });
  });
});
