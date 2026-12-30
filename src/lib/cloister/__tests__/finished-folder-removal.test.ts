/**
 * PAN-7991: which folder of a finished ticket goes, and what keeps one. Real: git, the worktrees, projects.yaml, the
 * checks of the work and the copy of the records. Fake: the tracker, the merge check, the use of the folder and the clock.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ paused: false, remove_workspace: true, directories: [] as string[] }));
vi.mock('../../overdeck/control-settings.js', async (original) => ({ ...(await original<object>()), isDeaconGloballyPaused: () => state.paused }));
vi.mock('../config.js', async (original) => ({ ...(await original<object>()), loadCloisterConfigSync: () => ({ close_out: state }) }));
// The real door asks Docker to delete what this user cannot.
vi.mock('../../workspace-manager/remove-directory.js', () => ({
  removeWorkspaceDirectory: async (path: string) => {
    state.directories.push(path);
    execFileSync('chmod', ['-R', 'u+w', path]);
    rmSync(path, { recursive: true });
  },
}));

import { invalidateProjectsConfigCache, PROJECTS_CONFIG_FILE } from '../../projects.js';
import { collectClosedIssueWorkspaces } from '../../workspaces/closed-issue-workspaces.js';
import { issueRecordsFolder, readRemovedFolder } from '../../workspaces/kept-records.js';
import { commitsLostByBranchRemoval } from '../../workspaces/removal-guard.js';
import { writeFolderKeep } from '../../workspaces/keep-folder.js';
import { removeFinishedFolders, RemovalMemory, type FinishedFolderDeps } from '../finished-folder-removal.js';

// Real git in every test: slow beside other work on the machine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse('2026-12-29T12:00:00Z');
const BRANCH = 'feature/lin-1';

let root: string;
let project: string;
let folder: string;
let now: number;
let issue: { state: 'open' | 'closed'; closedAt: string | null };
let listed: 'open' | 'closed';
let reasons: string[];
let deps: Partial<FinishedFolderDeps>;
const readIssue = vi.fn(async (_id: string) => issue);
const commitsLost = vi.fn(async (_id: string, _path: string): Promise<string | null> => null);
const use = vi.fn(async (_folder: string, _id: string): Promise<string | null> => null);
const announce = vi.fn(async (_id: string, _message: string) => true);
const removeDocker = vi.fn(async (_id: string) => undefined);

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const commit = (cwd: string, file: string) => { write(join(cwd, file), `${file}\n`); git(cwd, 'add', '-A'); git(cwd, 'commit', '-qm', file); };
const pass = () => removeFinishedFolders(deps);
const daysAgo = (days: number) => new Date(now - days * DAY).toISOString();

function repository(path: string): void {
  git(root, 'init', '-q', '--bare', '-b', 'main', `${path}.origin.git`);
  git(root, 'init', '-q', '-b', 'main', path);
  git(path, 'remote', 'add', 'origin', `${path}.origin.git`);
  writeFileSync(join(path, '.gitignore'), 'workspaces/\n.tmp/\n.env\nvendor/\n');
  commit(path, 'a.txt');
  git(path, 'push', '-q', 'origin', 'main');
}
function worktree(repo: string, path: string): void {
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, path, 'main');
  commit(path, 'work.txt');
  git(path, 'push', '-q', 'origin', BRANCH);
}
function register(workspace = ''): void {
  if (!PROJECTS_CONFIG_FILE.startsWith(tmpdir())) throw new Error(`refusing to write ${PROJECTS_CONFIG_FILE}`);
  write(PROJECTS_CONFIG_FILE, `projects:\n  app: { name: app, path: ${project}, issue_prefix: LIN${workspace} }\n`);
  invalidateProjectsConfigCache();
}
/** The folder and everything in it is still there, and the feed says why. */
function expectKept(reason: string | RegExp): void {
  expect(reasons).toEqual([expect.stringMatching(reason)]);
  expect(existsSync(folder)).toBe(true);
  expect(announce).not.toHaveBeenCalled();
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'finished-folder-')));
  for (const who of ['AUTHOR', 'COMMITTER']) { vi.stubEnv(`GIT_${who}_NAME`, 't'); vi.stubEnv(`GIT_${who}_EMAIL`, 't@example.com'); }
  project = join(root, 'app');
  folder = join(project, 'workspaces', 'feature-lin-1');
  now = NOW;
  issue = { state: 'closed', closedAt: daysAgo(4) };
  listed = 'closed';
  reasons = [];
  Object.assign(state, { paused: false, remove_workspace: true, directories: [] });
  vi.clearAllMocks();
  commitsLost.mockResolvedValue(null);
  use.mockResolvedValue(null);
  readIssue.mockImplementation(async () => issue);
  deps = {
    closedIssues: () => collectClosedIssueWorkspaces({ dirSize: async () => null, issueStates: async () => new Map([['LIN-1', listed]]) }),
    readIssue, commitsLost, use, announce, removeDocker, removeNetwork: async () => undefined,
    report: async (_id, _path, reason) => { reasons.push(reason); },
    now: () => now, memory: new RemovalMemory(),
  };
  repository(project);
  register();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  invalidateProjectsConfigCache();
  execFileSync('chmod', ['-R', 'u+w', root]);
  rmSync(root, { recursive: true, force: true });
});

