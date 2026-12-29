/**
 * PAN-8011: an issue that nobody started is `planned` wherever its plan is, and
 * one that was started stays `working`. Real git repositories in a temporary
 * folder; each shape goes through the single and the batch loader.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackendPane } from '@overdeck/contracts';

const project = vi.hoisted(() => ({ path: '' }));
vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  resolveProjectFromIssueSync: () => ({ projectPath: project.path }),
}));
const planHome = vi.hoisted(() => ({ path: '' }));
vi.mock('../../pan-dir/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../pan-dir/paths.js')>();
  return { ...actual, resolvePlanHome: (projectRoot: string) => planHome.path || actual.resolvePlanHome(projectRoot) };
});
const gitCalls = vi.hoisted(() => [] as string[][]);
vi.mock('../../spawn-helper/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../spawn-helper/client.js')>();
  return {
    ...actual,
    execFileRead: (...call: Parameters<typeof actual.execFileRead>) => {
      gitCalls.push([...call[1]]);
      return actual.execFileRead(...call);
    },
  };
});

import { _resetBranchPlansForTests } from '../../xbrief/branch-plan.js';
import { _resetOriginSpecsForTests } from '../../xbrief/origin-plans.js';
import { _resetBranchWorkForTests } from '../branch-work.js';
import { getDerivedIssueState, loadIssueStatesForProject, type IssueStateLoaderDeps } from '../derived-issue-state.js';
import { _resetFeatureBranchCacheForTests } from '../feature-branch-cache.js';
import type { WorkStartFacts } from '../work-start-state.js';

const NOW = Date.parse('2026-12-29T12:00:00Z');
const FINALIZE = 'chore(plan): finalize\n\nPlan-Finalized: abc123';
const specPath = (id: string) => `.pan/specs/2026-12-29-${id}-title.xbrief.json`;
const spec = (id: string, status = 'proposed') => JSON.stringify({
  xBRIEFInfo: { version: '0.8' }, plan: { id: id.toLowerCase(), title: 'Plan', status, sequence: 2, items: [] },
});

let root: string;
let repo: string;
let ids: number;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });

function write(base: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(base, rel)), { recursive: true });
    writeFileSync(join(base, rel), content, 'utf8');
  }
}

/** One commit on `branch`, which is cut from main when it is new. The checkout goes back to main. */
function commit(branch: string, message: string, files: Record<string, string>): void {
  const known = git(repo, 'branch', '--list', branch).trim() !== '';
  git(repo, 'switch', '-q', ...(known ? [branch] : ['-c', branch]));
  write(repo, files);
  git(repo, 'add', '-A', '--', ...Object.keys(files));
  git(repo, 'commit', '-q', '-m', message);
  git(repo, 'switch', '-q', 'main');
}

/** A new issue whose plan is finalized on its feature branch. */
function planned(status = 'proposed', message = FINALIZE): { id: string; branch: string } {
  const id = `PAN-${++ids}`;
  const branch = `feature/${id.toLowerCase()}`;
  commit(branch, message, { [specPath(id)]: spec(id, status) });
  return { id, branch };
}

const workspaceOf = (id: string) => join(repo, 'workspaces', `feature-${id.toLowerCase()}`);
/** The remote-tracking branch as a fetch leaves it, without a local one. */
function remoteOnly(branch: string): void {
  git(repo, 'update-ref', `refs/remotes/origin/${branch}`, branch);
  git(repo, 'branch', '-q', '-D', branch);
}

const batch = (id: string, deps: Parameters<typeof loadIssueStatesForProject>[2] = {}) => {
  _resetFeatureBranchCacheForTests();
  return loadIssueStatesForProject(repo, [id], {
    now: () => NOW, panes: [], issues: { [id]: { open: true, labels: [] } },
    listPullRequests: async () => [], readWorkStart: () => null, ...deps,
  }).then((states) => states.get(id)!);
};
const single = (id: string, deps: IssueStateLoaderDeps = {}) => getDerivedIssueState(id, {
  now: () => NOW, panes: [], issue: { open: true, labels: [] },
  readPr: async () => null, readPaneText: async () => '', readWorkStart: () => null, ...deps,
});
/** The state by both loaders. */
const states = async (id: string, deps: IssueStateLoaderDeps = {}) => [(await single(id, deps)).state, (await batch(id, deps)).state];
const PLANNED = ['planned', 'planned'];
const WORKING = ['working', 'working'];

