/**
 * PAN-6185 FR-7: the Conversation Changes path's git budget, end to end
 * through getConversationChanges.
 *
 * Ten idle conversations (five in a primary checkout, five in a linked
 * worktree of the same repository), each with a trailer-attributed commit
 * and an unchanged transcript, are polled with scope=conversation every 5 s
 * for 60 s, as the dock polls a working conversation. The spawn ledger counts
 * every git process.
 *
 * The file gets its own Overdeck home (set before any module loads), and git
 * runs isolated from the session running the tests: the git-guard PATH
 * segments are dropped and the agent/conversation ids deleted. Only Date is
 * faked, so the caches follow the fake clock while git's real I/O runs.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const isolated = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const saved = {
    OVERDECK_HOME: process.env.OVERDECK_HOME,
    PATH: process.env.PATH,
    OVERDECK_AGENT_ID: process.env.OVERDECK_AGENT_ID,
    OVERDECK_CONVERSATION: process.env.OVERDECK_CONVERSATION,
  };
  const overdeckHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-6185-budget-home-'));
  process.env.OVERDECK_HOME = overdeckHome;
  process.env.PATH = (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':');
  delete process.env.OVERDECK_AGENT_ID;
  delete process.env.OVERDECK_CONVERSATION;
  const ledger = (await import('../../../helpers/spawn-budget.js')).installSpawnLedger();
  return { saved, overdeckHome, ledger };
});
const { ledger } = isolated;

import { __resetAttributedCommitCachesForTests } from '../../../../src/lib/git/attributed-commits.js';
import { __resetCommitLookupCachesForTests } from '../../../../src/lib/overdeck/conversation-change-commits.js';
import { __resetRepoStateForTests } from '../../../../src/lib/overdeck/conversation-change-repo-state.js';
import {
  getConversationChanges,
  resetConversationChangesCachesForTests,
  type ConversationChangesDependencies,
} from '../../../../src/lib/overdeck/conversation-changes.js';
import { __resetRepoRootCacheForTests, type ConversationDiffParseResult } from '../../../../src/lib/overdeck/conversation-diffs.js';
import { resetTurnEvidenceCacheForTests } from '../../../../src/lib/overdeck/conversation-turn-evidence.js';
import { createConversation, listConversations, type LegacyConversation } from '../../../../src/lib/overdeck/conversations.js';
import { closeOverdeckDatabase } from '../../../../src/lib/overdeck/infra.js';

const gitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  OVERDECK_PAN_GIT_OP: '1',
  GIT_AUTHOR_NAME: 'budget', GIT_AUTHOR_EMAIL: 'budget@example.test',
  GIT_COMMITTER_NAME: 'budget', GIT_COMMITTER_EMAIL: 'budget@example.test',
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const POLL_MS = 5_000;
const ROUNDS = 12;

let root: string;
let transcripts: string;
let start: number;
const transcriptOf = new Map<string, string>();

const stubParse = (): ConversationDiffParseResult => ({ messages: [], workLog: [], fileEditsByAssistantId: new Map() });

const deps: ConversationChangesDependencies = {
  resolveSessionFile: async (conv: LegacyConversation) => transcriptOf.get(conv.name) ?? null,
  getCachedMessages: async () => stubParse(),
  peekCachedMessages: () => null,
  listConversations: () => listConversations(),
  now: () => Date.now(),
};

/** A conversation in `cwd` with one trailer commit and a transcript last written 60 s before the fake start. */
function seedConversation(name: string, cwd: string): void {
  const tmuxSession = `conv-${name}`;
  createConversation({ name, tmuxSession, cwd, harness: 'claude-code' });
  writeFileSync(join(cwd, `${name}.txt`), `${name}\n`);
  git(cwd, ['add', `${name}.txt`]);
  git(cwd, ['commit', '--quiet', '-m', `feat: ${name}`, '-m', `Overdeck-Conversation: ${tmuxSession}`]);
  const file = join(transcripts, `${name}.jsonl`);
  writeFileSync(file, '{}\n');
  const written = new Date(start - 60_000);
  utimesSync(file, written, written);
  transcriptOf.set(name, file);
}

async function pollAll(names: readonly string[]): Promise<void> {
  for (const name of names) {
    const result = await getConversationChanges(name, { scope: 'conversation' }, deps);
    expect(result.status).toBe(200);
  }
}

/** Warm-up at t = 0, then a ledger reset, then 12 rounds at t = 5 s … 60 s. Returns the git spawn count. */
async function pollMinute(names: readonly string[]): Promise<number> {
  vi.setSystemTime(start);
  await pollAll(names);
  ledger.reset();
  for (let k = 1; k <= ROUNDS; k += 1) {
    vi.setSystemTime(start + k * POLL_MS);
    await pollAll(names);
  }
  return ledger.count({ programs: ['git'] });
}

