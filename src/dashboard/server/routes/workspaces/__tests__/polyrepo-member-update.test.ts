/**
 * PAN-5815: the polyrepo merge door brings each member up to date itself, by
 * merging the target branch, and accepts only the reviewed head plus its own
 * clean merges. These tests build real repositories, because merge trees,
 * parents and fast-forward pushes are what the door reads and writes.
 */
import { exec, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dirtyTreeRefusal, polyrepoMergeStart } from '../merge-target.js';
import { setNotesAside } from '../workspace-notes.js';
import {
  bringMembersUpToDate,
  DOOR_GIT_ENV,
  doorMergeChainRefusal,
  MAX_BOOKKEEPING_COMMITS,
  planMemberUpdate,
  publishMemberUpdate,
  type MemberToUpdate,
} from '../polyrepo-member-update.js';

const execAsync = promisify(exec);
const BRANCH = 'feature/pan-1';

let root: string;

/** A ten-line file whose line `n` (1-based) reads `text`. */
function lines(changes: Record<number, string> = {}): string {
  return Array.from({ length: 10 }, (_, i) => changes[i + 1] ?? `line ${i + 1}`).join('\n') + '\n';
}

interface Repo {
  key: string;
  /** The work agent's workspace. */
  work: string;
  /** Another clone, standing in for whoever moves main. */
  other: string;
  reviewedHead: string;
  git: (...args: string[]) => string;
  in: (dir: string, ...args: string[]) => string;
  commit: (dir: string, message: string, files: Record<string, string>) => string;
  run: (args: string) => Promise<{ stdout: string }>;
  originHead: () => string;
  /** Main moves on in the other clone and is pushed; the workspace fetches it. */
  advanceMain: (files: Record<string, string>) => string;
}

