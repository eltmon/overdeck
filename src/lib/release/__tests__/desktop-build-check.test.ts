/** PAN-7790, PAN-8242: a version needs a green desktop build and Windows trial of its own files. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

const gh = vi.hoisted(() => ({ run: null as unknown as (args: string[]) => Promise<{ stdout: string }> }));
vi.mock('../../github-quota/run-gh.js', () => ({ runGh: (args: string[]) => gh.run(args) }));

import { checkDesktopBuild, checkWindowsTrial } from '../desktop-build-check.js';

let repo: string;
let runs: Array<{ head_sha: string; status: string; conclusion: string | null; html_url: string }>;
let mainOfGitHub: string;
let sent: string[];

const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' }).trim();
/** Commits one file and gives the commit. */
function commit(path: string, text: string): string {
  mkdirSync(join(repo, path, '..'), { recursive: true });
  writeFileSync(join(repo, path), text);
  git('add', '-A');
  git('commit', '-q', '--no-verify', '-m', path);
  return git('rev-parse', 'HEAD');
}
const run = (head_sha: string, conclusion: string | null, status = 'completed') => ({ head_sha, status, conclusion, html_url: `https://github.com/run/${head_sha.slice(0, 4)}` });
const starts = () => sent.filter((what) => what.startsWith('workflow run'));
const START = 'workflow run desktop-build.yml --repo eltmon/overdeck --ref main';
const CHECKS = [
  { name: 'the desktop build', check: checkDesktopBuild, workflow: 'desktop-build.yml', minutes: 30, proved: 'macOS, Windows and Linux built' },
  { name: 'the Windows trial', check: checkWindowsTrial, workflow: 'windows-conversation.yml', minutes: 35, proved: 'a conversation ran in the installed app' },
];
const NO_GREEN = 'Desktop builds: no green build of a commit in this checkout, so a new one starts.';
/** What the command printed and what it asked of GitHub, without the two reads before them. */
const after = () => sent.filter((what) => !what.startsWith('api '));

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'desktop-build-'));
  git('init', '-q', '-b', 'main');
  mainOfGitHub = commit('src/a.ts', '1');
  runs = [];
  sent = [];
  vi.spyOn(console, 'log').mockImplementation((text: unknown) => { sent.push(String(text)); });
  gh.run = async (args) => {
    sent.push(args.join(' '));
    if (args[0] === 'workflow') return { stdout: '' };
    return { stdout: JSON.stringify(args[1]!.endsWith('/commits/main') ? { sha: mainOfGitHub } : { workflow_runs: runs }) };
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(repo, { recursive: true, force: true });
});

describe.each(CHECKS)('the check for $name', ({ check, workflow, minutes, proved }) => {
  it('starts the workflow on main when these files never ran, and is red', async () => {
    runs = [run('0'.repeat(40), 'success')]; // a commit that is not here
    expect(await check(repo)).toEqual({ ok: false, isRunning: true, detail: `started on main, takes about ${minutes} minutes: https://github.com/eltmon/overdeck/actions/workflows/${workflow}` });
    expect(starts()).toEqual([`workflow run ${workflow} --repo eltmon/overdeck --ref main`]);
    expect(sent[0]).toContain(`actions/workflows/${workflow}/runs?event=workflow_dispatch`);
  });

  it('is green with a green run of these files, names it and starts nothing', async () => {
    runs = [run(mainOfGitHub, 'success')];
    expect(await check(repo)).toEqual({ ok: true, isRunning: false, detail: `${proved}: ${runs[0]!.html_url}` });
    expect(starts()).toEqual([]);
  });

  it.each([
    ['is not finished', run('', null, 'in_progress'), true, 'still running'],
    ['failed', run('', 'failure'), false, 'failure'],
  ])('is red when the newest run %s, names it and starts nothing', async (_what, newest, isRunning, words) => {
    runs = [{ ...newest, head_sha: mainOfGitHub }, run(mainOfGitHub, 'success')];
    const build = await check(repo);
    expect(build).toMatchObject({ ok: false, isRunning, detail: expect.stringContaining(words) });
    expect(build.detail).toContain(newest.html_url);
    expect(starts()).toEqual([]);
  });
});

describe('checkWindowsTrial', () => {
  it('says why it starts a new run', async () => {
    await checkWindowsTrial(repo);
    expect(after()[0]).toBe('Windows trial: no green run of a commit in this checkout, so a new one starts.');
  });

  it('starts a workflow that can be started on main and runs every job of it', () => {
    const trial = parse(readFileSync(join(import.meta.dirname, '../../../..', '.github/workflows/windows-conversation.yml'), 'utf8')) as { on: Record<string, unknown>; jobs: Record<string, { if?: string }> };
    expect(trial.on).toHaveProperty('workflow_dispatch');
    expect(Object.keys(trial.jobs)).toEqual(['installer', 'packed-app']);
    expect(Object.values(trial.jobs).filter((job) => job.if !== undefined)).toEqual([]);
  });
});

