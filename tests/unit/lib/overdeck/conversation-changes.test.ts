/**
 * PAN-5288 WI-5: getConversationChanges on the shared workflow fixture
 * (PAN-5287 §6.9) — scopes, totals, the not-a-repository response, the 30 s
 * cache and the totals map — plus the server-side rootId rules.
 *
 * The file gets its own Overdeck home (set before any module loads), and git
 * runs isolated from the session running the tests: the git-guard PATH
 * segments are dropped and the agent/conversation ids deleted, so fixture
 * commits carry only the trailers the fixture writes.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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
  const overdeckHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-5288-changes-home-'));
  process.env.OVERDECK_HOME = overdeckHome;
  process.env.PATH = (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':');
  delete process.env.OVERDECK_AGENT_ID;
  delete process.env.OVERDECK_CONVERSATION;
  return { saved, overdeckHome };
});

import type { ConversationChanges } from '@overdeck/contracts';

import { seedWorkflowFixture, type SeedResult } from '../../../../scripts/dev/seed-workflow-fixture.js';
import {
  __setChangeTotalsForTests,
  getChangeTotals,
  getConversationChanges,
  resetConversationChangesCachesForTests,
  rootIdForConversationRow,
  stampChangeTotals,
  whenChangeTotalsIdle,
  type ConversationChangesDependencies,
} from '../../../../src/lib/overdeck/conversation-changes.js';
import { __resetRepoStateForTests } from '../../../../src/lib/overdeck/conversation-change-repo-state.js';
import { resetTurnEvidenceCacheForTests } from '../../../../src/lib/overdeck/conversation-turn-evidence.js';
import type { ConversationDiffParseResult } from '../../../../src/lib/overdeck/conversation-diffs.js';
import { getCachedMessages, peekCachedMessages } from '../../../../src/lib/overdeck/conversation-reads.js';
import { createConversation, listConversations, type LegacyConversation } from '../../../../src/lib/overdeck/conversations.js';
import { closeOverdeckDatabase } from '../../../../src/lib/overdeck/infra.js';
import { claudeProjectDir, claudeProjectsRoot } from '../../../../src/lib/runtimes/storage/claude-code.js';
import { captureTurnSnapshot, resetTurnSnapshotState } from '../../../../src/lib/conversations/turn-snapshots.js';

let root: string;
let home: string;
let seed: SeedResult;
let clock = 0;

function transcriptPath(conv: LegacyConversation): string | null {
  return conv.claudeSessionId
    ? join(claudeProjectDir(seed.repoPath, claudeProjectsRoot(home)), `${conv.claudeSessionId}.jsonl`)
    : null;
}

function deps(overrides: Partial<ConversationChangesDependencies> = {}): ConversationChangesDependencies {
  return {
    resolveSessionFile: async (conv) => transcriptPath(conv),
    getCachedMessages,
    peekCachedMessages,
    listConversations: () => listConversations(),
    now: () => clock,
    ...overrides,
  };
}

function git(args: string[]): string {
  return execFileSync('git', args, {
    cwd: seed.repoPath,
    env: { ...process.env, OVERDECK_PAN_GIT_OP: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function gitAt(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      OVERDECK_PAN_GIT_OP: '1',
      GIT_AUTHOR_NAME: 'changes', GIT_AUTHOR_EMAIL: 'changes@example.test',
      GIT_COMMITTER_NAME: 'changes', GIT_COMMITTER_EMAIL: 'changes@example.test',
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function body(result: { status: number; body: unknown }): ConversationChanges {
  expect(result.status).toBe(200);
  return result.body as ConversationChanges;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'pan-5288-changes-'));
  home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const now = new Date();
  now.setHours(15, 0, 0, 0);
  seed = await seedWorkflowFixture({ root: join(root, 'fixture'), home, now });
  // Warm fixture-2's parse: other conversations are named only from cached parses.
  const fixture2 = listConversations().find((c) => c.name === 'fixture-2')!;
  await getCachedMessages(transcriptPath(fixture2)!, false);
});

afterAll(() => {
  closeOverdeckDatabase();
  for (const [key, value] of Object.entries(isolated.saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
  rmSync(isolated.overdeckHome, { recursive: true, force: true });
});

beforeEach(() => {
  resetConversationChangesCachesForTests();
  resetTurnEvidenceCacheForTests();
  resetTurnSnapshotState();
  __resetRepoStateForTests();
  clock = Date.now();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('getConversationChanges on the workflow fixture', () => {
  it('lists the tool-output and trailer commits and the shared uncommitted file with line attribution (AC-A)', async () => {
    const changes = body(await getConversationChanges('fixture-1', { scope: 'conversation' }, deps()));

    expect(changes).toMatchObject({
      conversation: 'fixture-1',
      repoRoot: seed.repoPath,
      rootId: 'project:workflow-fixture',
      branch: 'main',
      scope: 'conversation',
    });
    expect(changes.commits.map((c) => [c.sha, c.pushed, c.attribution])).toEqual([
      [seed.shas.trailer, false, 'trailer'],
      [seed.shas.preTrailer, true, 'tool-output'],
    ]);
    expect(changes.uncommitted).toHaveLength(1);
    expect(changes.uncommitted[0]).toMatchObject({
      path: 'docs/shared.md',
      status: 'M',
      additions: 4,
      attribution: 'lines',
      otherLines: 2,
      otherConversations: [{ name: 'fixture-2', title: 'Second fixture conversation' }],
    });
    expect(changes.totals).toEqual({
      files: 2,
      additions: 3 + 1 + 4,
      deletions: 1,
      commitsPushed: 1,
      commitsLocal: 1,
      uncommittedFiles: 1,
    });
    expect(getChangeTotals('fixture-1')?.totals).toEqual({
      files: 2, additions: 8, deletions: 1, uncommittedFiles: 1, commitsLocal: 1,
    });
  });

  it('scope uncommitted returns no commits and totals over the files only', async () => {
    const changes = body(await getConversationChanges('fixture-1', { scope: 'uncommitted' }, deps()));
    expect(changes.scope).toBe('uncommitted');
    expect(changes.commits).toEqual([]);
    expect(changes.uncommitted.map((f) => f.path)).toEqual(['docs/shared.md']);
    expect(changes.totals).toEqual({ files: 1, additions: 4, deletions: 0, commitsPushed: 0, commitsLocal: 0, uncommittedFiles: 1 });
  });

  it("scope main lists today's commits on HEAD and marks this conversation's own", async () => {
    const changes = body(await getConversationChanges('fixture-1', { scope: 'main' }, deps()));
    expect(changes.scope).toBe('main');
    expect(changes.uncommitted).toEqual([]);
    expect(changes.commits.map((c) => [c.sha, c.attribution, c.by?.isThisConversation])).toEqual([
      [seed.shas.trailer, 'trailer', true],
      [seed.shas.preTrailer, 'tool-output', true],
      [seed.shas.initial, 'trailer', false],
    ]);
    expect(changes.commits[0]?.by).toMatchObject({ kind: 'conversation', id: 'fixture-1', title: 'Fixture conversation' });
    expect(changes.commits[1]?.by).toEqual({ kind: 'conversation', id: 'fixture-1', title: 'Fixture conversation', isThisConversation: true });
    expect(changes.commits[2]?.by).toEqual({ kind: 'unattributed', isThisConversation: false });
    expect(changes.totals.commitsLocal).toBe(1);
    expect(changes.totals.commitsPushed).toBe(2);
  });

  it('scope turn filters by the requested turn, accepts the conv-turn- prefix, and defaults to the last turn with changes', async () => {
    const sessionFile = join(root, 'turns.jsonl');
    writeFileSync(sessionFile, '{}\n');
    createConversation({ name: 'turns-conv', tmuxSession: 'conv-turns-conv', cwd: seed.repoPath });
    const short = seed.shas.preTrailer.slice(0, 7);
    const parsed: ConversationDiffParseResult = {
      messages: [
        { role: 'user', id: 'u1', createdAt: '2026-11-14T10:00:00Z' },
        { role: 'assistant', id: 'a1', createdAt: '2026-11-14T10:01:00Z' },
        { role: 'user', id: 'u2', createdAt: '2026-11-14T10:10:00Z' },
        { role: 'assistant', id: 'a2', createdAt: '2026-11-14T10:11:00Z' },
      ],
      workLog: [
        {
          id: 'w1', createdAt: '2026-11-14T10:02:00Z', label: 'Bash', toolTitle: 'Bash', tone: 'tool',
          toolInput: { command: 'git commit -m "feat: add app entry"' }, result: `[main ${short}] feat: add app entry`,
        },
      ],
      fileEditsByAssistantId: new Map([['a2', [{ filePath: join(seed.repoPath, 'docs/shared.md') }]]]),
    };
    const turnDeps = deps({ resolveSessionFile: async () => sessionFile, getCachedMessages: async () => parsed });

    const first = body(await getConversationChanges('turns-conv', { scope: 'turn', turnId: 'conv-turn-a1' }, turnDeps));
    expect(first).toMatchObject({ scope: 'turn', turnId: 'a1' });
    expect(first.commits.map((c) => c.sha)).toEqual([seed.shas.preTrailer]);
    expect(first.uncommitted).toEqual([]);
    expect(first.totals).toMatchObject({ commitsPushed: 1, commitsLocal: 0, uncommittedFiles: 0, files: 1 });

    const last = body(await getConversationChanges('turns-conv', { scope: 'turn' }, turnDeps));
    expect(last.turnId).toBe('a2');
    expect(last.commits).toEqual([]);
    expect(last.uncommitted.map((f) => [f.path, f.turnIds])).toEqual([['docs/shared.md', ['a2']]]);
    expect(last.totals).toMatchObject({ uncommittedFiles: 1, files: 1, commitsPushed: 0 });
  });

  it('returns 404 for an unknown name, 400 for an unknown scope, and an empty 200 outside any repository', async () => {
    expect((await getConversationChanges('does-not-exist', { scope: 'conversation' }, deps())).status).toBe(404);
    const bogus = await getConversationChanges('fixture-1', { scope: 'bogus' as 'conversation' }, deps());
    expect(bogus).toEqual({ status: 400, body: { error: 'Invalid scope' } });

    const outside = join(root, 'not-a-repo');
    mkdirSync(outside, { recursive: true });
    createConversation({ name: 'no-repo', tmuxSession: 'conv-no-repo', cwd: outside });
    const empty = body(await getConversationChanges('no-repo', { scope: 'conversation' }, deps()));
    expect(empty).toMatchObject({ conversation: 'no-repo', repoRoot: outside, branch: null, rootId: null, commits: [], uncommitted: [] });
    expect(empty.totals).toEqual({ files: 0, additions: 0, deletions: 0, commitsPushed: 0, commitsLocal: 0, uncommittedFiles: 0 });
    expect(getChangeTotals('no-repo')?.totals).toEqual({ files: 0, additions: 0, deletions: 0, uncommittedFiles: 0, commitsLocal: 0 });
  });

  // Runs last in this block: it adds a commit to the fixture repository.
  it('serves the cached object within 30 s and recomputes after 31 s or a HEAD change', async () => {
    const first = body(await getConversationChanges('fixture-1', { scope: 'conversation' }, deps()));
    const second = body(await getConversationChanges('fixture-1', { scope: 'conversation' }, deps()));
    expect(second).toBe(first);

    clock += 31_000;
    const third = body(await getConversationChanges('fixture-1', { scope: 'conversation' }, deps()));
    expect(third).not.toBe(first);
    expect(third).toEqual(first);
    expect(body(await getConversationChanges('fixture-1', { scope: 'conversation' }, deps()))).toBe(third);

    git(['commit', '--quiet', '--allow-empty', '-m', 'unrelated']);
    __resetRepoStateForTests();
    const fourth = body(await getConversationChanges('fixture-1', { scope: 'conversation' }, deps()));
    expect(fourth).not.toBe(third);
  });

  it('recomputes inside the TTL when a new turn snapshot supplies git evidence', async () => {
    const repo = join(root, 'snapshot-generation-repo');
    mkdirSync(repo, { recursive: true });
    gitAt(repo, ['init', '--quiet', '-b', 'main']);
    writeFileSync(join(repo, 'shell.txt'), 'base\n');
    gitAt(repo, ['add', 'shell.txt']);
    gitAt(repo, ['commit', '--quiet', '-m', 'base']);

    const name = 'snapshot-generation';
    const tmuxSession = 'conv-snapshot-generation';
    createConversation({ name, tmuxSession, cwd: repo });
    const sessionFile = join(root, 'snapshot-generation.jsonl');
    writeFileSync(sessionFile, '{}\n');
    const parsed: ConversationDiffParseResult = {
      messages: [
        { role: 'user', id: 'u-snapshot', createdAt: new Date(1_100).toISOString() },
        { role: 'assistant', id: 'a-snapshot', createdAt: new Date(3_000).toISOString() },
      ],
      workLog: [],
      fileEditsByAssistantId: new Map(),
    };
    const snapshotDeps = deps({
      resolveSessionFile: async () => sessionFile,
      getCachedMessages: async () => parsed,
    });

    await captureTurnSnapshot({ cwd: repo, tmuxSession }, 'begin', {}, { now: () => 1_000 });
    writeFileSync(join(repo, 'shell.txt'), 'base\nshell line\n');
    const first = body(await getConversationChanges(name, { scope: 'conversation' }, snapshotDeps));
    expect(first.uncommitted).toEqual([]);

    await captureTurnSnapshot({ cwd: repo, tmuxSession }, 'end', {}, { now: () => 4_000 });
    const second = body(await getConversationChanges(name, { scope: 'conversation' }, snapshotDeps));
    expect(second).not.toBe(first);
    expect(second.uncommitted).toMatchObject([{
      path: 'shell.txt', additions: 1, attribution: 'lines', turnIds: ['a-snapshot'], otherLines: 0,
    }]);
  });

  it('waits for an in-flight end snapshot before answering', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const conv = listConversations().find((row) => row.name === 'fixture-1')!;
    const capture = captureTurnSnapshot(
      { cwd: conv.cwd, tmuxSession: conv.tmuxSession },
      'end',
      { budgetMs: 5_000 },
      { now: () => clock, captureCheckpoint: () => Effect.promise(() => gate) },
    );
    const resolveSessionFile = vi.fn(async (row: LegacyConversation) => transcriptPath(row));

    const request = getConversationChanges('fixture-1', { scope: 'conversation' }, deps({ resolveSessionFile }));
    await Promise.resolve();
    expect(resolveSessionFile).not.toHaveBeenCalled();

    release();
    await capture;
    expect(body(await request).conversation).toBe('fixture-1');
    expect(resolveSessionFile).toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe('rootIdForConversationRow', () => {
  const projects = [
    { key: 'proj', config: { path: '/repos/proj' } },
    { key: 'inner', config: { path: '/repos/proj/packages/inner' } },
  ];
  const row = (fields: Partial<Pick<LegacyConversation, 'origin' | 'issueId' | 'workspaceId' | 'cwd'>>) => ({
    origin: 'local' as const, issueId: null, workspaceId: null, cwd: '/elsewhere', ...fields,
  });

  it('applies the A-D10 rules in order', () => {
    expect(rootIdForConversationRow(row({ issueId: 'pan-12', cwd: '/repos/proj' }), projects)).toBe('issue:PAN-12');
    expect(rootIdForConversationRow(row({ workspaceId: 'ws-1', cwd: '/repos/proj' }), projects)).toBeNull();
    expect(rootIdForConversationRow(row({ cwd: '/repos/proj/workspaces/feature-pan-5288/src' }), projects)).toBe('issue:PAN-5288');
    expect(rootIdForConversationRow(row({ cwd: '/repos/proj/workspaces/scratch' }), projects)).toBeNull();
    expect(rootIdForConversationRow(row({ cwd: '/repos/proj/src/lib' }), projects)).toBe('project:proj');
    expect(rootIdForConversationRow(row({ cwd: '/repos/proj/packages/inner/x' }), projects)).toBe('project:inner');
    expect(rootIdForConversationRow(row({ cwd: '/elsewhere' }), projects)).toBeNull();
    expect(rootIdForConversationRow(row({ origin: 'vault', issueId: 'PAN-1' }), projects)).toBeNull();
  });
});

describe('stampChangeTotals', () => {
  const HOUR = 60 * 60_000;
  const iso = (ms: number) => new Date(ms).toISOString();

  /** A compute whose calls stay unresolved until `release()` runs them down. */
  function deferredCompute() {
    const state = { calls: [] as string[], inFlight: 0, maxInFlight: 0 };
    const resolvers: Array<() => void> = [];
    const compute = (name: string) => {
      state.calls.push(name);
      state.inFlight++;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      return new Promise<void>((resolve) => resolvers.push(() => { state.inFlight--; resolve(); }));
    };
    const release = async () => {
      while (resolvers.length > 0) {
        resolvers.shift()!();
        // Let the queue start the next job (no timer waits).
        await new Promise((resolve) => setImmediate(resolve));
      }
      await whenChangeTotalsIdle();
    };
    return { state, compute, release };
  }

  it('stamps a recently active row from the totals map and leaves a row idle for 25 h alone', async () => {
    await getConversationChanges('fixture-1', { scope: 'conversation' }, deps());
    const { state, compute, release } = deferredCompute();
    const rows = [
      { name: 'fixture-1', lastActivityAt: iso(clock - HOUR) },
      { name: 'fixture-2', lastActivityAt: iso(clock - 25 * HOUR) },
    ];

    const stamped = stampChangeTotals(rows, deps(), compute);

    expect(stamped[0]?.changeTotals).toEqual(getChangeTotals('fixture-1')?.totals);
    expect(stamped[1]).not.toHaveProperty('changeTotals');
    expect(state.calls).toEqual([]);
    await release();
  });

  it('queues a missing entry without blocking, then stamps it once the computation settles', async () => {
    const { state, compute, release } = deferredCompute();
    const row = { name: 'fixture-1', lastActivityAt: iso(clock) };

    const first = stampChangeTotals([row], deps(), compute);
    expect(first[0]).not.toHaveProperty('changeTotals');
    expect(state.calls).toEqual(['fixture-1']);
    await release();

    // The default compute runs the real computation.
    stampChangeTotals([row], deps());
    await whenChangeTotalsIdle();
    const next = stampChangeTotals([row], deps());
    expect(next[0]?.changeTotals).toEqual({ files: 2, additions: 8, deletions: 1, uncommittedFiles: 1, commitsLocal: 1 });
  });

  it('never mutates its input rows', async () => {
    await getConversationChanges('fixture-1', { scope: 'conversation' }, deps());
    const rows = [
      { name: 'fixture-1', lastActivityAt: iso(clock) },
      { name: 'fixture-2', lastActivityAt: iso(clock), origin: 'vault' },
    ];
    const copy = structuredClone(rows);
    const { compute, release } = deferredCompute();

    const stamped = stampChangeTotals(rows, deps(), compute);

    expect(rows).toEqual(copy);
    expect(stamped[0]).not.toBe(rows[0]);
    expect(stamped[0]?.changeTotals).toBeDefined();
    expect(stamped[1]).not.toHaveProperty('changeTotals');
    await release();
  });

  it('refreshes long-idle ended, not-live and idle nested rows every 5 min, others every 30 s (PAN-6483)', async () => {
    const base = clock;
    const tenMinAgo = iso(base - 10 * 60_000);
    const rows = [
      { name: 'idle-live', lastActivityAt: tenMinAgo, sessionAlive: true },
      { name: 'idle-dead', lastActivityAt: tenMinAgo, sessionAlive: false },
      { name: 'idle-ended', lastActivityAt: tenMinAgo, endedAt: tenMinAgo },
      { name: 'idle-child', lastActivityAt: tenMinAgo, parentConversationName: 'parent', isWorking: false },
      { name: 'working-lane', lastActivityAt: tenMinAgo, laneKey: 'builder-2', isWorking: true },
      { name: 'recent-ended', lastActivityAt: iso(base - 60_000), endedAt: iso(base - 30_000) },
    ];
    const totals = { files: 1, additions: 1, deletions: 0, uncommittedFiles: 0, commitsLocal: 0 };
    for (const row of rows) __setChangeTotalsForTests(row.name, totals, base);

    const { state, compute, release } = deferredCompute();
    clock = base + 35_000;
    stampChangeTotals(rows, deps(), compute);
    await release();
    expect([...state.calls].sort()).toEqual(['idle-live', 'recent-ended', 'working-lane']);

    state.calls.length = 0;
    clock = base + 300_000;
    stampChangeTotals(rows, deps(), compute);
    await release();
    expect(state.calls).toEqual(expect.arrayContaining(['idle-dead', 'idle-ended', 'idle-child']));
  });

  it('computes at most 20 rows per call with at most 2 running at once', async () => {
    const { state, compute, release } = deferredCompute();
    const rows = Array.from({ length: 30 }, (_, i) => ({ name: `bulk-${i}`, lastActivityAt: iso(clock) }));

    stampChangeTotals(rows, deps(), compute);
    expect(state.calls.length).toBeLessThanOrEqual(2);
    await release();

    expect(state.calls).toHaveLength(20);
    expect(state.maxInFlight).toBeLessThanOrEqual(2);
  });
});