beforeEach(() => {
  ids = 0;
  gitCalls.length = 0;
  planHome.path = '';
  _resetBranchWorkForTests();
  _resetBranchPlansForTests();
  _resetOriginSpecsForTests();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'branch-work-')));
  writeFileSync(join(root, 'empty-gitconfig'), '');
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'empty-gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  repo = join(root, 'repo');
  project.path = repo;
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@overdeck.local');
  git(repo, 'config', 'user.name', 'Overdeck Test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  write(repo, { '.gitignore': 'workspaces/\n' });
  git(repo, 'add', '.gitignore');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'main');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('the four shapes', () => {
  it('a plan in a workspace is planned', async () => {
    const { id, branch } = planned();
    git(repo, 'worktree', 'add', '-q', workspaceOf(id), branch);
    expect(await states(id)).toEqual(PLANNED);
  });

  it('a plan without a workspace is planned', async () => {
    const { id } = planned();
    write(repo, { [specPath(id)]: spec(id) });
    expect(await states(id)).toEqual(PLANNED);
  });

  it.each(['running', 'blocked', 'completed'])('a plan that is %s was started, in a workspace and on a branch', async (status) => {
    const inWorkspace = planned();
    git(repo, 'worktree', 'add', '-q', workspaceOf(inWorkspace.id), inWorkspace.branch);
    write(workspaceOf(inWorkspace.id), { [specPath(inWorkspace.id)]: spec(inWorkspace.id, status) });
    expect(await states(inWorkspace.id)).toEqual(WORKING);

    const onBranch = planned(status);
    expect(await states(onBranch.id)).toEqual(WORKING);
    remoteOnly(onBranch.branch);
    expect(await states(onBranch.id)).toEqual(WORKING);
  });

  it('a plan on a branch only is planned, on the local and on the fetched one', async () => {
    const { id, branch } = planned();
    expect(await states(id)).toEqual(PLANNED);
    expect(await batch(id)).not.toHaveProperty('plan');
    remoteOnly(branch);
    expect(await states(id)).toEqual(PLANNED);
  });
});

describe('what proves a start', () => {
  it('a stopped agent leaves a started plan working, also where the project folder is no git repository', async () => {
    const stopped: BackendPane = { id: 'p', issue: 'PAN-90', role: 'work', harness: 'claude-code', model: 'test', state: 'exited', terminalId: 't' };
    project.path = join(root, 'polyrepo');
    repo = project.path;
    write(workspaceOf('PAN-90'), { [specPath('PAN-90')]: spec('PAN-90', 'running') });
    expect(await states('PAN-90', { panes: [stopped] })).toEqual(WORKING);
    write(workspaceOf('PAN-91'), { [specPath('PAN-91')]: spec('PAN-91') });
    expect(await states('PAN-91')).toEqual(PLANNED);
  });

  it('the status in the main checkout proves nothing', async () => {
    write(repo, { [specPath('PAN-92')]: spec('PAN-92', 'running') });
    expect(await states('PAN-92')).toEqual(PLANNED);
  });

  it('planning commits and a merge of main are no work; one source file is', async () => {
    const id = 'PAN-1';
    const branch = 'feature/pan-1';
    commit(branch, FINALIZE, { [specPath(id)]: spec(id), 'docs/design/mock.html': 'x' });
    commit(branch, 'docs(mobile): the draft', { '.pan/drafts/PAN-1.md': 'x' });
    commit('main', 'other work', { 'other.ts': 'x' });
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'main');
    git(repo, 'switch', '-q', branch);
    git(repo, 'merge', '-q', '--no-edit', 'main');
    git(repo, 'switch', '-q', 'main');
    expect(await states(id)).toEqual(PLANNED);

    commit(branch, 'feat: build it', { 'src/a.ts': 'x' });
    expect(await states(id)).toEqual(WORKING);
    remoteOnly(branch);
    expect(await states(id)).toEqual(WORKING);
  });

  it('the legacy finalize subject counts, and an empty commit is not planning', async () => {
    commit('feature/pan-1', 'chore(plan): complete planning for PAN-1', { [specPath('PAN-1')]: spec('PAN-1'), 'docs/design/mock.html': 'x' });
    expect(await states('PAN-1')).toEqual(PLANNED);
    git(repo, 'switch', '-q', 'feature/pan-1');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'evidence');
    git(repo, 'switch', '-q', 'main');
    expect(await states('PAN-1')).toEqual(WORKING);
  });

  it('a fetched branch without a plan changes nothing', async () => {
    commit('feature/pan-1', 'feat: old work', { 'src/a.ts': 'x' });
    remoteOnly('feature/pan-1');
    expect(await states('PAN-1')).toEqual(['backlog', 'backlog']);
  });

  it('a parked plan stays parked', async () => {
    const { id } = planned();
    expect((await single(id, { issue: { open: true, labels: ['parked'] } })).state).toBe('parked');
    expect((await batch(id, { issues: { [id]: { open: true, labels: ['parked'] } } })).state).toBe('parked');
  });

  it('an accepted start without an agent is planned and says so', async () => {
    const { id } = planned('running');
    const readWorkStart = (): WorkStartFacts => ({
      lastHandoff: { type: 'handoff.started', at: new Date(NOW - 60 * 60_000).toISOString() }, workAgentStartedAt: null,
    });
    for (const derived of [await single(id, { readWorkStart }), await batch(id, { readWorkStart })]) {
      expect(derived).toMatchObject({ state: 'planned', workStart: { status: 'not-started' } });
    }
  });
});

