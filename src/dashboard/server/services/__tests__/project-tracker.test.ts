import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitHubApiError, LinearApiError } from '../../../../lib/errors.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import { NotImplementedError, TrackerAuthError, type Issue, type IssueTracker } from '../../../../lib/tracker/interface.js';
import { LinearTracker } from '../../../../lib/tracker/linear.js';
import {
  classifyTrackerError,
  createTrackerIssue,
  projectTrackerType,
  resolveProjectTracker,
  type ProjectTrackerDeps,
} from '../project-tracker.js';

const project = (overrides: Partial<ProjectConfig> = {}): ProjectConfig => ({ name: 'Mind', path: '/repo', issue_prefix: 'MIN', ...overrides } as ProjectConfig);

function fakeTracker(name: IssueTracker['name'], methods: Partial<IssueTracker> = {}): IssueTracker {
  return { name, ...methods } as IssueTracker;
}

function issue(n: number, description = `Body ${n}`): Issue {
  return {
    id: `id-${n}`, ref: `#${n}`, title: `T${n}`, description, state: 'open', labels: [],
    url: `https://github.com/acme/app/issues/${n}`, tracker: 'github', createdAt: 't', updatedAt: 't',
  };
}

function deps(type: ReturnType<ProjectTrackerDeps['resolveTrackerType']>, extra: Partial<ProjectTrackerDeps> = {}): Partial<ProjectTrackerDeps> & {
  createTracker: ReturnType<typeof vi.fn>;
  createJiraTrackerForProject: ReturnType<typeof vi.fn>;
  resolveTrackerType: ReturnType<typeof vi.fn>;
} {
  return {
    resolveTrackerType: vi.fn(() => type),
    resolveGitHubIssue: vi.fn(() => ({ isGitHub: true as const, owner: 'acme', repo: 'app', prefix: 'MIN', number: 1 })),
    createTracker: vi.fn((config: { type: IssueTracker['name'] }) => fakeTracker(config.type)),
    createJiraTrackerForProject: vi.fn(() => fakeTracker('jira')),
    ...extra,
  } as never;
}

describe('resolveProjectTracker', () => {
  it('probes <prefix>-1 and refuses gitlab', () => {
    const d = deps('gitlab');
    expect(resolveProjectTracker('mind', project(), d)).toEqual({ ok: false, reason: 'unsupported-tracker' });
    expect(d.resolveTrackerType).toHaveBeenCalledWith('MIN-1');
  });

  it('refuses a gitlab_repo-only project that the type resolver calls linear', () => {
    const d = deps('linear');
    expect(resolveProjectTracker('mind', project({ issue_prefix: undefined, gitlab_repo: 'acme/app' }), d)).toEqual({ ok: false, reason: 'unsupported-tracker' });
    expect(d.createTracker).not.toHaveBeenCalled();
  });

  it('derives the prefix from the project key without issue_prefix', () => {
    const d = deps('linear');
    const resolved = resolveProjectTracker('my-app', project({ issue_prefix: undefined }), d);
    expect(d.resolveTrackerType).toHaveBeenCalledWith('MYAPP-1');
    expect(resolved).toMatchObject({ ok: true, type: 'linear', prefix: 'MYAPP', team: 'MYAPP' });
  });

  it('probes the first of issue_prefixes when issue_prefix is unset', () => {
    const d = deps('rally');
    expect(resolveProjectTracker('enterprise-app', project({ issue_prefix: undefined, issue_prefixes: ['F', 'US'] }), d)).toMatchObject({ ok: true, type: 'rally', prefix: 'F' });
    expect(d.resolveTrackerType).toHaveBeenCalledWith('F-1');
  });

  it('builds a jira tracker for the project', () => {
    const d = deps('jira');
    const p = project();
    expect(resolveProjectTracker('mind', p, d)).toMatchObject({ ok: true, type: 'jira', team: null });
    expect(d.createJiraTrackerForProject).toHaveBeenCalledWith('mind', p);
  });

  it('builds a rally tracker with rally_project', () => {
    const d = deps('rally');
    expect(resolveProjectTracker('mind', project({ rally_project: 'Ops' }), d)).toMatchObject({ ok: true, type: 'rally' });
    expect(d.createTracker).toHaveBeenCalledWith({ type: 'rally', project: 'Ops' });
  });

  it('builds a github tracker for the resolved owner and repo', () => {
    const d = deps('github');
    expect(resolveProjectTracker('mind', project(), d)).toMatchObject({ ok: true, type: 'github', prefix: 'MIN', team: null });
    expect(d.createTracker).toHaveBeenCalledWith({ type: 'github', owner: 'acme', repo: 'app' });
  });

  it('answers no-tracker when github resolution fails', () => {
    const d = deps('github', { resolveGitHubIssue: vi.fn(() => ({ isGitHub: false as const })) });
    expect(resolveProjectTracker('mind', project(), d)).toEqual({ ok: false, reason: 'no-tracker' });
  });

  it('builds a linear tracker with team = prefix', () => {
    const d = deps('linear');
    expect(resolveProjectTracker('mind', project(), d)).toMatchObject({ ok: true, type: 'linear', prefix: 'MIN', team: 'MIN' });
    expect(d.createTracker).toHaveBeenCalledWith({ type: 'linear', team: 'MIN' });
  });

  it('answers tracker-auth for TrackerAuthError and no-tracker for other throws', () => {
    const auth = deps('linear', { createTracker: vi.fn(() => { throw new TrackerAuthError({ tracker: 'linear', message: 'no key' }); }) as never });
    expect(resolveProjectTracker('mind', project(), auth)).toEqual({ ok: false, reason: 'tracker-auth' });
    const other = deps('linear', { createTracker: vi.fn(() => { throw new Error('boom'); }) as never });
    expect(resolveProjectTracker('mind', project(), other)).toEqual({ ok: false, reason: 'no-tracker' });
  });
});