// Runs last in the file: the HEAD test adds a commit to the fixture repository.
describe('getConversationChanges warm path and main batch (PAN-6185)', () => {
  it('answers a warm repeat call within 30 s with an equal body', async () => {
    const first = body(await getConversationChanges('fixture-1', { scope: 'conversation' }, deps()));
    clock += 10_000;
    const second = body(await getConversationChanges('fixture-1', { scope: 'conversation' }, deps()));
    expect(second).toEqual(first);
  });

  it("scope main reads each commit's files as git show --numstat reports them", async () => {
    const changes = body(await getConversationChanges('fixture-1', { scope: 'main' }, deps()));
    for (const sha of [seed.shas.trailer, seed.shas.preTrailer]) {
      const expected = git(['show', '--numstat', '--format=', sha])
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => {
          const [additions = '', deletions = '', path = ''] = line.split('\t');
          return { path, additions: Number(additions), deletions: Number(deletions) };
        });
      const files = changes.commits.find((c) => c.sha === sha)?.files ?? [];
      expect(expected.length).toBeGreaterThan(0);
      expect(files.map(({ path, additions, deletions }) => ({ path, additions, deletions }))).toEqual(expected);
    }
  });

  it('includes a commit that moved HEAD after a cached read, inside the 30 s window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const first = body(await getConversationChanges('fixture-1', { scope: 'conversation' }, deps()));
    git(['commit', '--quiet', '--allow-empty', '-m', 'feat: later fixture commit', '-m', 'Overdeck-Conversation: conv-fixture-1']);
    const newSha = git(['rev-parse', 'HEAD']);
    // The shared repo-state read lives 5 s (Date clock); the result cache lives 30 s (deps clock), untouched here.
    vi.advanceTimersByTime(5_001);
    const after = body(await getConversationChanges('fixture-1', { scope: 'conversation' }, deps()));
    expect(first.commits.map((c) => c.sha)).not.toContain(newSha);
    expect(after.commits.map((c) => c.sha)).toContain(newSha);
  });
});

