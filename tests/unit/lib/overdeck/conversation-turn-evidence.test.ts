/** PAN-6022 WI-6: strict, cwd-scoped git evidence for conversation turns. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { WorkLogEntry } from '@overdeck/contracts';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawned = vi.hoisted(() => ({ git: 0 }));
function countingChildProcess(actual: typeof import('node:child_process')) {
  const custom = Symbol.for('nodejs.util.promisify.custom');
  const original = actual.execFile as unknown as ((...args: unknown[]) => unknown) & Record<symbol, (...args: unknown[]) => unknown>;
  const execFile = ((...args: unknown[]) => {
    if (args[0] === 'git') spawned.git += 1;
    return original(...args);
  }) as unknown as Record<symbol, unknown>;
  execFile[custom] = (...args: unknown[]) => {
    if (args[0] === 'git') spawned.git += 1;
    return original[custom]!(...args);
  };
  return { ...actual, execFile: execFile as unknown as typeof actual.execFile };
}
vi.mock('node:child_process', async (importOriginal) => countingChildProcess(await importOriginal<typeof import('node:child_process')>()));
vi.mock('child_process', async (importOriginal) => countingChildProcess(await importOriginal<typeof import('node:child_process')>()));

import {
  conversationTurnEvidence,
  pairTurnSnapshots,
  resetTurnEvidenceCacheForTests,
  turnWindows,
  type TurnWindow,
} from '../../../../src/lib/overdeck/conversation-turn-evidence.js';
import type { ConversationDiffParseResult } from '../../../../src/lib/overdeck/conversation-diffs.js';
import {
  captureTurnSnapshot,
  noteTurnBegin,
  resetTurnSnapshotState,
  type TurnSnapshot,
} from '../../../../src/lib/conversations/turn-snapshots.js';

const fixtureEnv: NodeJS.ProcessEnv = (() => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: (process.env.PATH ?? '').split(':').filter((segment) => !segment.endsWith('/git-guard')).join(':'),
    OVERDECK_PAN_GIT_OP: '1',
    GIT_AUTHOR_NAME: 'turn-evidence', GIT_AUTHOR_EMAIL: 'turn-evidence@example.test',
    GIT_COMMITTER_NAME: 'turn-evidence', GIT_COMMITTER_EMAIL: 'turn-evidence@example.test',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
  };
  delete env.OVERDECK_AGENT_ID;
  delete env.OVERDECK_CONVERSATION;
  return env;
})();

const originalEnv = {
  PATH: process.env.PATH,
  OVERDECK_PAN_GIT_OP: process.env.OVERDECK_PAN_GIT_OP,
  OVERDECK_AGENT_ID: process.env.OVERDECK_AGENT_ID,
  OVERDECK_CONVERSATION: process.env.OVERDECK_CONVERSATION,
  GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME,
  GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL,
  GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME,
  GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL,
  GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
  GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0,
  GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0,
};
Object.assign(process.env, fixtureEnv);
delete process.env.OVERDECK_AGENT_ID;
delete process.env.OVERDECK_CONVERSATION;

let dirs: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: fixtureEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function message(role: 'user' | 'assistant', id: string, createdAtMs: number, completedAtMs?: number) {
  return { role, id, createdAt: iso(createdAtMs), ...(completedAtMs === undefined ? {} : { completedAt: iso(completedAtMs) }) };
}

function work(id: string, createdAtMs: number, label = 'Bash', toolInput: Record<string, unknown> = {}): WorkLogEntry {
  return { id, createdAt: iso(createdAtMs), label, toolTitle: label, tone: 'tool', toolInput };
}

function parse(
  messages: ConversationDiffParseResult['messages'],
  workLog: WorkLogEntry[] = [],
): ConversationDiffParseResult {
  return { messages, workLog, fileEditsByAssistantId: new Map() };
}

function snapshot(id: string, kind: TurnSnapshot['kind'], capturedAtMs: number): TurnSnapshot {
  return { id, kind, capturedAtMs, sha: id.padEnd(40, kind === 'begin' ? 'a' : 'b').slice(0, 40) };
}

beforeEach(() => {
  resetTurnEvidenceCacheForTests();
  resetTurnSnapshotState();
  spawned.git = 0;
});

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

afterAll(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('turnWindows', () => {
  it('uses user-turn grouping and assistant plus work-log activity times', () => {
    const parsed = parse([
      message('assistant', 'a3', 6_000, 6_500),
      message('user', 'u1', 1_000),
      message('assistant', 'a2', 3_000, 3_500),
      message('user', 'u3', 5_000),
      message('assistant', 'a1', 2_000, 2_500),
      message('user', 'u2', 4_000),
    ], [
      work('w1', 1_500),
      work('skipped-turn-work', 4_500),
      work('w3', 5_500),
      { id: 'invalid', createdAt: 'not-a-date', label: 'Bash', tone: 'tool' },
    ]);

    expect(turnWindows(parsed)).toEqual([
      { anchorId: 'a2', assistantIds: ['a1', 'a2'], firstActivityMs: 1_500, lastActivityMs: 3_500 },
      { anchorId: 'a3', assistantIds: ['a3'], firstActivityMs: 5_500, lastActivityMs: 6_500 },
    ]);
  });

  /** The activity bounds as they were before PAN-7161: every turn read every work entry. */
  function referenceBounds(parsed: ConversationDiffParseResult): Array<[string, number, number]> {
    const time = (value: string | undefined) => (value && !Number.isNaN(Date.parse(value)) ? Date.parse(value) : null);
    const sorted = [...parsed.messages].sort((x, y) => (time(x.createdAt) ?? 0) - (time(y.createdAt) ?? 0));
    const bounds: Array<[string, number, number]> = [];
    let start = Number.NEGATIVE_INFINITY;
    let turn: typeof sorted = [];
    const close = (end: number): void => {
      const works = parsed.workLog.map((entry) => time(entry.createdAt)).filter((at): at is number => at !== null && at >= start && at < end);
      const created = turn.map((m) => time(m.createdAt)).filter((at): at is number => at !== null);
      const completed = turn.map((m) => time(m.completedAt)).filter((at): at is number => at !== null);
      if (turn.length > 0 && created.length + works.length > 0) {
        bounds.push([turn.at(-1)!.id, Math.min(...created, ...works), Math.max(...created, ...completed, ...works)]);
      }
      turn = [];
    };
    for (const m of sorted) {
      if (m.role === 'user') { close(time(m.createdAt) ?? 0); start = time(m.createdAt) ?? 0; } else turn.push(m);
    }
    close(Number.POSITIVE_INFINITY);
    return bounds;
  }

  it('gives the bounds of the old code on generated conversations (PAN-7161)', () => {
    // A fixed generator, so a failure repeats. Few distinct times give many ties; some dates are invalid.
    let state = 7161;
    const random = (n: number) => (state = (state * 48_271) % 2_147_483_647) % n;
    const date = () => (random(10) === 0 ? 'not-a-date' : iso(random(20) * 1_000));
    for (let round = 0; round < 300; round++) {
      const parsed = parse(
        Array.from({ length: random(12) }, (_, i) => ({ ...message(random(3) === 0 ? 'user' : 'assistant', `m${i}`, 0), createdAt: date(), completedAt: date() })),
        Array.from({ length: random(12) }, (_, i) => ({ ...work(`w${i}`, 0), createdAt: date() })),
      );
      expect(turnWindows(parsed).map((w) => [w.anchorId, w.firstActivityMs, w.lastActivityMs])).toEqual(referenceBounds(parsed));
    }
  });

  it('parses the date of a work entry once, however many turns there are', () => {
    const turns = 100;
    const works = 500;
    const parsed = parse(
      Array.from({ length: turns * 2 }, (_, i) => message(i % 2 === 0 ? 'user' : 'assistant', `m${i}`, i * 1_000)),
      Array.from({ length: works }, (_, i) => work(`w${i}`, i * 400)),
    );
    turnWindows(parsed);
    const spy = vi.spyOn(Date, 'parse');
    turnWindows(parsed);
    const again = spy.mock.calls.length;
    spy.mockRestore();
    // Only the messages' own dates: the work log is not read again.
    expect(again).toBeLessThanOrEqual(turns * 2 * 2);
  });
});