describe('projectTrackerType', () => {
  it('names the type for <prefix>-1 and null when resolution throws', () => {
    const resolveTrackerType = vi.fn(() => 'jira' as const);
    expect(projectTrackerType('mind', project(), { resolveTrackerType })).toBe('jira');
    expect(resolveTrackerType).toHaveBeenCalledWith('MIN-1');
    expect(projectTrackerType('mind', project(), { resolveTrackerType: () => { throw new Error('bad yaml'); } })).toBeNull();
  });

  it('names gitlab for a gitlab_repo-only project that the type resolver calls linear', () => {
    const resolveTrackerType = () => 'linear' as const;
    expect(projectTrackerType('mind', project({ issue_prefix: undefined, gitlab_repo: 'acme/app' }), { resolveTrackerType })).toBe('gitlab');
    expect(projectTrackerType('mind', project({ gitlab_repo: 'acme/app' }), { resolveTrackerType })).toBe('linear');
  });
});

describe('resolveProjectTracker agrees with resolveTrackerType', () => {
  const saved = { home: process.env.HOME, overdeck: process.env.OVERDECK_HOME };
  let dir: string | null = null;

  afterEach(async () => {
    if (saved.home === undefined) delete process.env.HOME; else process.env.HOME = saved.home;
    if (saved.overdeck === undefined) delete process.env.OVERDECK_HOME; else process.env.OVERDECK_HOME = saved.overdeck;
    vi.resetModules();
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  it('picks the same type as resolveTrackerType(prefix-1) for both linear shapes, and gitlab for gitlab_repo alone', async () => {
    dir = await mkdtemp(join(tmpdir(), 'project-tracker-'));
    process.env.HOME = dir;
    process.env.OVERDECK_HOME = dir;
    await writeFile(join(dir, 'projects.yaml'), [
      'projects:',
      '  lexerra:',
      '    name: Lexerra',
      '    path: /repo/lexerra',
      '    tracker: linear',
      '    issue_prefix: LEX',
      '    github_repo: acme/lexerra',
      '  mind:',
      '    name: Mind',
      '    path: /repo/mind',
      '    tracker: linear',
      '    issue_prefix: MIN',
      '  lab:',
      '    name: Lab',
      '    path: /repo/lab',
      '    gitlab_repo: acme/lab',
      '',
    ].join('\n'));
    vi.resetModules();
    const projects = await import('../../../../lib/projects.js');
    const utils = await import('../../../../lib/tracker-utils.js');
    const mod = await import('../project-tracker.js');
    const { projects: registered } = projects.loadProjectsConfigSync();
    const createTracker = vi.fn((config: { type: IssueTracker['name'] }) => fakeTracker(config.type));

    const lexerra = mod.resolveProjectTracker('lexerra', registered.lexerra as ProjectConfig, { createTracker: createTracker as never });
    expect(utils.resolveTrackerType('LEX-1')).toBe('github');
    expect(lexerra).toMatchObject({ ok: true, type: 'github' });
    expect(createTracker).toHaveBeenCalledWith({ type: 'github', owner: 'acme', repo: 'lexerra' });

    const mind = mod.resolveProjectTracker('mind', registered.mind as ProjectConfig, { createTracker: createTracker as never });
    expect(utils.resolveTrackerType('MIN-1')).toBe('linear');
    expect(mind).toMatchObject({ ok: true, type: 'linear', team: 'MIN' });

    const lab = registered.lab as ProjectConfig;
    expect(mod.resolveProjectTracker('lab', lab, { createTracker: createTracker as never })).toEqual({ ok: false, reason: 'unsupported-tracker' });
    expect(mod.projectTrackerType('lab', lab)).toBe('gitlab');
  });
});

describe('classifyTrackerError', () => {
  it.each([
    ['TrackerAuthError', new TrackerAuthError({ tracker: 'github', message: 'no token' }), true],
    ['NotImplementedError', new NotImplementedError({ feature: 'createIssue' }), true],
    ['a Linear failure before the create', new LinearApiError({ operation: 'createIssue:lookupTeam', message: 'x' }), true],
    ['a Linear failure of the create', new LinearApiError({ operation: 'createIssue', message: 'x' }), false],
    ['a Linear failure after the create', new LinearApiError({ operation: 'createIssue:fetchCreated', message: 'x' }), false],
    ['status 422', new GitHubApiError({ operation: 'createIssue', status: 422, message: 'x' }), true],
    ['status 500', new GitHubApiError({ operation: 'createIssue', status: 500, message: 'x' }), false],
    ['status 429', new GitHubApiError({ operation: 'createIssue', status: 429, message: 'x' }), false],
    ['status 408', new GitHubApiError({ operation: 'createIssue', status: 408, message: 'x' }), false],
    ['a timeout', { _tag: 'TimeoutError', message: 'timed out' }, false],
    ['an error without status', new Error('socket hang up'), false],
  ])('classifies %s', (_name, error, definitive) => {
    expect(classifyTrackerError(error).definitive).toBe(definitive);
  });

  it('redacts and cuts the message to 300 characters', () => {
    const key = 'sk-' + 'ant-' + 'api03-' + 'Z9y8X7w6V5u4T3s2';
    const { message } = classifyTrackerError(new Error(`failed with ${key} ${'x'.repeat(400)}`));
    expect(message).not.toContain(key);
    expect(message.length).toBeLessThanOrEqual(300);
  });
});

describe('createTrackerIssue', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('returns the created issue', async () => {
    const tracker = fakeTracker('github', { createIssue: () => Effect.succeed(issue(7)) });
    expect(await createTrackerIssue(tracker, { title: 'T' })).toEqual({ ok: true, issue: issue(7) });
  });

  it('classifies 422 and auth failures as definitive and 500 as not', async () => {
    const fail422 = fakeTracker('github', { createIssue: () => Effect.fail(new GitHubApiError({ operation: 'createIssue', status: 422, message: 'x' })) });
    const fail500 = fakeTracker('github', { createIssue: () => Effect.fail(new GitHubApiError({ operation: 'createIssue', status: 500, message: 'x' })) });
    const failAuth = fakeTracker('github', { createIssue: () => Effect.fail(new TrackerAuthError({ tracker: 'github', message: 'x' })) });
    expect(await createTrackerIssue(fail422, { title: 'T' })).toMatchObject({ ok: false, definitive: true });
    expect(await createTrackerIssue(fail500, { title: 'T' })).toMatchObject({ ok: false, definitive: false });
    expect(await createTrackerIssue(failAuth, { title: 'T' })).toMatchObject({ ok: false, definitive: true });
  });

  it('reports a Linear team that does not exist as definitive, with no create sent', async () => {
    const tracker = new LinearTracker('test-api-key', { team: 'NOPE' });
    const createIssue = vi.fn();
    (tracker as unknown as { client: unknown }).client = { teams: async () => ({ nodes: [] }), createIssue };
    expect(await createTrackerIssue(tracker, { title: 'T', team: 'NOPE' })).toEqual({ ok: false, definitive: true, message: 'Team not found: NOPE' });
    expect(createIssue).not.toHaveBeenCalled();
  });

  it('reports a thrown createIssue as not definitive', async () => {
    const throwing = fakeTracker('github', { createIssue: () => { throw new GitHubApiError({ operation: 'createIssue', status: 422, message: 'x' }); } });
    expect(await createTrackerIssue(throwing, { title: 'T' })).toMatchObject({ ok: false, definitive: false });
  });

  it('times out after 30 seconds as not definitive', async () => {
    vi.useFakeTimers();
    const createIssue = vi.fn(() => Effect.never);
    const hanging = fakeTracker('github', { createIssue });
    let settled: unknown = null;
    const pending = createTrackerIssue(hanging, { title: 'T' }).then((result) => { settled = result; return result; });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toMatchObject({ ok: false, definitive: false });
    expect(createIssue).toHaveBeenCalledTimes(1);
  });
});