// Also last: it changes the fixture repository's config and adds a commit.
describe('background totals of an unchanged conversation (PAN-7159)', () => {
  const parse = vi.fn(getCachedMessages);
  const counted = (): ConversationChangesDependencies => deps({ getCachedMessages: parse });
  /** Runs one due background refresh and returns how many computations it took. */
  async function refresh(): Promise<number> {
    clock += 35_000;
    parse.mockClear();
    stampChangeTotals([{ name: 'fixture-1', lastActivityAt: new Date(clock).toISOString() }], counted());
    await whenChangeTotalsIdle();
    return parse.mock.calls.length;
  }
  const session = () => listConversations().find((c) => c.name === 'fixture-1')!;

  it('computes nothing until the transcript or HEAD changes, also with extensions.worktreeConfig on', async () => {
    // Overdeck turns this on when it manages worktrees.
    git(['config', 'extensions.worktreeConfig', 'true']);
    await refresh();
    const totals = getChangeTotals('fixture-1')!.totals;
    expect([await refresh(), await refresh()]).toEqual([0, 0]);
    expect(getChangeTotals('fixture-1')).toEqual({ totals, at: clock });

    const later = new Date(Date.now() + 60_000);
    utimesSync(transcriptPath(session())!, later, later);
    expect([await refresh(), await refresh()]).toEqual([1, 0]);

    git(['commit', '--quiet', '--allow-empty', '-m', 'chore: move HEAD']);
    expect([await refresh(), await refresh()]).toEqual([1, 0]);
  });

  it('tries again after a transcript that could not be read', async () => {
    const later = new Date(Date.now() + 120_000);
    utimesSync(transcriptPath(session())!, later, later);
    parse.mockRejectedValueOnce(new Error('read failed'));
    expect([await refresh(), await refresh(), await refresh()]).toEqual([1, 1, 0]);
  });

  it('keeps newer totals that a request stored during the check', async () => {
    await refresh();
    const newer = { files: 9, additions: 9, deletions: 9, uncommittedFiles: 9, commitsLocal: 9 };
    clock += 35_000;
    stampChangeTotals([{ name: 'fixture-1', lastActivityAt: new Date(clock).toISOString() }], deps({
      getCachedMessages: parse,
      resolveSessionFile: async (conv) => {
        __setChangeTotalsForTests('fixture-1', newer, clock);
        return transcriptPath(conv);
      },
    }));
    await whenChangeTotalsIdle();
    expect(getChangeTotals('fixture-1')?.totals).toEqual(newer);
  });
});
