/**
 * PAN-6022 WI-1: turn snapshots (tb-/te- refs) for change attribution.
 *
 * Fixture git calls run isolated from the session running the tests.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawned = vi.hoisted(() => ({ git: 0 }));
function countingChildProcess(actual: typeof import('node:child_process')) {
  const custom = Symbol.for('nodejs.util.promisify.custom');
  const original = actual.execFile as unknown as ((...a: unknown[]) => unknown) & Record<symbol, (...a: unknown[]) => unknown>;
  const execFile = ((...args: unknown[]) => {
    if (args[0] === 'git') spawned.git += 1;
    return original(...args);
  }) as unknown as Record<symbol, unknown>;
  // promisify(execFile) resolves to { stdout, stderr } only through Node's custom promisify; keep it and count there too.
  execFile[custom] = (...args: unknown[]) => {
    if (args[0] === 'git') spawned.git += 1;
    return original[custom]!(...args);
  };
  return { ...actual, execFile: execFile as unknown as typeof actual.execFile };
}
vi.mock('node:child_process', async (importOriginal) => countingChildProcess(await importOriginal<typeof import('node:child_process')>()));
vi.mock('child_process', async (importOriginal) => countingChildProcess(await importOriginal<typeof import('node:child_process')>()));

const toplevelDelay = vi.hoisted(() => ({ turns: 0 }));
vi.mock('../../../../src/lib/git/folder-git.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/git/folder-git.js')>();
  return {
    ...actual,
    findFolderToplevel: async (dir: string) => {
      for (let turn = 0; turn < toplevelDelay.turns; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      return actual.findFolderToplevel(dir);
    },
  };
});

import { formatRewindSnapshotId, parseRewindSnapshotId } from '../../../../src/lib/conversations/rewind-snapshots.js';
import {
  captureTurnSnapshot,
  deleteTurnSnapshots,
  formatTurnSnapshotId,
  handleConversationActivityForSnapshots,
  listTurnSnapshots,
  noteTurnBegin,
  parseTurnSnapshotId,
  pendingTurnEnd,
  pruneTurnSnapshots,
  resetTurnSnapshotState,
  TURN_BEGIN_DEDUP_MS,
  TURN_END_COOLDOWN_MS,
  TURN_SNAPSHOT_KEEP,
  turnSnapshotGeneration,
} from '../../../../src/lib/conversations/turn-snapshots.js';
import { eventually } from '../../../helpers/eventually.js';

const fixtureEnv: NodeJS.ProcessEnv = (() => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':'),
    OVERDECK_PAN_GIT_OP: '1',
    GIT_AUTHOR_NAME: 'turns', GIT_AUTHOR_EMAIL: 'turns@example.test',
    GIT_COMMITTER_NAME: 'turns', GIT_COMMITTER_EMAIL: 'turns@example.test',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
  };
  delete env.OVERDECK_AGENT_ID;
  delete env.OVERDECK_CONVERSATION;
  return env;
})();

const SESSION = 'conv-x';
let dirs: string[] = [];

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync('git', args, { cwd, env: fixtureEnv, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A repo with no linked worktrees: stands in for a project's primary checkout. */
function tempRepo(): string {
  const dir = tempDir('pan-turn-snap-');
  git(dir, ['init', '-q']);
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

function snapshotIds(cwd: string): string[] {
  return git(cwd, ['for-each-ref', '--format=%(refname:strip=4)', `refs/pan/turn/${SESSION}/`]).split('\n').filter(Boolean);
}

const conv = (cwd: string) => ({ tmuxSession: SESSION, cwd });

beforeEach(() => {
  resetTurnSnapshotState();
  spawned.git = 0;
  toplevelDelay.turns = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

describe('turn snapshot ids (PAN-6022 D-2)', () => {
  it('formats and parses tb- and te- ids', () => {
    expect(formatTurnSnapshotId('begin', 1_764_000_000_000, 'a1b2')).toBe('tb-1764000000000-a1b2');
    expect(formatTurnSnapshotId('end', 5, 'zz09')).toBe('te-5-zz09');
    expect(parseTurnSnapshotId('tb-1764000000000-a1b2')).toEqual({ kind: 'begin', capturedAtMs: 1_764_000_000_000 });
    expect(parseTurnSnapshotId('te-5-zz09')).toEqual({ kind: 'end', capturedAtMs: 5 });
  });

  it('reads a non-safety rw- id as a begin and rejects safety and foreign ids', () => {
    expect(parseTurnSnapshotId(formatRewindSnapshotId(42, 'abcdef012345', 'aaaa'))).toEqual({ kind: 'begin', capturedAtMs: 42 });
    expect(parseTurnSnapshotId(formatRewindSnapshotId(42, 'abcdef012345', 'aaaa', true))).toBeNull();
    expect(parseTurnSnapshotId('turn-12')).toBeNull();
    expect(parseTurnSnapshotId('tx-1-aaaa')).toBeNull();
    expect(parseTurnSnapshotId('tb-1-aaaaa')).toBeNull();
  });

  it('is invisible to rewind: parseRewindSnapshotId returns null for tb-/te- ids', () => {
    expect(parseRewindSnapshotId('tb-1764000000000-a1b2')).toBeNull();
    expect(parseRewindSnapshotId('te-1764000000000-a1b2')).toBeNull();
  });
});

describe('captureTurnSnapshot (PAN-6022 FR-1, FR-3)', () => {
  it('writes a tb- ref in a repo with no linked worktrees and returns its id', async () => {
    const repo = tempRepo();
    const id = await captureTurnSnapshot(conv(repo), 'begin');
    expect(id).toMatch(/^tb-\d+-[0-9a-z]{4}$/);
    expect(git(repo, ['for-each-ref', '--format=%(refname)', `refs/pan/turn/${SESSION}/`])).toBe(`refs/pan/turn/${SESSION}/${id}`);
    expect(turnSnapshotGeneration(SESSION)).toBe(1);
  });

  it('returns null and spawns no git process for a non-git folder', async () => {
    const plain = tempDir('pan-turn-plain-');
    await expect(captureTurnSnapshot(conv(plain), 'begin')).resolves.toBeNull();
    await expect(captureTurnSnapshot(conv(plain), 'end')).resolves.toBeNull();
    expect(spawned.git).toBe(0);
    expect(turnSnapshotGeneration(SESSION)).toBe(0);
  });

  it('skips a directory under a broken parent .git lacking HEAD with 0 git spawns (PAN-6483)', async () => {
    const parent = tempDir('pan-turn-broken-');
    mkdirSync(join(parent, '.git', 'info'), { recursive: true });
    const child = join(parent, 'child-play-i1');
    mkdirSync(child);
    await expect(captureTurnSnapshot(conv(child), 'end')).resolves.toBeNull();
    await expect(listTurnSnapshots(child, SESSION)).resolves.toEqual([]);
    expect(spawned.git).toBe(0);
    expect(turnSnapshotGeneration(SESSION)).toBe(0);
  });

  it('skips a begin when one was taken within skipIfBeganWithinMs', async () => {
    const repo = tempRepo();
    const capture = vi.fn(() => Effect.void);
    noteTurnBegin(SESSION, Date.now());
    expect(turnSnapshotGeneration(SESSION)).toBe(1);
    await expect(captureTurnSnapshot(conv(repo), 'begin', { skipIfBeganWithinMs: TURN_BEGIN_DEDUP_MS }, { captureCheckpoint: capture })).resolves.toBeNull();
    expect(capture).not.toHaveBeenCalled();
    const later = Date.now() + TURN_BEGIN_DEDUP_MS;
    await expect(captureTurnSnapshot(conv(repo), 'begin', { skipIfBeganWithinMs: TURN_BEGIN_DEDUP_MS }, { captureCheckpoint: capture, now: () => later })).resolves.toMatch(/^tb-/);
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent end captures into one te- ref and cools down for 2 s', async () => {
    const repo = tempRepo();
    vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
    const first = captureTurnSnapshot(conv(repo), 'end');
    const second = captureTurnSnapshot(conv(repo), 'end');
    expect(pendingTurnEnd(SESSION)).not.toBeNull();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toMatch(/^te-1800000000000-[0-9a-z]{4}$/);
    expect(b).toBe(a);
    expect(snapshotIds(repo)).toEqual([a]);
    expect(pendingTurnEnd(SESSION)).toBeNull();

    vi.setSystemTime(1_800_000_000_000 + TURN_END_COOLDOWN_MS - 1);
    await expect(captureTurnSnapshot(conv(repo), 'end')).resolves.toBeNull();
    expect(snapshotIds(repo)).toHaveLength(1);

    vi.setSystemTime(1_800_000_000_000 + TURN_END_COOLDOWN_MS);
    await expect(captureTurnSnapshot(conv(repo), 'end')).resolves.toMatch(/^te-/);
    expect(snapshotIds(repo)).toHaveLength(2);
  });

  it('resolves null once the budget runs out on a capture that never settles', async () => {
    const repo = tempRepo();
    toplevelDelay.turns = 10_000;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const startedAt = Date.now();
    let settledAt: number | null = null;
    const pending = captureTurnSnapshot(conv(repo), 'begin', { budgetMs: 3_000 }, { captureCheckpoint: () => Effect.never })
      .then((value) => { settledAt = Date.now(); return value; });
    // The git top level is found with real fs I/O before the budget timer starts, so drive the clock until the capture settles.
    await eventually(() => expect(settledAt).not.toBeNull(), { intervalMs: 3_000 });
    await expect(pending).resolves.toBeNull();
    expect(settledAt! - startedAt).toBeGreaterThanOrEqual(3_000);
    expect(warn.mock.calls.map(([line]) => String(line))).toEqual([expect.stringContaining('skipped: it took longer than 3000 ms')]);
    warn.mockRestore();
    expect(turnSnapshotGeneration(SESSION)).toBe(0);
  });

  it('returns null without throwing when the capture fails', async () => {
    const repo = tempRepo();
    await expect(captureTurnSnapshot(conv(repo), 'end', {}, { captureCheckpoint: () => Effect.fail(new Error('boom')) })).resolves.toBeNull();
    expect(pendingTurnEnd(SESSION)).toBeNull();
  });
});

describe('listTurnSnapshots, pruneTurnSnapshots and deleteTurnSnapshots (PAN-6022 FR-4)', () => {
  function seedRefs(repo: string): { rw: string[] } {
    const head = git(repo, ['rev-parse', 'HEAD']);
    const lines: string[] = [];
    for (let i = 1; i <= TURN_SNAPSHOT_KEEP + 1; i += 1) {
      lines.push(`create refs/pan/turn/${SESSION}/${formatTurnSnapshotId(i % 2 === 0 ? 'begin' : 'end', i * 1000, 'aaaa')} ${head}`);
    }
    const rw = [
      formatRewindSnapshotId(1, head.slice(0, 12), 'bbbb'),
      formatRewindSnapshotId(2, head.slice(0, 12), 'cccc'),
      formatRewindSnapshotId(3, head.slice(0, 12), 'dddd', true),
    ];
    for (const id of rw) lines.push(`create refs/pan/turn/${SESSION}/${id} ${head}`);
    git(repo, ['update-ref', '--stdin'], `${lines.join('\n')}\n`);
    return { rw };
  }

  it('lists tb-, te- and non-safety rw- snapshots sorted by capture time', async () => {
    const repo = tempRepo();
    const head = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['update-ref', '--stdin'], [
      `create refs/pan/turn/${SESSION}/te-30-aaaa ${head}`,
      `create refs/pan/turn/${SESSION}/tb-10-aaaa ${head}`,
      `create refs/pan/turn/${SESSION}/${formatRewindSnapshotId(20, head.slice(0, 12), 'bbbb')} ${head}`,
      `create refs/pan/turn/${SESSION}/${formatRewindSnapshotId(25, head.slice(0, 12), 'cccc', true)} ${head}`,
      `create refs/pan/turn/conv-other/tb-15-aaaa ${head}`,
      '',
    ].join('\n'));
    const list = await listTurnSnapshots(repo, SESSION);
    expect(list.map((s) => [s.kind, s.capturedAtMs])).toEqual([['begin', 10], ['begin', 20], ['end', 30]]);
    expect(list.every((s) => s.sha === head)).toBe(true);
  });

  it('prune keeps the newest 400 tb-/te- refs and every rw- ref; delete removes only tb-/te-', async () => {
    const repo = tempRepo();
    const { rw } = seedRefs(repo);
    await pruneTurnSnapshots(repo, SESSION);
    const afterPrune = snapshotIds(repo);
    const turns = afterPrune.filter((id) => /^t[be]-/.test(id)).map((id) => parseTurnSnapshotId(id)!.capturedAtMs).sort((a, b) => a - b);
    expect(turns).toHaveLength(TURN_SNAPSHOT_KEEP);
    expect(turns[0]).toBe(2_000);
    expect(afterPrune.filter((id) => id.startsWith('rw-')).sort()).toEqual([...rw].sort());

    await deleteTurnSnapshots(repo, SESSION);
    expect(snapshotIds(repo).sort()).toEqual([...rw].sort());
  });

  it('prune and delete bump the generation only when they delete a ref (PAN-6185)', async () => {
    const repo = tempRepo();
    seedRefs(repo);
    const start = turnSnapshotGeneration(SESSION);
    await pruneTurnSnapshots(repo, SESSION);
    const afterPrune = turnSnapshotGeneration(SESSION);
    expect(afterPrune).toBeGreaterThan(start);

    await pruneTurnSnapshots(repo, SESSION);
    expect(turnSnapshotGeneration(SESSION)).toBe(afterPrune);

    await deleteTurnSnapshots(repo, SESSION);
    expect(turnSnapshotGeneration(SESSION)).toBeGreaterThan(afterPrune);
  });

  it('is a no-op in a non-git folder', async () => {
    const plain = tempDir('pan-turn-plain-');
    await expect(listTurnSnapshots(plain, SESSION)).resolves.toEqual([]);
    await expect(pruneTurnSnapshots(plain, SESSION)).resolves.toBeUndefined();
    await expect(deleteTurnSnapshots(plain, SESSION)).resolves.toBeUndefined();
    expect(spawned.git).toBe(0);
  });
});

describe('handleConversationActivityForSnapshots (PAN-6022 FR-3)', () => {
  const row = { tmuxSession: 'conv-x', cwd: '/repo' };

  function deps(lookup: (s: string) => typeof row | null = () => row) {
    const capture = vi.fn(async () => 'te-1-aaaa' as string | null);
    const prune = vi.fn(async () => undefined);
    return { lookupConversation: vi.fn(lookup), capture: capture as unknown as typeof captureTurnSnapshot, prune: prune as unknown as typeof pruneTurnSnapshots, captureMock: capture, pruneMock: prune };
  }

  it('captures one end snapshot for an idle conversation, then prunes', async () => {
    const d = deps();
    handleConversationActivityForSnapshots({ type: 'agent.activity_changed', payload: { agentId: 'conv-x', activity: 'idle' } }, d);
    await vi.waitFor(() => expect(d.pruneMock).toHaveBeenCalledWith('/repo', 'conv-x'));
    expect(d.lookupConversation).toHaveBeenCalledWith('conv-x');
    expect(d.captureMock).toHaveBeenCalledTimes(1);
    expect(d.captureMock).toHaveBeenCalledWith(row, 'end');
  });

  it('does nothing for working activity, non-conversation agents, other events or unknown sessions', async () => {
    const d = deps();
    handleConversationActivityForSnapshots({ type: 'agent.activity_changed', payload: { agentId: 'conv-x', activity: 'working' } }, d);
    handleConversationActivityForSnapshots({ type: 'agent.activity_changed', payload: { agentId: 'agent-pan-1', activity: 'idle' } }, d);
    handleConversationActivityForSnapshots({ type: 'agent.state_changed', payload: { agentId: 'conv-x', activity: 'idle' } }, d);
    const unknown = deps(() => null);
    handleConversationActivityForSnapshots({ type: 'agent.activity_changed', payload: { agentId: 'conv-y', activity: 'idle' } }, unknown);
    await new Promise((resolve) => setImmediate(resolve));
    expect(d.captureMock).not.toHaveBeenCalled();
    expect(d.lookupConversation).not.toHaveBeenCalled();
    expect(unknown.lookupConversation).toHaveBeenCalledWith('conv-y');
    expect(unknown.captureMock).not.toHaveBeenCalled();
  });

  it('does not prune when the capture took no snapshot', async () => {
    const d = deps();
    d.captureMock.mockResolvedValueOnce(null);
    handleConversationActivityForSnapshots({ type: 'agent.activity_changed', payload: { agentId: 'conv-x', activity: 'idle' } }, d);
    await new Promise((resolve) => setImmediate(resolve));
    expect(d.captureMock).toHaveBeenCalledTimes(1);
    expect(d.pruneMock).not.toHaveBeenCalled();
  });
});
