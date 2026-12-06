/**
 * PAN-5812 WI-2: `listAttributedCommits` serves an unchanged `HEAD` from its
 * trailer-log cache (one `rev-parse`, no `git log`, no `diff-tree`), and
 * `listCommitFilesAt` caches a full sha's file list without expiry. Cached
 * results are copies, so a caller's mutation never leaks into the next read.
 *
 * The spawn ledger is installed in vi.hoisted, before the subject loads.
 * Fixture git calls run isolated from the session running the tests: the
 * git-guard PATH segments are dropped and the agent/conversation ids deleted.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const ledger = await vi.hoisted(async () =>
  (await import('../../../../tests/helpers/spawn-budget.js')).installSpawnLedger());

import {
  __resetAttributedCommitCachesForTests,
  listAttributedCommits,
  listCommitFilesAt,
} from '../attributed-commits.js';

const fixtureEnv: NodeJS.ProcessEnv = (() => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':'),
    OVERDECK_PAN_GIT_OP: '1',
    GIT_AUTHOR_NAME: 'memo', GIT_AUTHOR_EMAIL: 'memo@example.test',
    GIT_COMMITTER_NAME: 'memo', GIT_COMMITTER_EMAIL: 'memo@example.test',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
  };
  delete env.OVERDECK_AGENT_ID;
  delete env.OVERDECK_CONVERSATION;
  return env;
})();

let home: string;
let repo: string;
let clock = 0;

function git(args: string[], cwd = repo): string {
  const date = `2026-12-03T10:${String(clock++).padStart(2, '0')}:00Z`;
  return execFileSync('git', args, {
    cwd,
    env: { ...fixtureEnv, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commitFile(name: string, body: string, message: string, trailer?: string): string {
  writeFileSync(join(repo, name), body);
  git(['add', name]);
  git(['commit', '--quiet', '-m', message, ...(trailer ? ['--trailer', trailer] : [])]);
  return git(['rev-parse', 'HEAD']);
}

const query = () => listAttributedCommits({ repoPath: repo, key: 'Overdeck-Conversation', value: 'conv-memo' });

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-5812-attributed-memo-'));
  repo = join(home, 'repo');
  git(['init', '--quiet', '-b', 'main', repo], home);
  commitFile('a.txt', 'one\ntwo\n', 'first', 'Overdeck-Conversation: conv-memo');
  commitFile('b.txt', 'other\n', 'unattributed');
});

afterAll(() => {
  ledger.restore();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  __resetAttributedCommitCachesForTests();
});

describe('listAttributedCommits trailer-log cache (PAN-5812)', () => {
  it('runs only the HEAD rev-parse when HEAD has not moved (ac1)', async () => {
    const first = await query();
    expect(first).toHaveLength(1);

    ledger.reset();
    const second = await query();

    expect(ledger.count({ programs: ['git'] })).toBe(1);
    expect(ledger.count()).toBe(1);
    expect(second).toEqual(first);
  });

  it('includes a new attributed commit once HEAD moves (ac2)', async () => {
    const before = await query();
    const sha = commitFile('c.txt', 'new\n', 'second', 'Overdeck-Conversation: conv-memo');

    const after = await query();

    expect(after.map((c) => c.sha)).toEqual([sha, ...before.map((c) => c.sha)]);
    expect(after[0]?.files).toEqual([{ path: 'c.txt', status: 'A', additions: 1, deletions: 0 }]);
  });

  it('returns copies, so mutating a commit list does not change the next result', async () => {
    const first = await query();
    first[0]!.files[0]!.additions = 999;
    first[0]!.subject = 'mutated';

    const second = await query();
    expect(second[0]!.subject).not.toBe('mutated');
    expect(second[0]!.files[0]!.additions).not.toBe(999);
  });
});

describe('listCommitFilesAt cache (PAN-5812)', () => {
  it('spawns nothing for a second read of the same full sha (ac3)', async () => {
    const sha = git(['rev-parse', 'HEAD~1']);
    ledger.reset();

    const first = await listCommitFilesAt(repo, sha);
    const spawnsAfterFirst = ledger.count();
    const second = await listCommitFilesAt(repo, sha);

    expect(spawnsAfterFirst).toBe(2);
    expect(ledger.count()).toBe(2);
    expect(second).toEqual(first);
  });

  it('returns the original values after a caller mutates a returned file (ac4)', async () => {
    const sha = git(['rev-parse', 'HEAD~1']);
    const first = await listCommitFilesAt(repo, sha);
    const original = first.map((f) => ({ ...f }));
    first[0]!.additions = 999;
    first[0]!.deletions = 999;
    first[0]!.path = 'mutated.txt';

    const second = await listCommitFilesAt(repo, sha);
    expect(second).toEqual(original);
  });

  it('reads a non-sha ref every time', async () => {
    ledger.reset();
    await listCommitFilesAt(repo, 'HEAD');
    await listCommitFilesAt(repo, 'HEAD');
    expect(ledger.count()).toBe(4);
  });
});