describe('commits that were fetched and are not on the local branch', () => {
  /** Another machine goes on from the local branch and pushes; this one only fetches. */
  function fetched(branch: string, message: string, files: Record<string, string>): void {
    const here = git(repo, 'rev-parse', branch).trim();
    commit(branch, message, files);
    git(repo, 'update-ref', `refs/remotes/origin/${branch}`, branch);
    git(repo, 'update-ref', `refs/heads/${branch}`, here);
  }

  it('work on the fetched branch was started, also beside a workspace', async () => {
    const { id, branch } = planned();
    fetched(branch, 'feat: build it', { 'src/a.ts': 'x' });
    expect(await states(id)).toEqual(WORKING);
    git(repo, 'worktree', 'add', '-q', workspaceOf(id), branch);
    expect(await states(id)).toEqual(WORKING);
  });

  it('a fetched plan that is running was started; more planning is not work', async () => {
    const started = planned();
    fetched(started.branch, 'chore(workspace): plan artifacts', { [specPath(started.id)]: spec(started.id, 'running') });
    expect(await states(started.id)).toEqual(WORKING);

    const waiting = planned();
    fetched(waiting.branch, 'docs(workspace): the draft', { '.pan/drafts/x.md': 'x' });
    expect(await states(waiting.id)).toEqual(PLANNED);
  });

  it('a new local plan stands against the older one on the remote', async () => {
    const { id, branch } = planned('running');
    git(repo, 'update-ref', `refs/remotes/origin/${branch}`, branch);
    commit(branch, FINALIZE, { [specPath(id)]: spec(id), 'docs/design/new.html': 'x' });
    expect(await states(id)).toEqual(PLANNED);
  });
});

describe('a plan home that is a repository of its own', () => {
  it('a plan on its branch only is planned, and a started one is working', async () => {
    const waiting = planned();
    const started = planned('running');
    project.path = join(root, 'wrapper');
    mkdirSync(project.path);
    planHome.path = repo;
    for (const [id, state] of [[waiting.id, 'planned'], [started.id, 'working']] as const) {
      expect((await single(id)).state).toBe(state);
      _resetFeatureBranchCacheForTests();
      const read = await loadIssueStatesForProject(project.path, [id], {
        now: () => NOW, panes: [], issues: { [id]: { open: true, labels: [] } },
        listPullRequests: async () => [], readWorkStart: () => null,
      });
      expect(read.get(id)?.state).toBe(state);
    }
  });
});

