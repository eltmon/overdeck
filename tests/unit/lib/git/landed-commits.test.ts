/**
 * PAN-7629: which commits landed on a branch, on a real repository.
 *
 * Fixture git calls run isolated from the session running the tests.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { landedCommits, landedLogArgs } from '../../../../src/lib/git/landed-commits.js';

const baseEnv: NodeJS.ProcessEnv = (() => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':'),
    OVERDECK_PAN_GIT_OP: '1',
    GIT_AUTHOR_NAME: 'landed', GIT_AUTHOR_EMAIL: 'landed@example.test',
    GIT_COMMITTER_NAME: 'landed', GIT_COMMITTER_EMAIL: 'landed@example.test',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
  };
  delete env.OVERDECK_AGENT_ID;
  delete env.OVERDECK_CONVERSATION;
  return env;
})();

const SINCE = '2026-12-31T00:00:00Z';

let root: string;
let repo: string;
let minute: number;

/** Every commit gets its own date, one minute after the one before it. */
function git(args: string[], date?: string): string {
  const at = date ?? new Date(Date.parse(SINCE) + ++minute * 60_000).toISOString();
  return execFileSync('git', args, {
    cwd: repo,
    env: { ...baseEnv, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commit(subject: string, date?: string): void {
  git(['commit', '--quiet', '--allow-empty', '-m', subject], date);
}

function head(): string {
  return git(['rev-parse', 'HEAD']);
}

function landedSubjects(branch = 'main'): string[] {
  return landedCommits(git(landedLogArgs('HEAD', SINCE)), branch).map((entry) => entry.subject);
}

/** A branch of the current `main`, then `main` moves on by one pull request, then the branch merges it in. */
function backMerge(branch: string, pullRequest: string, subject: string): void {
  git(['switch', '--quiet', '-c', branch]);
  commit(`notes on ${branch}`);
  git(['switch', '--quiet', 'main']);
  commit(pullRequest);
  git(['switch', '--quiet', branch]);
  git(['merge', '--quiet', '--no-ff', '-m', subject, 'main']);
  // The branch is pushed as the new main.
  git(['branch', '--quiet', '-f', 'main', branch]);
  git(['switch', '--quiet', 'main']);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-7629-landed-'));
  repo = root;
  minute = 0;
  git(['init', '--quiet', '-b', 'main']);
  commit('initial');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('landedCommits', () => {
  it('returns the pull requests behind a back-merge, also behind two in a row, newest first', () => {
    commit('feat: a (#1)');
    backMerge('ops/one', 'feat: b (#2)', "Merge remote-tracking branch 'origin/main' into ops/one");
    backMerge('ops/two', 'feat: c (#3)', "Merge remote-tracking branch 'origin/main' into ops/two");

    const subjects = landedSubjects();
    expect(subjects.filter((subject) => /\(#\d+\)$/.test(subject))).toEqual(['feat: c (#3)', 'feat: b (#2)', 'feat: a (#1)']);
    expect(subjects[0]).toBe("Merge remote-tracking branch 'origin/main' into ops/two");
    expect(subjects).toContain('notes on ops/one');
  });

  it('keeps the merge commit of a pull request and leaves out the inner commits of its branch', () => {
    git(['switch', '--quiet', '-c', 'feature/pan-7']);
    commit('wip: inner one (#99)');
    commit('wip: inner two');
    git(['switch', '--quiet', 'main']);
    commit('feat: other (#1)');
    git(['merge', '--quiet', '--no-ff', '-m', 'Merge pull request #2 from owner/feature/pan-7', 'feature/pan-7']);

    expect(landedSubjects()).toEqual(['Merge pull request #2 from owner/feature/pan-7', 'feat: other (#1)', 'initial']);
  });

  it('leaves out a commit from before the start that a merge of today brought in', () => {
    git(['switch', '--quiet', '-c', 'ops/old']);
    commit('notes of yesterday (#5)', '2026-12-30T12:00:00Z');
    git(['switch', '--quiet', 'main']);
    commit('feat: a (#1)');
    git(['switch', '--quiet', 'ops/old']);
    git(['merge', '--quiet', '--no-ff', '-m', "Merge remote-tracking branch 'origin/main' into ops/old", 'main']);

    const subjects = landedSubjects();
    expect(subjects).toContain('feat: a (#1)');
    expect(subjects).not.toContain('notes of yesterday (#5)');
  });

  it.each([
    "Merge remote-tracking branch 'origin/main'",
    "Merge remote-tracking branch 'origin/main' into ops/flywheel",
    "Merge branch 'main' of github.com:owner/repo",
    'Merge origin/main into the local main before the push',
    'chore: merge main into release 0.101.0',
  ])('follows all parents at the back-merge "%s"', (subject) => {
    backMerge('ops/notes', 'feat: behind (#4)', subject);

    expect(landedSubjects()).toContain('feat: behind (#4)');
  });

  it("follows the first parent only at \"Merge branch 'main-menu'\"", () => {
    git(['switch', '--quiet', '-c', 'main-menu']);
    commit('feat: inner of the menu');
    git(['switch', '--quiet', 'main']);
    commit('feat: a (#1)');
    git(['merge', '--quiet', '--no-ff', '-m', "Merge branch 'main-menu'", 'main-menu']);

    expect(landedSubjects()).toEqual(["Merge branch 'main-menu'", 'feat: a (#1)', 'initial']);
  });

  it('skips lines without four fields and returns an empty list for an empty log', () => {
    expect(landedCommits('', 'main')).toEqual([]);
    expect(landedCommits('gpg: Signature made today\nabc\x1f\x1f2026-12-31T10:00:00Z\x1ffeat: a (#1)\n', 'main'))
      .toEqual([{ sha: 'abc', committedAt: '2026-12-31T10:00:00Z', subject: 'feat: a (#1)' }]);
  });
});
