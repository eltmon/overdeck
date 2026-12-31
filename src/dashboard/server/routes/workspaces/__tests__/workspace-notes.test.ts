/**
 * PAN-8279: the merge door sets planning notes aside and puts them back. Real repositories, because
 * the branch, the index and the files on disk are what the module reads and moves.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dirtyTreeRefusal, manualMergeStart, WORKSPACE_REMEDY, type GitRun } from '../merge-target.js';
import { doorMemberGit } from '../polyrepo-member-update.js';
import { setNotesAside } from '../workspace-notes.js';

const BRANCH = 'feature/pan-1';
const CONTINUE = '.pan/continues/PAN-1.xbrief.json';
const DRAFT = '.pan/drafts/PAN-1.md';

let root: string;
let work: string;
let prHead: string;

function gitIn(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
const git = (...args: string[]): string => gitIn(work, ...args);
const head = (): string => git('rev-parse', 'HEAD');

function write(file: string, content: string): void {
  mkdirSync(dirname(join(work, file)), { recursive: true });
  writeFileSync(join(work, file), content);
}

function commit(message: string, files: Record<string, string>): string {
  for (const [file, content] of Object.entries(files)) write(file, content);
  git('add', '--', ...Object.keys(files));
  git('commit', '-q', '-m', message);
  return head();
}

/** What must not change when the workspace is left alone. */
const snapshot = () => ({ head: head(), branch: git('branch', '--show-current'), index: git('ls-files', '-s'), status: git('status', '--porcelain', '-uall') });

const aside = () => setNotesAside({ issueId: 'PAN-1', dir: work, env: process.env, branch: BRANCH, targetBranch: 'main', prHead, repoKey: 'the workspace' });

