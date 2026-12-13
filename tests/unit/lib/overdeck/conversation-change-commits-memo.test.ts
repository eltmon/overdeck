/**
 * PAN-5812 WI-5: listConversationCommits answers a repeat call with HEAD
 * unchanged from its memos (reachability, commit summaries, local shas, plus
 * the WI-2 trailer-log and file-list caches), checks ancestry against the
 * explicit head sha, and hands each caller its own local-sha Set.
 *
 * The spawn ledger is installed in vi.hoisted, before the subject loads. Git
 * runs isolated from the session running the tests: the git-guard PATH
 * segments are dropped and the agent/conversation ids deleted.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { WorkLogEntry } from '@overdeck/contracts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const isolated = await vi.hoisted(async () => {
  const saved = {
    PATH: process.env.PATH,
    OVERDECK_AGENT_ID: process.env.OVERDECK_AGENT_ID,
    OVERDECK_CONVERSATION: process.env.OVERDECK_CONVERSATION,
  };
  process.env.PATH = (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':');
  delete process.env.OVERDECK_AGENT_ID;
  delete process.env.OVERDECK_CONVERSATION;
  const ledger = (await import('../../../helpers/spawn-budget.js')).installSpawnLedger();
  return { saved, ledger };
});
const { ledger } = isolated;

import { __resetAttributedCommitCachesForTests } from '../../../../src/lib/git/attributed-commits.js';
import {
  __resetCommitLookupCachesForTests,
  listConversationCommits,
  listLocalShas,
} from '../../../../src/lib/overdeck/conversation-change-commits.js';
import { __resetRepoStateForTests, readRepoState } from '../../../../src/lib/overdeck/conversation-change-repo-state.js';
import type { ConversationDiffParseResult } from '../../../../src/lib/overdeck/conversation-diffs.js';

const gitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  OVERDECK_PAN_GIT_OP: '1',
  GIT_AUTHOR_NAME: 'memo', GIT_AUTHOR_EMAIL: 'memo@example.test',
  GIT_COMMITTER_NAME: 'memo', GIT_COMMITTER_EMAIL: 'memo@example.test',
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
};

const SINCE = '2000-01-01T00:00:00Z';

let root: string;
let repo: string;
let clock = 0;
const workLog: WorkLogEntry[] = [];

function git(args: string[], cwd = repo): string {
  const date = `2026-12-03T10:${String(clock++).padStart(2, '0')}:00Z`;
  return execFileSync('git', args, {
    cwd,
    env: { ...gitEnv, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** Commits one file without a trailer and records the `git commit` tool result naming it. */
function toolCommit(file: string, subject: string): string {
  writeFileSync(join(repo, file), `${file}\n`);
  git(['add', file]);
  git(['commit', '--quiet', '-m', subject]);
  const sha = git(['rev-parse', 'HEAD']);
  workLog.push({
    id: `w-${file}`, createdAt: '2026-12-03T11:00:00Z', label: 'Bash', toolTitle: 'Bash', tone: 'tool',
    toolInput: { command: `git commit -m "${subject}"` }, result: `[main ${sha.slice(0, 7)}] ${subject}`,
  });
  return sha;
}

function parsed(): ConversationDiffParseResult {
  return { messages: [], workLog: [...workLog], fileEditsByAssistantId: new Map() };
}

const list = (repoState?: Awaited<ReturnType<typeof readRepoState>>) => listConversationCommits({
  repoRoot: repo, sessionName: 'conv-memo', since: SINCE, parsed: parsed(), ...(repoState ? { repoState } : {}),
});

function resetAll(): void {
  __resetRepoStateForTests();
  __resetCommitLookupCachesForTests();
  __resetAttributedCommitCachesForTests();
}

let pushedSha: string;
let localSha: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5812-commit-lookups-')));
  repo = join(root, 'repo');
  git(['init', '--quiet', '-b', 'main', repo], root);
  git(['commit', '--quiet', '--allow-empty', '-m', 'base']);
  const origin = join(root, 'origin.git');
  git(['init', '--quiet', '--bare', origin], root);
  git(['remote', 'add', 'origin', origin]);
  pushedSha = toolCommit('one.txt', 'one');
  git(['push', '--quiet', '-u', 'origin', 'main']);
  localSha = toolCommit('two.txt', 'two');
});