function makeRepo(key: string): Repo {
  const origin = join(root, `${key}.git`);
  const work = join(root, 'workspace', key);
  const other = join(root, `${key}-other`);
  const inDir = (dir: string, ...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (dir: string, message: string, files: Record<string, string>): string => {
    for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
    inDir(dir, 'add', '-A');
    inDir(dir, 'commit', '-q', '-m', message);
    return inDir(dir, 'rev-parse', 'HEAD');
  };
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  mkdirSync(join(root, 'workspace'), { recursive: true });
  for (const dir of [work, other]) {
    execFileSync('git', ['clone', '-q', origin, dir], { stdio: 'ignore' });
    inDir(dir, 'config', 'user.email', 'test@overdeck.local');
    inDir(dir, 'config', 'user.name', 'Overdeck Test');
    inDir(dir, 'config', 'commit.gpgsign', 'false');
  }
  inDir(work, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  commit(work, 'base', { 'shared.ts': lines(), 'other.ts': lines() });
  inDir(work, 'push', '-q', 'origin', 'main');
  inDir(work, 'checkout', '-q', '-b', BRANCH);
  commit(work, 'feat: edit shared and add feature', { 'shared.ts': lines({ 6: 'feature six' }), 'feature.ts': 'export const a = 1;\n' });
  const reviewedHead = commit(work, 'feat: extend feature', { 'feature.ts': 'export const a = 1;\nexport const b = 2;\n' });
  inDir(work, 'push', '-q', 'origin', BRANCH);
  inDir(other, 'fetch', '-q', 'origin');
  inDir(other, 'checkout', '-q', '-B', 'main', 'origin/main');
  return {
    key,
    work,
    other,
    reviewedHead,
    git: (...args) => inDir(work, ...args),
    in: inDir,
    commit,
    run: args => execAsync(`git ${args}`, { cwd: work, encoding: 'utf-8' }),
    originHead: () => inDir(work, 'ls-remote', origin, `refs/heads/${BRANCH}`).split(/\s+/)[0],
    advanceMain: (files) => {
      inDir(other, 'pull', '-q', '--ff-only', 'origin', 'main');
      const head = commit(other, 'main: moves on', files);
      inDir(other, 'push', '-q', 'origin', 'main');
      inDir(work, 'fetch', '-q', 'origin', 'main');
      return head;
    },
  };
}

function member(repo: Repo, pushedHead = repo.reviewedHead, workspaceHead = repo.reviewedHead): MemberToUpdate {
  return { repoKey: repo.key, sourceBranch: BRANCH, targetBranch: 'main', reviewedHead: repo.reviewedHead, pushedHead, workspaceHead };
}

const plan = (repo: Repo, base = repo.reviewedHead) =>
  planMemberUpdate(repo.run, { repoKey: repo.key, reviewedHead: repo.reviewedHead, base, sourceBranch: BRANCH, targetBranch: 'main' });

const chain = (repo: Repo, head: string) =>
  doorMergeChainRefusal(repo.run, { repoKey: repo.key, reviewedHead: repo.reviewedHead, head, targetBranch: 'main' });

const startCheck = (repo: Repo) =>
  polyrepoMergeStart(repo.run, { repoKey: repo.key, sourceBranch: BRANCH, targetBranch: 'main' }, 'PAN-1', { [repo.key]: repo.reviewedHead });

/** The door's whole step for one or more repos, as the merge route runs it. */
const bring = (repos: Repo[], members = repos.map(repo => member(repo))) =>
  bringMembersUpToDate(members, key => repos.find(repo => repo.key === key)!.run, async () => null);

/** The work agent pushes whatever its workspace HEAD is. */
function agentPush(repo: Repo): string {
  repo.git('push', '-q', '--force', 'origin', `HEAD:${BRANCH}`);
  return repo.git('rev-parse', 'HEAD');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-5815-door-merge-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('the door brings a member up to date (PAN-5815)', () => {
  it('leaves a branch that already contains main alone', async () => {
    const repo = makeRepo('api');
    await expect(plan(repo)).resolves.toEqual({ kind: 'current', head: repo.reviewedHead });
    await expect(bring([repo])).resolves.toEqual({ heads: new Map([['api', repo.reviewedHead]]), merged: [] });
    expect(repo.originHead()).toBe(repo.reviewedHead);
  });

  it('merges main into a branch that is behind, pushes it as a fast-forward and moves the workspace', async () => {
    const repo = makeRepo('api');
    const mainHead = repo.advanceMain({ 'other.ts': lines({ 1: 'main one' }) });

    const planned = await plan(repo);
    expect(planned).toEqual({ kind: 'merge', base: repo.reviewedHead, head: expect.stringMatching(/^[0-9a-f]{40}$/) });
    // Planning changes no ref and no file.
    expect(repo.originHead()).toBe(repo.reviewedHead);
    expect(repo.git('rev-parse', 'HEAD')).toBe(repo.reviewedHead);

    const head = (planned as { head: string }).head;
    await expect(publishMemberUpdate(repo.run, { repoKey: 'api', sourceBranch: BRANCH, base: repo.reviewedHead, head })).resolves.toBeNull();
    expect(repo.originHead()).toBe(head);
    expect(repo.git('rev-parse', 'HEAD')).toBe(head);
    expect(repo.git('rev-list', '--parents', '-n', '1', head).split(' ').slice(1)).toEqual([repo.reviewedHead, mainHead]);
    expect(repo.git('log', '-1', '--format=%s', head)).toBe(`Merge remote-tracking branch 'origin/main' into ${BRANCH}`);
    expect(repo.git('show', `${head}:other.ts`)).toContain('main one');
    expect(repo.git('status', '--porcelain')).toBe('');
    await expect(chain(repo, head)).resolves.toBeNull();
  });

  it('reports a conflict and changes nothing', async () => {
    const repo = makeRepo('api');
    repo.advanceMain({ 'shared.ts': lines({ 6: 'main six' }) });

    await expect(plan(repo)).resolves.toEqual({ kind: 'conflict', files: ['shared.ts'] });
    expect(repo.originHead()).toBe(repo.reviewedHead);
    expect(repo.git('rev-parse', 'HEAD')).toBe(repo.reviewedHead);
    expect(repo.git('status', '--porcelain')).toBe('');
  });

  it('pushes no member when another member conflicts', async () => {
    const api = makeRepo('api');
    const docs = makeRepo('docs');
    api.advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    docs.advanceMain({ 'shared.ts': lines({ 6: 'main six' }) });

    await expect(bring([api, docs])).resolves.toEqual({ conflicts: [{ repoKey: 'docs', targetBranch: 'main', files: ['shared.ts'] }] });
    expect(api.originHead()).toBe(api.reviewedHead);
    expect(docs.originHead()).toBe(docs.reviewedHead);
  });

  it('pushes no member when one workspace has uncommitted changes', async () => {
    const api = makeRepo('api');
    api.advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    const dirty = await bringMembersUpToDate([member(api)], () => api.run, async () => "Cannot merge: api's workspace has uncommitted changes (x.ts)");
    expect(dirty).toEqual({ refusal: "Cannot merge: api's workspace has uncommitted changes (x.ts)" });
    expect(api.originHead()).toBe(api.reviewedHead);
  });

  it('never force-pushes: a branch that moved after planning refuses the push and the workspace stays', async () => {
    const repo = makeRepo('api');
    repo.advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    const planned = await plan(repo) as { head: string };
    // Someone else pushes to the branch between the plan and the push.
    repo.in(repo.other, 'fetch', '-q', 'origin', BRANCH);
    repo.in(repo.other, 'checkout', '-q', '-B', 'side', `origin/${BRANCH}`);
    const moved = repo.commit(repo.other, 'fix: pushed meanwhile', { 'late.ts': 'x\n' });
    repo.in(repo.other, 'push', '-q', 'origin', `HEAD:${BRANCH}`);

    const refusal = await publishMemberUpdate(repo.run, { repoKey: 'api', sourceBranch: BRANCH, base: repo.reviewedHead, head: planned.head });
    expect(refusal).toContain(`could not push api's update ${planned.head.slice(0, 12)}`);
    expect(repo.originHead()).toBe(moved);
    expect(repo.git('rev-parse', 'HEAD')).toBe(repo.reviewedHead);
  });
});

describe('an adopted member (PAN-6983)', () => {
  it('is refused, with nothing pushed or moved, when the door would have to push it', async () => {
    const repo = makeRepo('api');
    repo.advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    const behind = await bring([repo], [{ ...member(repo), adopted: true }]);
    expect(behind).toEqual({ refusal: "api: adopted PR is behind main, and Overdeck never pushes an adopted PR's branch. Bring the PR up to date on its forge, then run pan review request again." });
    expect(repo.originHead()).toBe(repo.reviewedHead);
    expect(repo.git('rev-parse', 'HEAD')).toBe(repo.reviewedHead);
  });

  it('is left alone when it already contains its target and has nothing unpushed', async () => {
    const repo = makeRepo('api');
    await expect(bring([repo], [{ ...member(repo), adopted: true }])).resolves.toEqual({ heads: new Map([['api', repo.reviewedHead]]), merged: [] });
    const unpushed = await bring([repo], [{ ...member(repo), adopted: true, unpushed: true }]);
    expect(unpushed).toEqual({ refusal: expect.stringContaining('api: adopted PR has commits that are not pushed') });
    expect(repo.originHead()).toBe(repo.reviewedHead);
  });
});

describe('a retry after the door pushed (PAN-5815)', () => {
  it('starts from the door merge a restarted run left behind, and does nothing more', async () => {
    const repo = makeRepo('api');
    repo.advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    const first = await bring([repo]);
    const doorHead = (first as { heads: Map<string, string> }).heads.get('api')!;
    expect(repo.originHead()).toBe(doorHead);

    // The dashboard restarts; the next run's start check accepts the door's own push.
    const start = await startCheck(repo);
    expect(start).toEqual({ head: doorHead, reviewedHead: repo.reviewedHead, workspace: doorHead });
    await expect(bring([repo], [member(repo, doorHead, doorHead)])).resolves.toEqual({ heads: new Map([['api', doorHead]]), merged: [] });
  });

  it('accepts a run that pushed but did not move the workspace, and moves it', async () => {
    const repo = makeRepo('api');
    repo.advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    const planned = await plan(repo) as { head: string };
    repo.git('push', '-q', 'origin', `${planned.head}:refs/heads/${BRANCH}`);

    await expect(startCheck(repo)).resolves.toEqual({ head: planned.head, reviewedHead: repo.reviewedHead, workspace: repo.reviewedHead });
    await expect(bring([repo], [member(repo, planned.head, repo.reviewedHead)])).resolves.toEqual({ heads: new Map([['api', planned.head]]), merged: [] });
    expect(repo.git('rev-parse', 'HEAD')).toBe(planned.head);
  });

  it('merges main again on top of its earlier merge when main moved again', async () => {
    const repo = makeRepo('api');
    repo.advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    const firstHead = ((await bring([repo])) as { heads: Map<string, string> }).heads.get('api')!;
    repo.advanceMain({ 'other.ts': lines({ 1: 'main one', 2: 'main two' }) });

    const start = await startCheck(repo);
    expect(start).toEqual({ head: firstHead, reviewedHead: repo.reviewedHead, workspace: firstHead });
    const second = await bring([repo], [member(repo, firstHead, firstHead)]);
    const secondHead = (second as { heads: Map<string, string> }).heads.get('api')!;
    expect(second).toEqual({ heads: new Map([['api', secondHead]]), merged: ['api'] });
    expect(repo.git('rev-parse', `${secondHead}^1`)).toBe(firstHead);
    await expect(chain(repo, secondHead)).resolves.toBeNull();
    await expect(startCheck(repo)).resolves.toEqual({ head: secondHead, reviewedHead: repo.reviewedHead, workspace: secondHead });
  });
});

describe('doorMergeChainRefusal refuses anything but clean door merges (PAN-5815)', () => {
  it('refuses a commit slipped in on top of a door merge, at the start check too', async () => {
    const repo = makeRepo('api');
    repo.advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    await bring([repo]);
    const extra = repo.commit(repo.work, 'fix: unreviewed', { 'feature.ts': 'export const z = 0;\n' });
    agentPush(repo);

    await expect(chain(repo, extra)).resolves.toContain(`commit ${extra.slice(0, 12)} changes feature.ts, which is not bookkeeping, so it holds changes nobody reviewed`);
    await expect(startCheck(repo)).resolves.toEqual({ refusal: expect.stringContaining(`api's pushed branch is at ${extra.slice(0, 12)}, not its reviewed head`) });
  });

  it('refuses a merge of main that also changes a file', async () => {
    const repo = makeRepo('api');
    repo.advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    repo.git('merge', '-q', '--no-commit', 'origin/main');
    writeFileSync(join(repo.work, 'feature.ts'), 'export const a = 1;\nexport const b = 999;\n');
    repo.git('add', 'feature.ts');
    repo.git('commit', '-q', '--no-edit');
    const evil = agentPush(repo);

    await expect(chain(repo, evil)).resolves.toContain(`merge ${evil.slice(0, 12)} changes content beyond a clean merge of main`);
  });

  it("refuses the agent's own conflict resolution, which needs a review", async () => {
    const repo = makeRepo('api');
    repo.advanceMain({ 'shared.ts': lines({ 6: 'main six' }) });
    expect(() => repo.git('merge', '-q', '--no-edit', 'origin/main')).toThrow();
    writeFileSync(join(repo.work, 'shared.ts'), lines({ 6: 'main six and feature six' }));
    repo.git('add', 'shared.ts');
    repo.git('commit', '-q', '--no-edit');
    const resolved = agentPush(repo);

    await expect(chain(repo, resolved)).resolves.toContain(`merge ${resolved.slice(0, 12)} resolves a conflict (shared.ts), and a resolution needs a review`);
  });

  it('refuses a merge of a branch that is not main', async () => {
    const repo = makeRepo('api');
    repo.in(repo.other, 'checkout', '-q', '-b', 'side');
    repo.commit(repo.other, 'side: something', { 'side.ts': 'x\n' });
    repo.in(repo.other, 'push', '-q', 'origin', 'side');
    repo.git('fetch', '-q', 'origin', 'side');
    repo.git('merge', '-q', '--no-edit', 'origin/side');
    const merged = agentPush(repo);

    await expect(chain(repo, merged)).resolves.toContain('which is not on main');
  });

  it('refuses a rebase of the reviewed head, however faithful', async () => {
    const repo = makeRepo('api');
    repo.advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    repo.git('rebase', '-q', 'origin/main');
    const rebased = agentPush(repo);

    await expect(chain(repo, rebased)).resolves.toContain('which is not bookkeeping');
  });

  it('says it could not check, rather than refusing as unreviewed, when git fails', async () => {
    const repo = makeRepo('api');
    repo.advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    const head = ((await bring([repo])) as { heads: Map<string, string> }).heads.get('api')!;
    const fetchFails = (args: string) => (args === 'fetch origin main' ? Promise.reject(new Error('network down')) : repo.run(args));

    await expect(doorMergeChainRefusal(fetchFails, { repoKey: 'api', reviewedHead: repo.reviewedHead, head, targetBranch: 'main' }))
      .resolves.toBe(`Cannot merge: could not check api's branch at ${head.slice(0, 12)} against its reviewed head ${repo.reviewedHead.slice(0, 12)} (network down); merge again`);
  });
});

/** A commit in `dir` that writes each file, creating its directories (bookkeeping lives under `.pan/`). */
function commitFiles(repo: Repo, dir: string, message: string, files: Record<string, string>): string {
  for (const file of Object.keys(files)) mkdirSync(join(dir, file, '..'), { recursive: true });
  return repo.commit(dir, message, files);
}

const continueFile = (n = 1) => ({ '.pan/continues/PAN-1.xbrief.json': `{"session":${n}}\n` });

describe('bookkeeping-only commits on top of a reviewed head (PAN-5814)', () => {
  it('accepts a pushed continue-file commit and starts the door from it', async () => {
    const repo = makeRepo('api');
    const bookkeeping = commitFiles(repo, repo.work, 'chore(pan): record PAN-1 session state in continue file', continueFile());
    repo.git('push', '-q', 'origin', BRANCH);

    await expect(chain(repo, bookkeeping)).resolves.toBeNull();
    await expect(startCheck(repo)).resolves.toEqual({ head: bookkeeping, reviewedHead: repo.reviewedHead, workspace: bookkeeping });
    await expect(bring([repo], [member(repo, bookkeeping, bookkeeping)])).resolves.toEqual({ heads: new Map([['api', bookkeeping]]), merged: [] });
  });

  for (const path of [
    '.overdeck/memory/fact.md', '.pan/skills/x/SKILL.md', '.pan/skill-overrides/PAN-1.json', '.pan/context/project.md',
    // Case-insensitive filesystems treat these as the same folders, and a bare name is the folder itself.
    '.pan/Skills/x/SKILL.md', '.pan/CONTEXT/project.md', '.pan/Skill-Overrides/PAN-1.json', '.pan/context', '.pan/skills',
  ]) {
    it(`refuses ${path}, which shapes what agents load or are told`, async () => {
      const repo = makeRepo('api');
      const commit = commitFiles(repo, repo.work, 'chore: update', { [path]: 'text\n' });

      await expect(chain(repo, commit)).resolves.toContain(`commit ${commit.slice(0, 12)} changes ${path}, which is not bookkeeping`);
    });
  }

  for (const [link, target] of [['.pan/skills', 'continues'], ['.pan/context', 'drafts'], ['.pan/continues/link.json', '../../feature.ts']] as const) {
    it(`refuses a symbolic link at ${link}, whatever it points at`, async () => {
      const repo = makeRepo('api');
      mkdirSync(join(repo.work, link, '..'), { recursive: true });
      symlinkSync(target, join(repo.work, link));
      repo.git('add', '-A');
      repo.git('commit', '-q', '-m', 'chore: link');
      const linked = repo.git('rev-parse', 'HEAD');
      expect(repo.git('ls-tree', 'HEAD', link).split(/\s+/)[0]).toBe('120000');

      await expect(chain(repo, linked)).resolves.toContain(`commit ${linked.slice(0, 12)} changes ${link}, which is not bookkeeping`);
    });
  }

  it('refuses a commit that shows no change', async () => {
    const repo = makeRepo('api');
    repo.git('commit', '-q', '--allow-empty', '-m', 'chore: nothing');
    const empty = repo.git('rev-parse', 'HEAD');

    await expect(chain(repo, empty)).resolves.toContain(`commit ${empty.slice(0, 12)} shows no change`);
  });

  it(`accepts ${MAX_BOOKKEEPING_COMMITS} bookkeeping commits and refuses one more`, { timeout: 30_000 }, async () => {
    const repo = makeRepo('api');
    let head = repo.reviewedHead;
    for (let n = 1; n <= MAX_BOOKKEEPING_COMMITS; n += 1) head = commitFiles(repo, repo.work, `chore: state ${n}`, continueFile(n));
    await expect(chain(repo, head)).resolves.toBeNull();

    head = commitFiles(repo, repo.work, 'chore: one more', continueFile(0));
    await expect(chain(repo, head)).resolves.toContain(`more than ${MAX_BOOKKEEPING_COMMITS} bookkeeping commits`);
  });

  it('refuses an octopus merge, even of bookkeeping branches', async () => {
    const repo = makeRepo('api');
    for (const name of ['one', 'two']) {
      repo.git('checkout', '-q', '-b', name, repo.reviewedHead);
      commitFiles(repo, repo.work, `chore: state ${name}`, { [`.pan/continues/${name}.json`]: '{}\n' });
    }
    repo.git('checkout', '-q', BRANCH);
    repo.git('merge', '-q', '--no-ff', '--no-edit', 'one', 'two');
    const octopus = repo.git('rev-parse', 'HEAD');
    expect(repo.git('rev-list', '--parents', '-n', '1', octopus).split(' ')).toHaveLength(4);

    await expect(chain(repo, octopus)).resolves.toContain(`commit ${octopus.slice(0, 12)} is neither a bookkeeping-only commit nor a merge of main`);
  });

  it('refuses a root commit', async () => {
    const repo = makeRepo('api');
    repo.git('checkout', '-q', '--orphan', 'orphan');
    repo.git('rm', '-q', '-r', '--cached', '.');
    commitFiles(repo, repo.work, 'chore: root', continueFile());
    const root = repo.git('rev-parse', 'HEAD');

    await expect(chain(repo, root)).resolves.toContain(`commit ${root.slice(0, 12)} is neither a bookkeeping-only commit nor a merge of main`);
  });

  it('ignores refs/replace when run with the door git environment', async () => {
    const repo = makeRepo('api');
    const code = repo.commit(repo.work, 'fix: after review', { 'feature.ts': 'export const a = 2;\n' });
    repo.git('checkout', '-q', '-b', 'decoy', repo.reviewedHead);
    const decoy = commitFiles(repo, repo.work, 'chore: state', continueFile());
    repo.git('checkout', '-q', BRANCH);
    repo.git('replace', code, decoy);
    const doorGit = (args: string) => execAsync(`git ${args}`, { cwd: repo.work, encoding: 'utf-8', env: { ...process.env, ...DOOR_GIT_ENV } });

    // Plain git reads the replacement, which shows only bookkeeping.
    await expect(chain(repo, code)).resolves.toBeNull();
    await expect(doorMergeChainRefusal(doorGit, { repoKey: 'api', reviewedHead: repo.reviewedHead, head: code, targetBranch: 'main' }))
      .resolves.toContain(`commit ${code.slice(0, 12)} changes feature.ts, which is not bookkeeping`);
  });

  it('ignores info/grafts when run with the door git environment', async () => {
    const repo = makeRepo('api');
    repo.in(repo.other, 'checkout', '-q', '-b', 'side');
    const side = repo.commit(repo.other, 'side: something', { 'side.ts': 'x\n' });
    repo.in(repo.other, 'push', '-q', 'origin', 'side');
    repo.in(repo.other, 'checkout', '-q', 'main');
    // Main must move past the commit side is built on. Grafting side onto that commit itself makes a loop,
    // and git's answer in a loop depends on the second each commit was made in (PAN-2421).
    const mainHead = repo.advanceMain({ 'main-moved.ts': 'x\n' });
    repo.git('fetch', '-q', 'origin', 'side', 'main');
    repo.git('merge', '-q', '--no-edit', 'origin/side');
    const merged = repo.git('rev-parse', 'HEAD');
    // A graft that makes the side commit the parent of main's tip, so side looks like it is on main.
    writeFileSync(join(repo.work, '.git', 'info', 'grafts'), `${mainHead} ${side}\n`);
    const doorGit = (args: string) => execAsync(`git ${args}`, { cwd: repo.work, encoding: 'utf-8', env: { ...process.env, ...DOOR_GIT_ENV } });

    await expect(chain(repo, merged)).resolves.toBeNull();
    await expect(doorMergeChainRefusal(doorGit, { repoKey: 'api', reviewedHead: repo.reviewedHead, head: merged, targetBranch: 'main' }))
      .resolves.toContain(`brings in ${side.slice(0, 12)}, which is not on main`);
  });

  /**
   * A submodule `path` added on top of the reviewed head (the new base), then a
   * commit that only moves its pointer. `ignore` says where `ignore = all` is set.
   */
  function submoduleBump(repo: Repo, ignore: '.gitmodules' | '.git/config', path = 'sub'): { base: string; bump: string } {
    const [first, second] = [repo.git('rev-parse', `${repo.reviewedHead}~1`), repo.reviewedHead];
    writeFileSync(join(repo.work, '.gitmodules'), `[submodule "${path}"]\n\tpath = ${path}\n\turl = ./${path}\n${ignore === '.gitmodules' ? '\tignore = all\n' : ''}`);
    repo.git('add', '.gitmodules');
    repo.git('update-index', '--add', '--cacheinfo', `160000,${first},${path}`);
    repo.git('commit', '-q', '-m', 'build: add a submodule');
    const base = repo.git('rev-parse', 'HEAD');
    if (ignore === '.git/config') repo.git('config', `submodule.${path}.ignore`, 'all');
    repo.git('update-index', '--cacheinfo', `160000,${second},${path}`);
    repo.git('commit', '-q', '-m', 'chore: move the submodule');
    return { base, bump: repo.git('rev-parse', 'HEAD') };
  }

  for (const ignore of ['.gitmodules', '.git/config'] as const) {
    it(`refuses a submodule pointer change hidden by ignore = all in ${ignore}`, async () => {
      const repo = makeRepo('api');
      const { base, bump } = submoduleBump(repo, ignore);
      expect(repo.git('diff-tree', '-r', '--name-only', base, bump)).toBe('');

      await expect(doorMergeChainRefusal(repo.run, { repoKey: 'api', reviewedHead: base, head: bump, targetBranch: 'main' }))
        .resolves.toContain(`commit ${bump.slice(0, 12)} changes sub, which is not bookkeeping`);
    });
  }

  it('refuses a submodule pointer under .pan/', async () => {
    const repo = makeRepo('api');
    const { base, bump } = submoduleBump(repo, '.gitmodules', '.pan/vendor');

    await expect(doorMergeChainRefusal(repo.run, { repoKey: 'api', reviewedHead: base, head: bump, targetBranch: 'main' }))
      .resolves.toContain(`commit ${bump.slice(0, 12)} changes .pan/vendor, which is not bookkeeping`);
  });

  it('refuses a code commit on top of the reviewed head', async () => {
    const repo = makeRepo('api');
    const code = repo.commit(repo.work, 'fix: after review', { 'feature.ts': 'export const a = 2;\n' });
    repo.git('push', '-q', 'origin', BRANCH);

    await expect(chain(repo, code)).resolves.toContain(`commit ${code.slice(0, 12)} changes feature.ts, which is not bookkeeping`);
    await expect(startCheck(repo)).resolves.toEqual({ refusal: expect.stringContaining(`api's pushed branch is at ${code.slice(0, 12)}, not its reviewed head`) });
  });

  it('refuses a commit that mixes bookkeeping and code, naming only the code', async () => {
    const repo = makeRepo('api');
    const mixed = commitFiles(repo, repo.work, 'chore: state and a fix', { ...continueFile(), 'feature.ts': 'export const a = 2;\n' });

    const refusal = await chain(repo, mixed);
    expect(refusal).toContain(`commit ${mixed.slice(0, 12)} changes feature.ts, which is not bookkeeping`);
    expect(refusal).not.toContain('.pan/continues');
  });

  it('refuses a code commit under a bookkeeping commit', async () => {
    const repo = makeRepo('api');
    const code = repo.commit(repo.work, 'fix: after review', { 'feature.ts': 'export const a = 2;\n' });
    const bookkeeping = commitFiles(repo, repo.work, 'chore: state', continueFile());

    await expect(chain(repo, bookkeeping)).resolves.toContain(`commit ${code.slice(0, 12)} changes feature.ts`);
  });

  it('judges each commit by its own change: a code edit and its revert still refuse', async () => {
    const repo = makeRepo('api');
    const edit = repo.commit(repo.work, 'fix: try something', { 'feature.ts': 'export const a = 2;\n' });
    repo.git('revert', '--no-edit', edit);
    const revert = repo.git('rev-parse', 'HEAD');
    expect(repo.git('diff', '--name-only', repo.reviewedHead, revert)).toBe('');

    await expect(chain(repo, revert)).resolves.toContain(`commit ${revert.slice(0, 12)} changes feature.ts, which is not bookkeeping`);
  });

  it('refuses moving a code file under .pan/, which rename detection would hide', async () => {
    const repo = makeRepo('api');
    mkdirSync(join(repo.work, '.pan'), { recursive: true });
    repo.git('mv', 'feature.ts', '.pan/feature.ts');
    repo.git('commit', '-q', '-m', 'chore: move');
    const moved = repo.git('rev-parse', 'HEAD');

    await expect(chain(repo, moved)).resolves.toContain(`commit ${moved.slice(0, 12)} changes feature.ts, which is not bookkeeping`);
  });

  it('refuses a path that only looks like bookkeeping once trimmed', async () => {
    const repo = makeRepo('api');
    const spaced = commitFiles(repo, repo.work, 'chore: not really state', { ' .pan/x.ts': 'export const x = 1;\n' });

    await expect(chain(repo, spaced)).resolves.toContain(`commit ${spaced.slice(0, 12)} changes  .pan/x.ts, which is not bookkeeping`);
  });

  it('accepts a bookkeeping commit followed by a door merge of main, and the door builds it', async () => {
    const repo = makeRepo('api');
    const bookkeeping = commitFiles(repo, repo.work, 'chore: state', continueFile());
    repo.git('push', '-q', 'origin', BRANCH);
    const mainHead = repo.advanceMain({ 'other.ts': lines({ 1: 'main one' }) });

    const update = await bring([repo], [member(repo, bookkeeping, bookkeeping)]);
    const head = (update as { heads: Map<string, string> }).heads.get('api')!;
    expect(update).toEqual({ heads: new Map([['api', head]]), merged: ['api'] });
    expect(repo.git('rev-list', '--parents', '-n', '1', head).split(' ').slice(1)).toEqual([bookkeeping, mainHead]);
    expect(repo.originHead()).toBe(head);
    await expect(chain(repo, head)).resolves.toBeNull();
  });

  it('accepts a door merge of main followed by a bookkeeping commit', async () => {
    const repo = makeRepo('api');
    repo.advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    const doorHead = ((await bring([repo])) as { heads: Map<string, string> }).heads.get('api')!;
    const bookkeeping = commitFiles(repo, repo.work, 'chore: state', continueFile());
    repo.git('push', '-q', 'origin', BRANCH);

    await expect(chain(repo, bookkeeping)).resolves.toBeNull();
    await expect(startCheck(repo)).resolves.toEqual({ head: bookkeeping, reviewedHead: repo.reviewedHead, workspace: bookkeeping });
    expect(repo.git('rev-parse', `${bookkeeping}^`)).toBe(doorHead);
  });

  it('starts from the pushed branch when only notes are ahead (PAN-8279)', async () => {
    const repo = makeRepo('api');
    const presync = commitFiles(repo, repo.work, 'chore: pre-sync commit before sync with main (PAN-1)', continueFile());

    await expect(startCheck(repo)).resolves.toEqual({ head: repo.reviewedHead, reviewedHead: repo.reviewedHead, workspace: presync, notes: true });
  });

  it('merges both pushed heads when one of two repositories holds notes, and the notes are commits again afterwards (PAN-8279)', async () => {
    const [api, web] = [makeRepo('api'), makeRepo('web')];
    const notes = commitFiles(api, api.work, 'chore: notes', continueFile());
    const start = await startCheck(api);
    if ('refusal' in start) throw new Error(start.refusal);
    const putBack = await setNotesAside({ issueId: 'PAN-1', dir: api.work, env: process.env, branch: BRANCH, targetBranch: 'main', prHead: start.head, repoKey: 'api' });
    const dirty = (key: string) => dirtyTreeRefusal((key === 'api' ? api : web).run, `${key}'s workspace`);

    const update = await bringMembersUpToDate([member(api, start.head, start.head), member(web)], key => (key === 'api' ? api : web).run, dirty);

    expect(update).toEqual({ heads: new Map([['api', api.reviewedHead], ['web', web.reviewedHead]]), merged: [] });
    await putBack!();
    expect(api.git('rev-parse', 'HEAD')).toBe(notes);
    expect(api.originHead()).toBe(api.reviewedHead);
  });

  it('commits the notes on top of the merge of main that the door pushed (PAN-8279)', async () => {
    const repo = makeRepo('api');
    commitFiles(repo, repo.work, 'chore: notes', continueFile());
    repo.advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    const putBack = await setNotesAside({ issueId: 'PAN-1', dir: repo.work, env: process.env, branch: BRANCH, targetBranch: 'main', prHead: repo.reviewedHead, repoKey: 'api' });

    const update = await bring([repo]);
    const head = (update as { heads: Map<string, string> }).heads.get('api')!;
    await putBack!();

    expect(repo.originHead()).toBe(head);
    expect(repo.git('rev-parse', 'HEAD^')).toBe(head);
    expect(repo.git('diff', '--name-only', 'HEAD^', 'HEAD')).toBe(Object.keys(continueFile())[0]);
  });

  it('pushes an unpushed head the start check accepted, never dropping it', async () => {
    const repo = makeRepo('api');
    const presync = commitFiles(repo, repo.work, 'chore: pre-sync commit before sync with main (PAN-1)', continueFile());

    const update = await bring([repo], [{ ...member(repo, presync, presync), unpushed: true }]);

    expect(update).toEqual({ heads: new Map([['api', presync]]), merged: [] });
    expect(repo.originHead()).toBe(presync);
    expect(repo.git('rev-parse', 'HEAD')).toBe(presync);
  });

  it('merges main on top of an unpushed pre-sync commit and pushes both', async () => {
    const repo = makeRepo('api');
    const presync = commitFiles(repo, repo.work, 'chore: pre-sync commit before sync with main (PAN-1)', continueFile());
    const mainHead = repo.advanceMain({ 'other.ts': lines({ 1: 'main one' }) });

    const update = await bring([repo], [{ ...member(repo, presync, presync), unpushed: true }]);
    const head = (update as { heads: Map<string, string> }).heads.get('api')!;

    expect(repo.git('rev-list', '--parents', '-n', '1', head).split(' ').slice(1)).toEqual([presync, mainHead]);
    expect(repo.originHead()).toBe(head);
    expect(repo.git('rev-parse', 'HEAD')).toBe(head);
  });

  it('accepts a workspace ahead by a pre-sync commit and its own clean sync-main merge', async () => {
    const repo = makeRepo('api');
    commitFiles(repo, repo.work, 'chore: pre-sync commit before sync with main (PAN-1)', continueFile());
    repo.advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    repo.git('merge', '-q', '--no-edit', 'origin/main');
    const synced = repo.git('rev-parse', 'HEAD');

    await expect(startCheck(repo)).resolves.toEqual({ head: synced, reviewedHead: repo.reviewedHead, workspace: synced, unpushed: true });
  });

  it('refuses a workspace ahead of its pushed branch by a code commit', async () => {
    const repo = makeRepo('api');
    const code = repo.commit(repo.work, 'fix: local', { 'feature.ts': 'export const a = 2;\n' });

    await expect(startCheck(repo)).resolves.toEqual({ refusal: expect.stringContaining(`api's workspace HEAD ${code.slice(0, 12)} is not its reviewed head`) });
  });

  it('refuses a workspace and pushed branch that each hold a bookkeeping commit the other lacks', async () => {
    const repo = makeRepo('api');
    const pushed = commitFiles(repo, repo.work, 'chore: state one', continueFile(1));
    repo.git('push', '-q', 'origin', BRANCH);
    repo.git('reset', '-q', '--hard', repo.reviewedHead);
    const local = commitFiles(repo, repo.work, 'chore: state two', continueFile(2));

    expect(repo.originHead()).toBe(pushed);
    await expect(startCheck(repo)).resolves.toEqual({ refusal: expect.stringContaining(`api's workspace HEAD ${local.slice(0, 12)} is not its reviewed head`) });
  });
});