describe('what git cannot answer', () => {
  const ahead = { aheadOfMain: 1, pushed: false };
  const committedAt = new Date(NOW).toISOString();

  it('a failed log keeps a branch working, and is asked again', async () => {
    write(workspaceOf('PAN-1'), { [specPath('PAN-1')]: spec('PAN-1') });
    const readBranch = async (_project: string, name: string) => (name.startsWith('origin/') ? null : { name, ...ahead, committedAt });
    expect(await states('PAN-1', { readBranch })).toEqual(WORKING);
    planned();
    expect(await states('PAN-1', { readBranch })).toEqual(PLANNED);
  });

  it('a branch without a commit time stays working, and git log does not run', async () => {
    const { id } = planned();
    const readBranch = async (_project: string, name: string) => (name.startsWith('origin/') ? null : { name, ...ahead });
    expect(await states(id, { readBranch })).toEqual(WORKING);
    expect(gitCalls.filter((args) => args.includes('log'))).toEqual([]);
  });

  it('a branch with nothing but a merge, or with a plan that cannot be read, stays working', async () => {
    commit('feature/pan-1', FINALIZE, { [specPath('PAN-1')]: '{' });
    expect(await states('PAN-1')).toEqual(WORKING);

    write(workspaceOf('PAN-2'), { [specPath('PAN-2')]: spec('PAN-2') });
    git(repo, 'switch', '-q', '-c', 'feature/pan-2');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'on main soon');
    const side = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'switch', '-q', 'main');
    commit('main', 'other', { 'other.ts': 'x' });
    git(repo, 'switch', '-q', 'feature/pan-2');
    git(repo, 'merge', '-q', '--no-edit', 'main');
    git(repo, 'switch', '-q', 'main');
    git(repo, 'merge', '-q', '--no-edit', side);
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'main');
    expect((await single('PAN-2')).branch?.aheadOfMain).toBe(1);
    expect(await states('PAN-2')).toEqual(WORKING);
  });
});

describe('the cost', () => {
  const logs = () => gitCalls.filter((args) => args.includes('log')).map((args) => args.at(-1));
  const planReads = () => gitCalls.filter((args) => args[0] === 'ls-tree' && args.includes('--full-tree'));
  const readAll = (issueIds: string[], deps: Parameters<typeof loadIssueStatesForProject>[2] = {}) => {
    _resetFeatureBranchCacheForTests();
    gitCalls.length = 0;
    return loadIssueStatesForProject(repo, issueIds, {
      now: () => NOW, panes: [], issues: Object.fromEntries(issueIds.map((id) => [id, { open: true, labels: [] }])),
      listPullRequests: async () => [], readWorkStart: () => null, ...deps,
    });
  };

  it('asks git once per tip', async () => {
    const a = planned();
    const b = planned();
    await readAll([a.id, b.id]);
    expect(logs()).toEqual([`origin/main..${a.branch}`, `origin/main..${b.branch}`]);
    expect(planReads()).toHaveLength(2);

    await readAll([a.id, b.id]);
    expect(logs()).toEqual([]);
    expect(planReads()).toEqual([]);

    commit(b.branch, 'feat: work', { 'src/b.ts': 'x' });
    const read = await readAll([a.id, b.id]);
    expect(logs()).toEqual([`origin/main..${b.branch}`]);
    expect([read.get(a.id)?.state, read.get(b.id)?.state]).toEqual(['planned', 'working']);
  });

  it('asks nothing for a pull request, a live pane, a closed issue or a branch that is not ahead', async () => {
    const withPr = planned();
    const live = planned();
    const closed = planned();
    git(repo, 'branch', '-q', 'feature/pan-50', 'main');
    await readAll([withPr.id, live.id, closed.id, 'PAN-50', 'PAN-51'], {
      panes: [{ id: 'p', issue: live.id, role: 'work', harness: 'claude-code', model: 'test', state: 'working', terminalId: 't' }],
      issues: {
        ...Object.fromEntries([withPr.id, live.id, 'PAN-50', 'PAN-51'].map((id) => [id, { open: true, labels: [] }])),
        [closed.id]: { open: false, labels: [] },
      },
      listPullRequests: async () => [{ number: 7, url: 'https://example.test/7', state: 'OPEN', headRefName: withPr.branch }],
    });
    expect(logs()).toEqual([]);
    expect(planReads()).toEqual([]);
  });
});
