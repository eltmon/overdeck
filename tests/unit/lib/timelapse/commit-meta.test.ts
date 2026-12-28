/**
 * PAN-6669 WI-4: readCommitMeta on a temp repository — subject issue and PR
 * number, trailer attribution, and the `from` range.
 *
 * Fixture commits run git with hooks off and without the agent git-guard on
 * PATH or the agent/conversation ids in the environment, so they carry only
 * the trailers the test writes.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readCommitMeta } from '../../../../src/lib/timelapse/commit-meta.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':'),
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  delete env.OVERDECK_AGENT_ID;
  delete env.OVERDECK_CONVERSATION;
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) delete env[name];
  return env;
}

function newRepo(): { dir: string; commit(file: string, message: string): string } {
  const dir = mkdtempSync(join(tmpdir(), 'pan-6669-commit-meta-'));
  dirs.push(dir);
  const env = cleanEnv();
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', dir, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], { env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  return {
    dir,
    commit(file, message) {
      writeFileSync(join(dir, file), `${file}\n`);
      git('add', file);
      git('commit', '-q', '--no-verify', '-m', message);
      return git('rev-parse', 'HEAD');
    },
  };
}

describe('readCommitMeta', () => {
  it('reads the subject issue, the PR number and the attribution of each commit', async () => {
    const repo = newRepo();
    const squash = repo.commit('a.ts', 'PAN-12: Add a thing (#34)\n\n* sub commit\n\nOverdeck-Agent: agent-pan-12\n\nCo-authored-by: Someone <x@example.invalid>');
    const plain = repo.commit('b.ts', 'chore: x');
    const conv = repo.commit('c.ts', 'fix: thing\n\nOverdeck-Conversation: conv-abc');

    const meta = await readCommitMeta({ repo: repo.dir, ref: 'HEAD' });
    expect([...meta.keys()].sort()).toEqual([squash, plain, conv].sort());

    const first = meta.get(squash);
    expect(first).toMatchObject({ subject: 'PAN-12: Add a thing (#34)', subjectIssue: 'PAN-12', prNumber: 34 });
    expect(first?.attribution).toEqual({ source: 'agent', value: 'agent-pan-12' });
    expect(Number.isInteger(first?.t)).toBe(true);

    expect(meta.get(plain)).toMatchObject({ subjectIssue: null, prNumber: null, attribution: null });
    expect(meta.get(conv)?.attribution).toEqual({ source: 'conversation', value: 'conv-abc' });
  });

  it('reads a Rally id only in front of a colon (PAN-6605)', async () => {
    const repo = newRepo();
    const rally = repo.commit('a.ts', 'US100: add a cart (#7)');
    const prose = repo.commit('b.ts', 'F5 key handling');
    const meta = await readCommitMeta({ repo: repo.dir, ref: 'HEAD' });
    expect(meta.get(rally)).toMatchObject({ subjectIssue: 'US100', prNumber: 7 });
    expect(meta.get(prose)).toMatchObject({ subjectIssue: null });
  });

  it('limits the map to the commits after from', async () => {
    const repo = newRepo();
    const c1 = repo.commit('a.ts', 'one');
    const c2 = repo.commit('b.ts', 'two');
    const c3 = repo.commit('c.ts', 'three');
    const meta = await readCommitMeta({ repo: repo.dir, ref: 'HEAD', from: c1 });
    expect([...meta.keys()].sort()).toEqual([c2, c3].sort());
  });
});