describe('checkDesktopBuild', () => {
  it('starts the workflow on main when these files were never built, and is red', async () => {
    runs = [run('0'.repeat(40), 'success')]; // a commit that is not here
    expect(await checkDesktopBuild(repo)).toMatchObject({ ok: false, isRunning: true, detail: expect.stringContaining('started on main') });
    expect(starts()).toEqual([START]);
  });

  it('starts nothing and names no file when HEAD is not the main of GitHub', async () => {
    runs = [run(mainOfGitHub, 'success')];
    commit('src/a.ts', '2');
    expect(await checkDesktopBuild(repo)).toMatchObject({ ok: false, isRunning: false, detail: expect.stringContaining('push or pull main first') });
    expect(after()).toEqual([]);
  });

  it('passes with a green run of a commit that differs only in the changelog, in plans or in memory notes', async () => {
    runs = [run(mainOfGitHub, 'success')];
    commit('changelog.mdx', 'words');
    commit('changelog.d/pan-1.md', 'words');
    commit('.pan/specs/pan-1.json', '{}');
    commit('.overdeck/memory/a.md', 'words');
    expect(await checkDesktopBuild(repo)).toMatchObject({ ok: true, detail: expect.stringContaining(runs[0]!.html_url) });
    expect(starts()).toEqual([]);
  });

  it.each(['.overdeck/context/project.md', 'docs/changelog.d/a.md'])('starts a new build when %s changed after the green one', async (path) => {
    runs = [run(mainOfGitHub, 'success')];
    mainOfGitHub = commit(path, 'words');
    expect((await checkDesktopBuild(repo)).ok).toBe(false);
    expect(starts()).toEqual([START]);
  });

  it('names the files that changed since the green build before it starts a new one', async () => {
    runs = [run(mainOfGitHub, 'success')];
    commit('src/a.ts', '2');
    commit('.overdeck/memory/a.md', 'words');
    mainOfGitHub = commit('src/b ü.ts', '1');
    await checkDesktopBuild(repo);
    expect(after()).toEqual([
      `Desktop builds: 2 files changed since the last green build (${runs[0]!.html_url}), so a new one starts:\n  src/a.ts\n  src/b ü.ts`,
      START,
    ]);
  });

  it('names one file in the singular', async () => {
    runs = [run(mainOfGitHub, 'success')];
    mainOfGitHub = commit('src/a.ts', '2');
    await checkDesktopBuild(repo);
    expect(after()[0]).toBe(`Desktop builds: 1 file changed since the last green build (${runs[0]!.html_url}), so a new one starts:\n  src/a.ts`);
  });

  it('names at most 20 files and says how many more there are', async () => {
    const built = mainOfGitHub;
    runs = [run(built, 'success')];
    const paths = Array.from({ length: 27 }, (_, n) => `src/f${String(n).padStart(2, '0')}.ts`);
    for (const path of paths) writeFileSync(join(repo, path), path);
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'many');
    mainOfGitHub = git('rev-parse', 'HEAD');
    await checkDesktopBuild(repo);
    expect(after()).toEqual([
      [
        `Desktop builds: 27 files changed since the last green build (${runs[0]!.html_url}), so a new one starts:`,
        ...paths.slice(0, 20).map((path) => `  ${path}`),
        `  and 7 more: git diff --name-only ${built} HEAD`,
      ].join('\n'),
      START,
    ]);
  });

  it('says that there is no green build of a commit in this checkout before it starts one', async () => {
    runs = [run(mainOfGitHub, 'failure'), run('0'.repeat(40), 'success')];
    mainOfGitHub = commit('src/a.ts', '2');
    await checkDesktopBuild(repo);
    expect(after()).toEqual([NO_GREEN, START]);
  });

  it('compares with the newest green build whose commit is in this checkout', async () => {
    const older = run(mainOfGitHub, 'success');
    runs = [run('0'.repeat(40), 'success'), older];
    mainOfGitHub = commit('src/a.ts', '2');
    await checkDesktopBuild(repo);
    expect(after()[0]).toContain(`1 file changed since the last green build (${older.html_url})`);
  });

  it('does not count a run whose commit differs in another file', async () => {
    runs = [run(mainOfGitHub, 'success')];
    mainOfGitHub = commit('src/a.ts', '2');
    expect((await checkDesktopBuild(repo)).ok).toBe(false);
    expect(starts()).toHaveLength(1);
  });

  it('asks only for runs that were started by hand', async () => {
    runs = [run(mainOfGitHub, 'success')];
    await checkDesktopBuild(repo);
    expect(sent[0]).toContain('event=workflow_dispatch');
  });

  it.each([
    ['is not finished', run('', null, 'in_progress'), true, 'still running'],
    ['failed', run('', 'failure'), false, 'failure'],
  ])('is red when the newest run %s, names it and starts nothing', async (_what, newest, isRunning, words) => {
    runs = [{ ...newest, head_sha: mainOfGitHub }, run(mainOfGitHub, 'success')];
    const build = await checkDesktopBuild(repo);
    expect(build).toMatchObject({ ok: false, isRunning, detail: expect.stringContaining(words) });
    expect(build.detail).toContain(newest.html_url);
    expect(starts()).toEqual([]);
  });

  it('is red when GitHub does not answer', async () => {
    gh.run = async () => { throw new Error('no network'); };
    expect(await checkDesktopBuild(repo)).toEqual({ ok: false, isRunning: false, detail: 'GitHub did not say: no network' });
  });
});
