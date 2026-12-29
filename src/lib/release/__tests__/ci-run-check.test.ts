/** PAN-7810: the green CI run of main is the proof that the tests pass. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const gh = vi.hoisted(() => ({ run: null as unknown as (args: string[]) => Promise<{ stdout: string }> }));
vi.mock('../../github-quota/run-gh.js', () => ({ runGh: (args: string[]) => gh.run(args) }));

import { checkCiRun } from '../ci-run-check.js';

let repo: string;
let tested: string;
let runs: Array<{ head_sha: string; status: string; conclusion: string | null; html_url: string }>;
let sent: string[];

const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' }).trim();
/** Commits one file and gives the commit. */
function commit(path: string): string {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), String(Math.random()));
  git('add', '-A');
  git('commit', '-q', '--no-verify', '-m', path);
  return git('rev-parse', 'HEAD');
}
const run = (head_sha: string, conclusion: string | null) => ({ head_sha, conclusion, status: conclusion ? 'completed' : 'in_progress', html_url: `https://github.com/run/${head_sha.slice(0, 7)}` });

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'ci-run-'));
  git('init', '-q', '-b', 'main');
  tested = commit('src/a.ts');
  runs = [run(tested, 'success')];
  sent = [];
  gh.run = async (args) => {
    sent.push(args.join(' '));
    return { stdout: JSON.stringify({ workflow_runs: runs }) };
  };
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('checkCiRun', () => {
  it('is green with the green run of HEAD, names it, and asks only for pushes to main', async () => {
    expect(await checkCiRun(repo)).toEqual({ ok: true, isRunning: false, detail: `green on main: ${runs[0]!.html_url}` });
    expect(sent).toEqual(['api repos/eltmon/overdeck/actions/workflows/ci.yml/runs?branch=main&event=push&per_page=50']);
  });

  it.each(['.pan/specs/a.json', '.overdeck/memory/a.md', 'changelog.d/pan-1.md', 'changelog.mdx'])('counts a tested commit when only %s changed after it', async (path) => {
    commit(path);
    expect((await checkCiRun(repo)).ok).toBe(true);
  });

  it.each(['src/b.ts', '.overdeck/context/project.md', 'docs/changelog.d/a.md'])('does not count it when %s changed after it', async (path) => {
    commit(path);
    expect(await checkCiRun(repo)).toEqual({ ok: false, isRunning: false, detail: expect.stringContaining('push main and wait for CI') });
  });

  it('does not count the run of a commit that is not here', async () => {
    runs = [run('0'.repeat(40), 'success')];
    expect((await checkCiRun(repo)).ok).toBe(false);
  });

  it('passes over a cancelled run', async () => {
    runs = [run(commit('changelog.mdx'), 'cancelled'), ...runs];
    expect((await checkCiRun(repo)).ok).toBe(true);
    runs = [runs[0]!];
    expect((await checkCiRun(repo)).detail).toContain('push main and wait for CI');
  });

  it.each(['failure', 'timed_out'])('is red when the newest finished run says %s, also with a green one before it', async (conclusion) => {
    runs = [run(commit('changelog.mdx'), conclusion), ...runs];
    expect(await checkCiRun(repo)).toEqual({ ok: false, isRunning: false, detail: `${conclusion} on main: ${runs[0]!.html_url}` });
  });

  it('takes the green run before one that is still going, and without one it waits', async () => {
    runs = [run(commit('changelog.mdx'), null), ...runs];
    expect(await checkCiRun(repo)).toMatchObject({ ok: true, detail: expect.stringContaining(runs[1]!.html_url) });
    runs = [runs[0]!];
    expect(await checkCiRun(repo)).toMatchObject({ ok: false, isRunning: true, detail: expect.stringContaining(runs[0]!.html_url) });
  });

  it('is red when GitHub does not answer', async () => {
    gh.run = async () => { throw new Error('no network'); };
    expect(await checkCiRun(repo)).toEqual({ ok: false, isRunning: false, detail: 'GitHub did not say: no network' });
  });
});