afterAll(() => {
  ledger.restore();
  rmSync(root, { recursive: true, force: true });
  for (const [key, value] of Object.entries(isolated.saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  resetAll();
  ledger.reset();
});

describe('listConversationCommits lookups memo (PAN-5812)', () => {
  it('spawns nothing on a repeat call with HEAD unchanged (ac1)', async () => {
    const first = await list();
    expect(first.commits.map((c) => [c.sha, c.pushed, c.attribution])).toEqual([
      [localSha, false, 'tool-output'],
      [pushedSha, true, 'tool-output'],
    ]);

    ledger.reset();
    const second = await list();
    expect(ledger.count({ programs: ['git'] })).toBe(0);
    expect(ledger.count()).toBe(0);
    expect(second).toEqual(first);
  });

  it('returns a new commit after the reset helpers, with pushed flags equal to a fresh computation (ac2)', async () => {
    await list();
    const newSha = toolCommit('three.txt', 'three');
    __resetRepoStateForTests();
    __resetCommitLookupCachesForTests();

    const after = await list();
    expect(after.commits.map((c) => c.sha)).toEqual([newSha, localSha, pushedSha]);

    resetAll();
    const fresh = await list();
    expect(after.commits.map((c) => [c.sha, c.pushed])).toEqual(fresh.commits.map((c) => [c.sha, c.pushed]));
    expect(after.commits.find((c) => c.sha === newSha)?.pushed).toBe(false);
  });

  it('checks ancestry against the explicit head sha, not symbolic HEAD (ac3)', async () => {
    const current = await readRepoState(repo);
    const olderHead = { ...current, head: pushedSha };

    const fromOlderHead = await list(olderHead);
    expect(fromOlderHead.commits.map((c) => c.sha)).toEqual([pushedSha]);
    expect(git(['merge-base', '--is-ancestor', localSha, 'HEAD'])).toBe('');
  });

  it('gives each listLocalShas caller its own Set (ac4)', async () => {
    const first = await listLocalShas(repo);
    expect(first.hasUpstream).toBe(true);
    first.shas.add('not-a-sha');

    const second = await listLocalShas(repo);
    expect(second.shas.has('not-a-sha')).toBe(false);
    expect(second.shas.size).toBeGreaterThan(0);
  });
});

describe('listConversationCommits batching (PAN-6185)', () => {
  it('reads every tool-output commit\'s files in one diff-tree', async () => {
    const added = [toolCommit('batch-1.txt', 'batch one'), toolCommit('batch-2.txt', 'batch two'), toolCommit('batch-3.txt', 'batch three')];
    ledger.reset();
    const result = await list();
    // Cold, six tool-output candidates (one, two, the ac2 test's three, and the three above):
    //   1 status (readRepoState)        + 1 log (trailer log at the explicit head)
    // + 6 × (rev-parse + merge-base)    (reachability from head)
    // + 6 show                          (commit summaries)
    // + 1 diff-tree --stdin             (all six commits' files)
    // + 1 rev-list @{u}..head           (local shas)
    // = 22. Reading files one commit at a time would have cost 6 diff-tree, 27 in all.
    expect(workLog).toHaveLength(6);
    expect(ledger.count({ programs: ['git'] })).toBe(22);
    for (const [i, sha] of added.entries()) {
      expect(result.commits.find((c) => c.sha === sha)?.files).toEqual([
        { path: `batch-${i + 1}.txt`, status: 'A', additions: 1, deletions: 0 },
      ]);
    }
  });

  it('listLocalShas with an explicit head reads no repo state', async () => {
    const { head } = await readRepoState(repo);
    const expected = await listLocalShas(repo);
    resetAll();
    ledger.reset();
    const withHead = await listLocalShas(repo, head);
    // Only the local-shas read itself: rev-list @{u}..<head>. No git status.
    expect(ledger.count({ programs: ['git'] })).toBe(1);
    expect(withHead).toEqual(expected);
  });
});

describe('listLocalShas remote state (PAN-6483)', () => {
  let n = 0;

  function freshRepo(): string {
    const dir = join(root, `remote-state-${++n}`);
    git(['init', '--quiet', '-b', 'main', dir], root);
    git(['commit', '--quiet', '--allow-empty', '-m', 'base'], dir);
    return dir;
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('spawns no git process for a repo with no remote (ac1)', async () => {
    const dir = freshRepo();
    const head = git(['rev-parse', 'HEAD'], dir);
    ledger.reset();
    expect(await listLocalShas(dir, head)).toEqual({ shas: new Set(), hasUpstream: false });
    expect(ledger.count({ programs: ['git'] })).toBe(0);
  });

  it('spawns once for an upstream-less branch with a remote, then serves 60 s from the memo (ac2)', async () => {
    const dir = freshRepo();
    git(['init', '--quiet', '--bare', join(root, `remote-state-origin-${n}.git`)], root);
    git(['remote', 'add', 'origin', join(root, `remote-state-origin-${n}.git`)], dir);
    git(['checkout', '--quiet', '-b', 'lane'], dir);
    git(['commit', '--quiet', '--allow-empty', '-m', 'lane work'], dir);
    const head = git(['rev-parse', 'HEAD'], dir);

    ledger.reset();
    const first = await listLocalShas(dir, head);
    expect(ledger.count({ programs: ['git'] })).toBe(1);
    expect(first.hasUpstream).toBe(true);
    expect(first.shas.has(head)).toBe(true);

    vi.advanceTimersByTime(59_000);
    ledger.reset();
    expect(await listLocalShas(dir, head)).toEqual(first);
    expect(ledger.count({ programs: ['git'] })).toBe(0);
  });

  it('reads again inside the window after the branch is pushed, and the pushed commit is no longer local (ac3)', async () => {
    const dir = freshRepo();
    const origin = join(root, `remote-state-origin-${n}.git`);
    git(['init', '--quiet', '--bare', origin], root);
    git(['remote', 'add', 'origin', origin], dir);
    git(['checkout', '--quiet', '-b', 'feature/lane'], dir);
    git(['commit', '--quiet', '--allow-empty', '-m', 'lane work'], dir);
    const head = git(['rev-parse', 'HEAD'], dir);
    expect((await listLocalShas(dir, head)).shas.has(head)).toBe(true);

    git(['push', '--quiet', 'origin', 'feature/lane'], dir);
    vi.advanceTimersByTime(10_000);
    ledger.reset();
    const after = await listLocalShas(dir, head);
    expect(ledger.count({ programs: ['git'] })).toBe(1);
    expect(after.shas.has(head)).toBe(false);
  });
});