describe('pairTurnSnapshots', () => {
  const windows: TurnWindow[] = [
    { anchorId: 'a1', assistantIds: ['a1'], firstActivityMs: 20, lastActivityMs: 30 },
    { anchorId: 'a2', assistantIds: ['a2'], firstActivityMs: 60, lastActivityMs: 70 },
  ];

  it('picks the latest valid begin and earliest valid end for each window', () => {
    const snapshots = [
      snapshot('b5', 'begin', 5), snapshot('b15', 'begin', 15),
      snapshot('e35', 'end', 35), snapshot('e50', 'end', 50),
      snapshot('b40', 'begin', 40), snapshot('b55', 'begin', 55),
      snapshot('e75', 'end', 75), snapshot('e90', 'end', 90),
    ];
    expect(pairTurnSnapshots(windows, snapshots).map(({ window, begin, end }) => [window.anchorId, begin.id, end.id])).toEqual([
      ['a1', 'b15', 'e35'],
      ['a2', 'b55', 'e75'],
    ]);
  });

  it('rejects boundaries that cross an adjacent turn and requires both kinds', () => {
    expect(pairTurnSnapshots(windows, [
      snapshot('b15', 'begin', 15),
      snapshot('e65', 'end', 65),
      snapshot('b25', 'begin', 25),
      snapshot('e75', 'end', 75),
    ])).toEqual([]);
    expect(pairTurnSnapshots([windows[0]!], [snapshot('b15', 'begin', 15)])).toEqual([]);
    expect(pairTurnSnapshots([windows[0]!], [snapshot('e35', 'end', 35)])).toEqual([]);
  });
});