function spawnReport(): string {
  return `${ledger.records.length} spawns: ${JSON.stringify(ledger.records)}`;
}

const shared: string[] = [];
const distinct: string[] = [];

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6185-budget-')));
  transcripts = join(root, 'transcripts');
  mkdirSync(transcripts);
  start = Date.now();

  // Test A and B: one repository, five conversations in the primary checkout, five in a linked worktree.
  const repo = join(root, 'repo');
  git(root, ['init', '--quiet', '-b', 'main', repo]);
  git(repo, ['commit', '--quiet', '--allow-empty', '-m', 'root']);
  const wt = join(root, 'wt');
  git(repo, ['worktree', 'add', '--quiet', '-b', 'feature/budget', wt]);
  for (let n = 0; n < 10; n += 1) {
    const name = `budget-${n}`;
    seedConversation(name, n < 5 ? repo : wt);
    shared.push(name);
  }

  // Test C: ten linked worktrees of a second repository, one conversation each.
  const spread = join(root, 'spread');
  git(root, ['init', '--quiet', '-b', 'main', spread]);
  git(spread, ['commit', '--quiet', '--allow-empty', '-m', 'root']);
  for (let n = 0; n < 10; n += 1) {
    const dir = join(root, `spread-wt-${n}`);
    git(spread, ['worktree', 'add', '--quiet', '-b', `feature/budget-${n}`, dir]);
    const name = `spread-${n}`;
    seedConversation(name, dir);
    distinct.push(name);
  }
});

afterAll(() => {
  vi.useRealTimers();
  ledger.restore();
  closeOverdeckDatabase();
  for (const [key, value] of Object.entries(isolated.saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
  rmSync(isolated.overdeckHome, { recursive: true, force: true });
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: start });
  resetConversationChangesCachesForTests();
  __resetRepoStateForTests();
  __resetCommitLookupCachesForTests();
  __resetAttributedCommitCachesForTests();
  __resetRepoRootCacheForTests();
  resetTurnEvidenceCacheForTests();
});

describe('Conversation Changes git budget (PAN-6185 FR-7)', () => {
  it('10 idle conversations, 60 s, under 30 git spawns', async () => {
    const spawns = await pollMinute(shared);
    // Expected after PAN-6185, for two worktree roots (the primary checkout and one linked worktree):
    // - t = 5 … 25 s: warm reads. HEAD is read from disk and the 30 s result cache answers: 0 spawns.
    // - t = 30 s: each result cache entry expires. Per root: 1 `git status --porcelain=v2 --branch`,
    //   so 2 for the two roots. Local shas read the remote state from disk: the repo has no remote, so
    //   they spawn nothing (PAN-6483). The trailer log and commit files are cached; the stub transcript
    //   has no turn windows, so no snapshot listing runs.
    // - t = 60 s: the same 2. The repo root is read from disk with no git process (PAN-6483).
    // - Total: about 4. Before PAN-6185 this loop spawned more than 70.
    expect(spawns, spawnReport()).toBeLessThan(30);
  });

  it('a changed transcript recomputes with one git spawn', async () => {
    const name = shared[0]!;
    // Warm-up at t = 0, then the t = 30 s round that refreshes the status and local-shas reads.
    vi.setSystemTime(start);
    await pollAll([name]);
    vi.setSystemTime(start + 30_000);
    await pollAll([name]);
    vi.setSystemTime(start + 32_000);
    const file = transcriptOf.get(name)!;
    // Append first: the append itself resets the mtime.
    appendFileSync(file, '{}\n');
    const touched = new Date(start + 32_000);
    utimesSync(file, touched, touched);
    ledger.reset();
    const result = await getConversationChanges(name, { scope: 'conversation' }, deps);
    expect(result.status).toBe(200);
    // Only the status read that notBefore forces; the trailer log, commit files and the local shas
    // (inside 60 s, same head and ref stamp) are cached, and no snapshot listing runs. Before PAN-6185 this call spawned 4.
    expect(ledger.count({ programs: ['git'] }), spawnReport()).toBe(1);
  });

  it('10 distinct worktree roots stay within the per-root bound', async () => {
    const spawns = await pollMinute(distinct);
    // Per root: 1 status at t = 30 s and 1 at t = 60 s. Local shas and the repo root are read from
    // disk and spawn nothing (PAN-6483). 2 per root, about 20 for ten roots. Before PAN-6185 this
    // loop spawned more than 360; before PAN-6483, about 70.
    expect(spawns, spawnReport()).toBeLessThanOrEqual(25);
  });
});