const doorGit = (): GitRun => doorMemberGit(work, process.env);

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  root = mkdtempSync(join(tmpdir(), 'pan-8279-notes-'));
  const origin = join(root, 'origin.git');
  work = join(root, 'work');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, work], { stdio: 'ignore' });
  git('config', 'user.email', 'test@overdeck.local');
  git('config', 'user.name', 'Overdeck Test');
  git('config', 'commit.gpgsign', 'false');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  commit('base', { 'app.ts': 'base\n', [CONTINUE]: '{"n":0}\n' });
  git('push', '-q', 'origin', 'main');
  git('checkout', '-q', '-b', BRANCH);
  prHead = commit('feat: work', { 'app.ts': 'work\n' });
  git('push', '-q', 'origin', BRANCH);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('setNotesAside (PAN-8279)', () => {
  it('sets a continue file and a draft aside, and puts back the same commits', async () => {
    commit('chore: continue', { [CONTINUE]: '{"n":1}\n' });
    const notes = commit('chore: draft', { [DRAFT]: '# PRD\n' });
    const before = snapshot();

    const putBack = await aside();

    expect(putBack).not.toBeNull();
    expect(head()).toBe(prHead);
    expect(git('branch', '--show-current')).toBe(BRANCH);
    expect(git('diff', '--cached', '--name-only')).toBe('');
    expect(readFileSync(join(work, CONTINUE), 'utf8')).toBe('{"n":1}\n');
    expect(readFileSync(join(work, DRAFT), 'utf8')).toBe('# PRD\n');
    // The door's own checks accept the workspace now.
    await expect(manualMergeStart(doorGit(), BRANCH, prHead)).resolves.toEqual({ head: prHead });
    await expect(dirtyTreeRefusal(doorGit())).resolves.toBeNull();

    await putBack!();

    expect(head()).toBe(notes);
    expect(snapshot()).toEqual(before);
    expect(git('ls-remote', 'origin', `refs/heads/${BRANCH}`)).toContain(prHead);
  });

  it('commits the notes on top of a head that the door moved', async () => {
    commit('chore: notes', { [CONTINUE]: '{"n":1}\n', [DRAFT]: '# PRD\n' });
    const putBack = await aside();
    const moved = commit('chore: strip', { 'app.ts': 'moved by the door\n' });

    await putBack!();

    expect(git('rev-parse', 'HEAD^')).toBe(moved);
    expect(git('log', '-1', '--format=%s')).toBe('chore(workspace): plan artifacts for PAN-1');
    expect(git('diff', '--name-only', 'HEAD^', 'HEAD').split('\n').sort()).toEqual([CONTINUE, DRAFT].sort());
    expect(git('status', '--porcelain', '-uall')).toBe('');
  });

  it('keeps the commits under a name when the notes cannot be committed again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const notes = commit('chore: notes', { [CONTINUE]: '{"n":1}\n' });
    const putBack = await aside();
    git('switch', '-q', '--detach');

    await putBack!();

    expect(head()).toBe(prHead);
    expect(git('rev-parse', `refs/overdeck/planning-notes/pan-1/${notes}`)).toBe(notes);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[merge] PAN-1: the planning notes stay uncommitted: '));
  });

  it('does nothing when the workspace is at the head of the pull request', async () => {
    const before = snapshot();
    await expect(aside()).resolves.toBeNull();
    expect(snapshot()).toEqual(before);
  });

  const revert = () => { commit('feat: more', { 'app.ts': 'more\n' }); git('revert', '--no-edit', 'HEAD'); };
  const mergeMain = () => {
    const other = join(root, 'other');
    execFileSync('git', ['clone', '-q', join(root, 'origin.git'), other], { stdio: 'ignore' });
    writeFileSync(join(other, 'main.ts'), 'main\n');
    gitIn(other, 'add', '-A');
    gitIn(other, '-c', 'user.name=t', '-c', 'user.email=t@overdeck.local', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'main moves');
    gitIn(other, 'push', '-q', 'origin', 'main');
    git('fetch', '-q', 'origin');
    git('merge', '-q', '--no-ff', '--no-edit', 'origin/main');
  };
  it.each<[string, () => void]>([
    ['notes plus code', () => { commit('chore: notes', { [CONTINUE]: '{"n":1}\n' }); commit('feat: more', { 'app.ts': 'more\n' }); }],
    ['a code edit and its revert', revert],
    ['a merge of main', () => { commit('chore: notes', { [CONTINUE]: '{"n":1}\n' }); mergeMain(); }],
    ['`.pan/skills/`', () => { commit('a skill', { '.pan/skills/mine/SKILL.md': 'skill\n' }); }],
    ['`.pan/skill-overrides/`', () => { commit('overrides', { '.pan/skill-overrides/PAN-1.json': '{}\n' }); }],
    ['`.pan/context/`', () => { commit('context', { '.pan/context/project.md': 'rule\n' }); }],
    ['`.overdeck/memory/`', () => { commit('a fact', { '.overdeck/memory/fact.md': 'fact\n' }); }],
  ])('leaves %s alone, and the door refuses with its own words', async (_what, make) => {
    make();
    const before = snapshot();

    await expect(aside()).resolves.toBeNull();

    expect(snapshot()).toEqual(before);
    await expect(manualMergeStart(doorGit(), BRANCH, prHead)).resolves.toEqual({
      refusal: `Cannot merge: the workspace HEAD ${before.head.slice(0, 12)} is not the PR head ${prHead.slice(0, 12)}, `
        + `so the merge would push or verify commits nobody reviewed. ${WORKSPACE_REMEDY}`,
    });
  });

  it('leaves a workspace behind the pull request alone', async () => {
    prHead = commit('feat: pushed from elsewhere', { 'app.ts': 'newer\n' });
    git('push', '-q', 'origin', BRANCH);
    git('reset', '-q', '--hard', 'HEAD^');
    const before = snapshot();

    await expect(aside()).resolves.toBeNull();

    expect(snapshot()).toEqual(before);
  });

  it('leaves a merge in progress alone', async () => {
    git('checkout', '-q', '-b', 'side', prHead);
    commit('side', { 'side.ts': 'side\n' });
    git('checkout', '-q', BRANCH);
    commit('chore: notes', { [CONTINUE]: '{"n":1}\n' });
    git('merge', '-q', '--no-ff', '--no-commit', 'side');
    const before = snapshot();

    await expect(aside()).resolves.toBeNull();

    expect(snapshot()).toEqual(before);
    expect(existsSync(join(work, '.git', 'MERGE_HEAD'))).toBe(true);
  });

  it('leaves a detached HEAD alone', async () => {
    commit('chore: notes', { [CONTINUE]: '{"n":1}\n' });
    git('switch', '-q', '--detach');
    const before = snapshot();
    await expect(aside()).resolves.toBeNull();
    expect(snapshot()).toEqual(before);
  });

  it('keeps what the agent has staged outside `.pan/`', async () => {
    commit('chore: notes', { [CONTINUE]: '{"n":1}\n' });
    write('app.ts', 'staged by the agent\n');
    git('add', 'app.ts');

    const putBack = await aside();
    expect(git('diff', '--cached', '--name-only')).toBe('app.ts');
    await putBack!();

    expect(git('diff', '--cached', '--name-only')).toBe('app.ts');
  });
});
