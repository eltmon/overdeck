/**
 * PAN-5812 WI-4: listUncommittedFiles takes `git status` and HEAD from the
 * shared per-repo state, so a second conversation in the same repo within 5 s
 * spawns only its own two `git diff` calls.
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
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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

import { __resetRepoStateForTests, readRepoState } from '../../../../src/lib/overdeck/conversation-change-repo-state.js';
import { listUncommittedFiles } from '../../../../src/lib/overdeck/conversation-change-uncommitted.js';
import type { ConversationDiffParseResult } from '../../../../src/lib/overdeck/conversation-diffs.js';

const gitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  OVERDECK_PAN_GIT_OP: '1',
  GIT_AUTHOR_NAME: 'shared', GIT_AUTHOR_EMAIL: 'shared@example.test',
  GIT_COMMITTER_NAME: 'shared', GIT_COMMITTER_EMAIL: 'shared@example.test',
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
};

const AT = '2026-12-03T11:05:00Z';

let root: string;
let repo: string;
let mine: ConversationDiffParseResult;
let theirs: ConversationDiffParseResult;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function edit(id: string, filePath: string, oldString: string, newString: string): WorkLogEntry {
  return {
    id, createdAt: AT, label: 'Edit', toolTitle: 'Edit', tone: 'tool',
    toolInput: { file_path: filePath, old_string: oldString, new_string: newString },
  };
}

function parse(entry: WorkLogEntry, filePath: string): ConversationDiffParseResult {
  return {
    messages: [
      { role: 'user', id: 'u1', createdAt: '2026-12-03T11:00:00Z' },
      { role: 'assistant', id: 'a1', createdAt: '2026-12-03T11:10:00Z' },
    ],
    workLog: [entry],
    fileEditsByAssistantId: new Map([['a1', [{ filePath }]]]),
  };
}

const noOthers = async () => [];
const list = (parsed: ConversationDiffParseResult, repoState?: Awaited<ReturnType<typeof readRepoState>>) =>
  listUncommittedFiles({ repoRoot: repo, cwd: repo, parsed, others: noOthers, ...(repoState ? { repoState } : {}) });

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5812-uncommitted-shared-')));
  repo = join(root, 'repo');
  git(root, ['init', '--quiet', '-b', 'main', repo]);
  const shared = join(repo, 'shared.md');
  writeFileSync(shared, 'top\nbottom\n');
  git(repo, ['add', 'shared.md']);
  git(repo, ['commit', '--quiet', '-m', 'base']);
  writeFileSync(shared, 'top\nmine line\nbottom\ntheirs line\n');
  mine = parse(edit('e1', shared, 'top\n', 'top\nmine line\n'), shared);
  theirs = parse(edit('e2', shared, 'bottom\n', 'bottom\ntheirs line\n'), shared);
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
  __resetRepoStateForTests();
  ledger.reset();
});

describe('listUncommittedFiles on the shared repo state (PAN-5812)', () => {
  it('spawns 5 git calls for the first conversation and 2 for the second (ac1, ac2), equal to fresh results (ac4)', async () => {
    const first = await list(mine);
    expect(ledger.count({ programs: ['git'] })).toBe(5);
    expect(ledger.count()).toBe(5);
    expect(first.map((f) => f.path)).toEqual(['shared.md']);

    ledger.reset();
    const second = await list(theirs);
    expect(ledger.count({ programs: ['git'] })).toBe(2);
    expect(ledger.count()).toBe(2);
    expect(second.map((f) => f.path)).toEqual(['shared.md']);

    __resetRepoStateForTests();
    expect(await list(mine)).toEqual(first);
    __resetRepoStateForTests();
    expect(await list(theirs)).toEqual(second);
  });

  it('uses a passed repoState without any status or rev-parse spawn (ac3)', async () => {
    const state = await readRepoState(repo);
    ledger.reset();

    const files = await list(mine, state);
    expect(files.map((f) => f.path)).toEqual(['shared.md']);
    expect(ledger.count()).toBe(2);

    ledger.reset();
    expect(await list(mine, { ...state, status: '' })).toEqual([]);
    expect(ledger.count()).toBe(0);
  });
});