describe('a folder of a project that stays on this computer (PAN-8021)', () => {
  // The remote is not there, so a question to it would fail and keep the folder.
  beforeEach(() => {
    register(', push_policy: never');
    git(project, 'remote', 'set-url', 'origin', join(root, 'gone.git'));
    git(project, 'worktree', 'add', '-q', '-b', BRANCH, folder, 'main');
    commit(folder, 'work.txt');
    deps.commitsLost = commitsLostByBranchRemoval;
  });

  it('goes three days after the close when the local target has every commit of the branch', async () => {
    git(project, 'merge', '-q', '--no-ff', '-m', 'Merge LIN-1', BRANCH);
    expect(await pass(), reasons.join('\n')).toEqual([`removed ${folder}`]);
    expect(existsSync(folder)).toBe(false);
    expect(reasons).toEqual([]);
  });

  it('stays while the local target lacks one', async () => {
    git(project, 'merge', '-q', '--no-ff', '-m', 'Merge LIN-1', BRANCH);
    commit(folder, 'later.txt');
    await pass();
    expectKept(/commits that are not in the local branch main/);
  });
});

describe('a folder that goes', () => {
  it('removes a clean folder without force, keeps its pictures and its branch, and lets git make it again', async () => {
    worktree(project, folder);
    const head = git(folder, 'rev-parse', 'HEAD');
    write(join(folder, '.tmp', 'shots', 'one.png'), 'picture');
    write(join(folder, '.overdeck', 'pipeline.jsonl'), '{"type":"x"}\n');
    const bin = join(root, 'bin');
    write(join(bin, 'git'), `#!/bin/sh\necho "$*" >> ${root}/git.log\nexec ${execFileSync('which', ['git'], { encoding: 'utf8' }).trim()} "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);

    expect(await pass()).toEqual([`removed ${folder}`]);

    const calls = readFileSync(join(root, 'git.log'), 'utf8');
    expect(calls).toContain(`worktree remove ${folder}`);
    expect(calls).not.toMatch(/--force| -f\b/);
    expect(existsSync(folder)).toBe(false);
    expect(git(project, 'worktree', 'list')).not.toContain('feature-lin-1');
    const kept = issueRecordsFolder('LIN-1', folder);
    expect(readFileSync(join(kept, '.tmp', 'shots', 'one.png'), 'utf8')).toBe('picture');
    expect(readFileSync(join(kept, '.overdeck', 'pipeline.jsonl'), 'utf8')).toContain('"x"');
    expect(readRemovedFolder('LIN-1')).toMatchObject({ branch: BRANCH, head });
    expect(announce).toHaveBeenCalledExactlyOnceWith('LIN-1', 'Overdeck removed the work folder of LIN-1, 3 days after it was closed. The branch is kept.');
    expect(removeDocker).toHaveBeenCalledWith('lin-1');
    expect(reasons).toEqual([]);

    git(project, 'worktree', 'add', '-q', folder, BRANCH);
    expect(git(folder, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('removes every repository of a polyrepo workspace, and its wrapper', async () => {
    for (const name of ['fe', 'api']) repository(join(project, name));
    register(', workspace: { type: polyrepo, repos: [{ name: fe, path: fe }, { name: api, path: api }] }');
    mkdirSync(folder, { recursive: true });
    for (const name of ['fe', 'api']) worktree(join(project, name), join(folder, name));

    expect(await pass()).toEqual([`removed ${folder}`]);
    expect(existsSync(folder)).toBe(false);
    for (const name of ['fe', 'api']) expect(git(join(project, name), 'worktree', 'list')).not.toContain('feature-lin-1');
    expect(state.directories).toEqual([folder]);
  });

  it('removes a worktree inside the folder first', async () => {
    worktree(project, folder);
    const inner = join(folder, 'vendor', 'inner');
    git(project, 'worktree', 'add', '-q', '--detach', inner, BRANCH);
    expect(await pass()).toEqual([`removed ${folder}`]);
    expect(git(project, 'worktree', 'list').split('\n')).toHaveLength(1);
  });

  it('finishes a folder that git took off its list and could not delete', async () => {
    worktree(project, folder);
    write(join(folder, 'vendor', 'locked', 'file'), 'x');
    chmodSync(join(folder, 'vendor', 'locked'), 0o555);
    expect(await pass()).toEqual([`removed ${folder}`]);
    expect(existsSync(folder)).toBe(false);
    expect(git(project, 'worktree', 'list')).not.toContain('feature-lin-1');
  });

  it('removes a folder that is no worktree only when Overdeck wrote every file in it', async () => {
    write(join(folder, '.overdeck', 'pipeline.jsonl'), '{}\n');
    write(join(folder, 'mine.txt'), 'x');
    await pass();
    expectKept(/^it is no git worktree, and it holds files that Overdeck did not write$/);
    rmSync(join(folder, 'mine.txt'));
    expect(await pass()).toEqual([`removed ${folder}`]);
  });
});

describe('a folder that stays in silence', () => {
  beforeEach(() => worktree(project, folder));

  it.each([
    ['is open', () => { issue = { state: 'open', closedAt: null }; }],
    ['was closed less than 3 days ago', () => { issue.closedAt = daysAgo(2.99); }],
    ['is unknown, because the tracker was not reached', () => { readIssue.mockRejectedValue(Object.assign(new Error('paused'), { name: 'RequestTimeLimitError' })); }],
  ])('when the ticket %s', async (_what, given) => {
    given();
    expect(await pass()).toEqual([]);
    expect(existsSync(folder)).toBe(true);
    expect(reasons).toEqual([]);
    expect(commitsLost).not.toHaveBeenCalled();
  });

  it('when the ticket was opened again and closed again: the 3 days start anew', async () => {
    use.mockResolvedValue('the process vim works in it');
    await pass();
    listed = 'open';
    await pass();
    listed = 'closed';
    issue.closedAt = daysAgo(1);
    use.mockResolvedValue(null);
    expect(await pass()).toEqual([]);
    now += 2 * DAY;
    expect(await pass()).toEqual([`removed ${folder}`]);
  });

  it('when that happened since the last pass: the tracker is asked right before the removal', async () => {
    use.mockResolvedValueOnce('the process vim works in it');
    await pass();
    issue.closedAt = daysAgo(0);
    expect(await pass()).toEqual([]);
    expect(existsSync(folder)).toBe(true);
  });

  it('when the Deacon is paused or close-out keeps the folders', async () => {
    state.paused = true;
    expect(await pass()).toEqual([]);
    Object.assign(state, { paused: false, remove_workspace: false });
    expect(await pass()).toEqual([]);
    expect(readIssue).not.toHaveBeenCalled();
  });

  it('when the dashboard does not answer, and it forgets nothing', async () => {
    issue.closedAt = daysAgo(1);
    await pass();
    expect(await removeFinishedFolders({ ...deps, closedIssues: async () => ({ rows: [], trackerReadsPaused: true }) })).toEqual([]);
    await pass();
    expect(readIssue).toHaveBeenCalledOnce();
  });
});

describe('a folder that stays for a reason', () => {
  beforeEach(() => worktree(project, folder));

  it.each<[string, () => void, string | RegExp]>([
    ['no merge', () => { commitsLost.mockResolvedValue('nothing is merged'); }, /^no merged pull request: nothing is merged$/],
    ['a change', () => write(join(folder, 'a.txt'), 'changed'), 'a.txt'],
    ['an untracked file', () => write(join(folder, 'new.txt'), 'x'), 'new.txt'],
    ['a secret', () => write(join(folder, '.env'), 'A=1'), '.env'],
    ['a commit that the branch does not hold', () => { git(folder, 'switch', '-q', '--detach'); commit(folder, 'late.txt'); }, 'detached HEAD'],
    ['a git repository in .tmp/', () => git(folder, 'init', '-q', join(folder, '.tmp', 'clone')), /a git repository in the \.tmp\/ folder/],
    ['the keep mark', () => writeFolderKeep(folder, new Date()), 'on purpose'],
    ['somebody in it', () => { use.mockResolvedValue('the agent agent-lin-1 is running'); }, /^the agent agent-lin-1 is running$/],
    ['a changed plan, which is no work but stops git', () => {
      commit(folder, '.pan/specs/lin-1.json');
      git(folder, 'push', '-q', 'origin', BRANCH);
      write(join(folder, '.pan/specs/lin-1.json'), 'changed');
    }, /git would not remove .*lin-1\.json is changed/],
    ['a locked worktree', () => git(project, 'worktree', 'lock', '--reason', 'on a stick', folder), /is locked: on a stick$/],
    ['no date', () => { issue.closedAt = null; }, 'does not say when'],
    ['a tracker that knows no such ticket', () => { readIssue.mockRejectedValue(new Error('not found')); }, /no clear answer: not found$/],
  ])('%s', async (_what, given, reason) => {
    write(join(folder, '.overdeck', 'pipeline.jsonl'), '{}\n');
    given();
    await pass();
    expectKept(reason);
    expect(existsSync(join(folder, '.overdeck', 'pipeline.jsonl'))).toBe(true);
    expect(existsSync(join(folder, 'work.txt'))).toBe(true);
    // One tracker read for the date, and none for the removal.
    expect(readIssue).toHaveBeenCalledOnce();
  });

  it('reports what git says when git refuses, and asks the tracker again only after a day', async () => {
    // Somebody writes a file after all the checks, while the tracker is asked for the last time.
    readIssue.mockImplementation(async () => {
      if (readIssue.mock.calls.length === 2) write(join(folder, 'new.txt'), 'new work');
      return issue;
    });
    await pass();
    expectKept(/^git did not remove .*: fatal: .*contains modified or untracked files/);
    expect(readFileSync(join(folder, 'new.txt'), 'utf8')).toBe('new work');
    expect(existsSync(join(folder, 'work.txt'))).toBe(true);
    expect(git(project, 'worktree', 'list')).toContain('feature-lin-1');

    rmSync(join(folder, 'new.txt'));
    for (let hour = 1; hour < 24; hour += 1) { now += DAY / 24; await pass(); }
    expect(readIssue).toHaveBeenCalledTimes(2);
    now += DAY / 24;
    expect(await pass()).toEqual([`removed ${folder}`]);
  });

  it('does not lose the .tmp/ of a worktree inside an ignored folder, which the copy does not know', async () => {
    const inner = join(folder, 'vendor', 'inner');
    git(project, 'worktree', 'add', '-q', '--detach', inner, BRANCH);
    write(join(inner, '.tmp', 'one.png'), 'picture');
    await pass();
    expectKept('.tmp/');
    expect(existsSync(join(inner, '.tmp', 'one.png'))).toBe(true);
  });

  it('asks the tracker once and the forge once a day about a folder that stays', async () => {
    use.mockResolvedValue('the process vim works in it');
    for (const hour of [0, 1, 23, 24]) { now = NOW + hour * (DAY / 24); await pass(); }
    expect(readIssue).toHaveBeenCalledOnce();
    expect(commitsLost).toHaveBeenCalledTimes(2);
    commit(folder, 'more.txt');
    await pass();
    expect(commitsLost).toHaveBeenCalledTimes(3);
  });

  it('keeps the folder when its records cannot be copied', async () => {
    // A file where the folder of the copies should be.
    const kept = join(dirname(PROJECTS_CONFIG_FILE), 'removed-folders');
    rmSync(kept, { recursive: true, force: true });
    writeFileSync(kept, '');
    await pass();
    rmSync(kept);
    expectKept(/^its records could not be copied: /);
    expect(existsSync(join(folder, 'work.txt'))).toBe(true);
  });
});

describe('a polyrepo workspace', () => {
  beforeEach(() => {
    for (const name of ['fe', 'api']) repository(join(project, name));
    register(', workspace: { type: polyrepo, repos: [{ name: fe, path: fe }, { name: api, path: api }] }');
    mkdirSync(folder, { recursive: true });
    for (const name of ['fe', 'api']) worktree(join(project, name), join(folder, name));
  });
  const expectWhole = () => { for (const name of ['fe', 'api']) expect(existsSync(join(folder, name, 'work.txt'))).toBe(true); };

  it('stays whole when its second repository has a change', async () => {
    write(join(folder, 'api', 'a.txt'), 'changed');
    await pass();
    expectKept('a.txt');
    expectWhole();
  });

  // The wrapper of an older workspace has no `.git`, so no git status lists what lies beside the repositories.
  it.each(['NOTES.md', '.env', 'design/plan.md', '.overdeck/notes.md', 'other/deep/.git/config'])('stays whole for %s beside its repositories', async (file) => {
    write(join(folder, 'fe', '.tmp', 'shot.png'), 'picture');
    write(join(folder, file), 'mine');
    await pass();
    expectKept(`it holds a file outside of its repositories that Overdeck did not write: ${file}`);
    expect(readFileSync(join(folder, file), 'utf8')).toBe('mine');
    expectWhole();
  });

  it('stays whole for a git repository in its .tmp/', async () => {
    git(folder, 'init', '-q', join(folder, '.tmp', 'clone'));
    await pass();
    expectKept('a git repository in the .tmp/ folder');
    expectWhole();
  });

  it('goes with the files of Overdeck, and with the pictures in its .tmp/, which are in the copy', async () => {
    write(join(folder, '.tmp', 'shot.png'), 'picture');
    write(join(folder, '.overdeck', 'pipeline.jsonl'), '{}\n');
    expect(await pass()).toEqual([`removed ${folder}`]);
    expect(readFileSync(join(issueRecordsFolder('LIN-1', folder), '.tmp', 'shot.png'), 'utf8')).toBe('picture');
  });

  it('keeps a file that is written while the repositories go', async () => {
    readIssue.mockImplementation(async () => {
      if (readIssue.mock.calls.length === 2) write(join(folder, 'late.md'), 'mine');
      return issue;
    });
    await pass();
    expectKept('late.md');
    expect(readFileSync(join(folder, 'late.md'), 'utf8')).toBe('mine');
  });
});

it('keeps a folder that lost its .git file and still holds a worktree', async () => {
  worktree(project, folder);
  git(project, 'worktree', 'add', '-q', '--detach', join(folder, '.swarm', 'slot'), BRANCH);
  rmSync(join(folder, '.git'));
  await pass();
  expectKept(/\.swarm\/slot: it is not a worktree of/);
  expect(existsSync(join(folder, 'work.txt'))).toBe(true);
});