describe('conversationTurnEvidence', () => {
  async function fixture() {
    const repo = mkdtempSync(join(tmpdir(), 'pan-turn-evidence-'));
    dirs.push(repo);
    git(repo, ['init', '--quiet', '-b', 'main']);
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src/cli.js'), 'base\n');
    writeFileSync(join(repo, 'outside.txt'), 'outside\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '--quiet', '-m', 'initial']);
    const cwd = join(repo, 'src');
    const tmuxSession = 'conv-evidence';
    const conv = { cwd, tmuxSession };

    await captureTurnSnapshot(conv, 'begin', {}, { now: () => 1_000 });
    writeFileSync(join(repo, 'src/cli.js'), 'base\ninside one\ninside two\n');
    writeFileSync(join(repo, 'outside.txt'), 'outside\nnot mine\n');
    await captureTurnSnapshot(conv, 'end', {}, { now: () => 4_000 });
    await captureTurnSnapshot(conv, 'begin', {}, { now: () => 5_000 });
    await captureTurnSnapshot(conv, 'end', {}, { now: () => 8_000 });

    const parsed = parse([
      message('user', 'u1', 1_100), message('assistant', 'a1', 3_000),
      message('user', 'u2', 5_100), message('assistant', 'a2', 7_000),
    ], [work('bash-own', 2_000, 'Bash', { command: 'printf lines >> src/cli.js' })]);
    return { repoRoot: repo, cwd, tmuxSession, parsed };
  }

  it('returns cwd-scoped lines and anchor ids, and caches changed and empty pairs', async () => {
    const input = { ...(await fixture()), others: [] };
    spawned.git = 0;
    const first = await conversationTurnEvidence(input);
    expect([...first.keys()]).toEqual(['src/cli.js']);
    expect(first.get('src/cli.js')).toEqual({
      turnIds: new Set(['a1']),
      writtenLines: new Set(['inside one', 'inside two']),
      removedLines: new Set(),
      binary: false,
    });
    expect(spawned.git).toBe(2);

    spawned.git = 0;
    expect(await conversationTurnEvidence(input)).toEqual(first);
    // PAN-6185: the snapshot listing is memoized too, so a repeat call spawns nothing.
    expect(spawned.git).toBe(0);
  });

  it('excludes a sibling shell mention, but not Read or an unrelated shell command', async () => {
    const base = await fixture();
    const sibling = (entry: WorkLogEntry) => [{ name: 'sibling', parsed: parse([], [entry]) }];
    const bashMention = work('other-bash', 2_500, 'Bash', { command: 'cat src/cli.js' });
    expect(await conversationTurnEvidence({ ...base, others: sibling(bashMention) })).toEqual(new Map());

    const readMention = work('other-read', 2_500, 'Read', { file_path: 'src/cli.js' });
    expect([...(await conversationTurnEvidence({ ...base, others: sibling(readMention) })).keys()]).toEqual(['src/cli.js']);

    const otherBash = work('other-file', 2_500, 'Bash', { command: 'cat src/other.js' });
    expect([...(await conversationTurnEvidence({ ...base, others: sibling(otherBash) })).keys()]).toEqual(['src/cli.js']);
  });

  it("keeps a path when this conversation's own edit record names it", async () => {
    const base = await fixture();
    base.parsed.workLog.push(work('own-edit', 2_600, 'Edit', {
      file_path: 'cli.js', old_string: 'base', new_string: 'base\ninside one\ninside two',
    }));
    const others = [{
      name: 'sibling',
      parsed: parse([], [work('other-bash', 2_500, 'Bash', { command: 'cat src/cli.js' })]),
    }];
    expect([...(await conversationTurnEvidence({ ...base, others })).keys()]).toEqual(['src/cli.js']);
  });

  describe('snapshot listing memo (PAN-6185)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('lists the refs once while the generation and the transcript are unchanged', async () => {
      const input = { ...(await fixture()), others: [] };
      await conversationTurnEvidence(input);
      spawned.git = 0;
      const second = await conversationTurnEvidence(input);
      expect(spawned.git).toBe(0);
      expect([...second.keys()]).toEqual(['src/cli.js']);
    });

    it('lists again after the snapshot generation changes', async () => {
      const input = { ...(await fixture()), others: [] };
      await conversationTurnEvidence(input);
      noteTurnBegin(input.tmuxSession, 9_000);
      spawned.git = 0;
      await conversationTurnEvidence(input);
      // One for-each-ref; the snapshot-pair diffs are still cached.
      expect(spawned.git).toBe(1);

      await captureTurnSnapshot({ cwd: input.cwd, tmuxSession: input.tmuxSession }, 'end', {}, { now: () => 20_000 });
      spawned.git = 0;
      await conversationTurnEvidence(input);
      expect(spawned.git).toBe(1);
    });

    it('lists again when the parse result gains a new assistant message', async () => {
      const input = { ...(await fixture()), others: [] };
      await conversationTurnEvidence(input);
      const grown = {
        ...input,
        parsed: parse([...input.parsed.messages, message('user', 'u3', 9_000), message('assistant', 'a3', 9_500)], input.parsed.workLog),
      };
      spawned.git = 0;
      await conversationTurnEvidence(grown);
      expect(spawned.git).toBe(1);
    });

    it('lists again once 5 min pass (PAN-6483)', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const input = { ...(await fixture()), others: [] };
      await conversationTurnEvidence(input);
      vi.advanceTimersByTime(299_999);
      spawned.git = 0;
      await conversationTurnEvidence(input);
      expect(spawned.git).toBe(0);
      vi.advanceTimersByTime(1);
      await conversationTurnEvidence(input);
      expect(spawned.git).toBe(1);
    });

    it('lists nothing when the transcript has no turn windows', async () => {
      const input = { ...(await fixture()), others: [] };
      spawned.git = 0;
      expect(await conversationTurnEvidence({ ...input, parsed: parse([]) })).toEqual(new Map());
      expect(spawned.git).toBe(0);
    });
  });
});
