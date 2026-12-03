import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { ChatMessage } from '@overdeck/contracts';

import {
  conversationBusy,
  fileRestoreVerdict,
  findCwdSharers,
  isStale,
  messageEligibility,
  REWIND_REASONS,
  userRowWindow,
} from '../../../../src/lib/conversations/rewind-eligibility.js';
import { formatRewindSnapshotId } from '../../../../src/lib/conversations/rewind-snapshots.js';

const T0 = Date.UTC(2026, 11, 2, 12, 0, 0);
const at = (s: number) => new Date(T0 + s * 1000).toISOString();

const rows: ChatMessage[] = [
  { id: 'u1', role: 'user', text: 'first', createdAt: at(1) },
  { id: 'a1', role: 'assistant', text: 'thinking out loud', createdAt: at(2), completedAt: at(2) },
  { id: 'a1b', role: 'assistant', text: 'answer one', createdAt: at(3), completedAt: at(3) },
  { id: 'u2', role: 'user', text: 'second', createdAt: at(4) },
  { id: 'a2', role: 'assistant', text: 'answer two', createdAt: at(5), completedAt: at(5) },
];

const liveConv = { status: 'active' as const, forkStatus: null, origin: 'local' as const, releasedTo: null };

function eligibility(overrides: Partial<Parameters<typeof messageEligibility>[0]> = {}) {
  return messageEligibility({ action: 'rewind', rows, messageId: 'u2', harness: 'claude-code', conv: liveConv, busy: false, ...overrides });
}

const ineligible = (reason: string) => ({ ok: false, code: 'ineligible', reason });

describe('messageEligibility (PAN-5852 D-4)', () => {
  it('allows a rewind to a user row and cuts at that row', () => {
    expect(eligibility()).toEqual({ ok: true, cutIndex: 3 });
  });

  it('allows a fork from a turn anchor and cuts at the next user row, or keeps everything', () => {
    expect(eligibility({ action: 'fork', messageId: 'a1b' })).toEqual({ ok: true, cutIndex: 3 });
    expect(eligibility({ action: 'fork', messageId: 'a2' })).toEqual({ ok: true, cutIndex: null });
  });

  it.each(['rewind', 'fork'] as const)('%s: refuses a harness whose tier is none', (action) => {
    expect(eligibility({ action, harness: 'muse', messageId: action === 'fork' ? 'a2' : 'u2' })).toEqual(ineligible(REWIND_REASONS.tierNone));
  });

  it.each(['rewind', 'fork'] as const)('%s: refuses vault, released, ended and forking conversations', (action) => {
    const messageId = action === 'fork' ? 'a2' : 'u2';
    expect(eligibility({ action, messageId, conv: { ...liveConv, origin: 'vault' } })).toEqual(ineligible(REWIND_REASONS.vault));
    expect(eligibility({ action, messageId, conv: { ...liveConv, releasedTo: 'env-2' } })).toEqual(ineligible(REWIND_REASONS.released));
    expect(eligibility({ action, messageId, conv: { ...liveConv, status: 'ended' } })).toEqual(ineligible(REWIND_REASONS.ended));
    expect(eligibility({ action, messageId, conv: { ...liveConv, forkStatus: 'injecting' } })).toEqual(ineligible(REWIND_REASONS.forking));
  });

  it('refuses a message outside the parse or before the last compaction', () => {
    expect(eligibility({ messageId: 'missing' })).toEqual(ineligible(REWIND_REASONS.notInParse));
    expect(eligibility({ messageId: 'u1', compactBoundaries: [{ id: 'c1', timestamp: at(3.5) }] })).toEqual(ineligible(REWIND_REASONS.notInParse));
    expect(eligibility({ messageId: 'u2', compactBoundaries: [{ id: 'c1', timestamp: at(3.5) }] })).toEqual({ ok: true, cutIndex: 3 });
  });

  it('refuses a rewind to a non-user row', () => {
    expect(eligibility({ messageId: 'a1' })).toEqual(ineligible(REWIND_REASONS.notUser));
  });

  it('refuses a rewind to a synthetic row', () => {
    const seeded: ChatMessage[] = [
      { id: 's1', role: 'user', text: '**Do not take any action.** This is context from a prior conversation fork. Read it', createdAt: at(0) },
      ...rows,
    ];
    expect(eligibility({ rows: seeded, messageId: 's1' })).toEqual(ineligible(REWIND_REASONS.synthetic));
    const slash: ChatMessage[] = [{ id: 'c1', role: 'user', text: '<command-name>/clear</command-name>', createdAt: at(0) }, ...rows];
    expect(eligibility({ rows: slash, messageId: 'c1' })).toEqual(ineligible(REWIND_REASONS.synthetic));
    const local: ChatMessage[] = [{ id: 'l1', role: 'user', text: '/effort high', createdAt: at(0), localCommand: true }, ...rows];
    expect(eligibility({ rows: local, messageId: 'l1' })).toEqual(ineligible(REWIND_REASONS.synthetic));
  });

  it('refuses a fork from a row that is not a turn anchor', () => {
    expect(eligibility({ action: 'fork', messageId: 'a1' })).toEqual(ineligible(REWIND_REASONS.notAnchor));
    expect(eligibility({ action: 'fork', messageId: 'u2' })).toEqual(ineligible(REWIND_REASONS.notAnchor));
  });

  it('refuses a fork from the turn in progress', () => {
    expect(eligibility({ action: 'fork', messageId: 'a2', busy: true })).toEqual(ineligible(REWIND_REASONS.inProgress));
    const streaming = rows.map((row) => (row.id === 'a2' ? { ...row, streaming: true } : row));
    expect(eligibility({ action: 'fork', rows: streaming, messageId: 'a2' })).toEqual(ineligible(REWIND_REASONS.inProgress));
    // An earlier, finished turn can still be forked while the conversation is busy.
    expect(eligibility({ action: 'fork', messageId: 'a1b', busy: true })).toEqual({ ok: true, cutIndex: 3 });
  });

  it('answers busy for a rewind while the conversation is working', () => {
    expect(eligibility({ busy: true })).toEqual({ ok: false, code: 'busy', reason: 'Interrupt the current turn before rewinding.' });
  });
});

describe('isStale (PAN-5852 D-6)', () => {
  it('compares the expected id with the last server row', () => {
    expect(isStale(rows, 'a2')).toBe(false);
    expect(isStale(rows, 'a1b')).toBe(true);
    expect(isStale([], null)).toBe(false);
  });
});

describe('conversationBusy (PAN-5852 D-5)', () => {
  const now = T0 + 60 * 60_000;
  const quiet = { messages: [{ id: 'u', role: 'user' as const, text: 'go', createdAt: at(0) }], workLog: [], compacting: false };

  it('is busy when the transcript is silent for over 4 minutes but the runtime mirror says the turn is running', async () => {
    await expect(conversationBusy({ tmuxSession: 'conv-x' }, quiet, {
      nowMs: now, sessionAlive: async () => true, hasRuntimeSnapshot: () => true, atTurnBoundary: () => false,
    })).resolves.toBe(true);
  });

  it('is not busy with no mirror snapshot and a completed last assistant row', async () => {
    await expect(conversationBusy({ tmuxSession: 'conv-x' }, { messages: rows, workLog: [], compacting: false }, {
      nowMs: T0 + 10_000, sessionAlive: async () => true, hasRuntimeSnapshot: () => false, atTurnBoundary: () => false,
    })).resolves.toBe(false);
  });

  it('is busy when the last row is a recent user prompt in a live session', async () => {
    const recent = { messages: [...rows, { id: 'u3', role: 'user' as const, text: 'third', createdAt: at(6) }], workLog: [], compacting: false };
    await expect(conversationBusy({ tmuxSession: 'conv-x' }, recent, {
      nowMs: T0 + 10_000, sessionAlive: async () => true, hasRuntimeSnapshot: () => false, atTurnBoundary: () => true,
    })).resolves.toBe(true);
  });

  it('is busy while compacting', async () => {
    await expect(conversationBusy({ tmuxSession: 'conv-x' }, { ...quiet, compacting: true }, {
      sessionAlive: async () => false, hasRuntimeSnapshot: () => false, atTurnBoundary: () => true,
    })).resolves.toBe(true);
  });
});

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
}

function tempRepo(): string {
  const dir = tempDir('pan-rewind-elig-');
  git(dir, 'init', '-q');
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

describe('findCwdSharers (PAN-5852 D-14)', () => {
  function conv(name: string, cwd: string, tmuxSession = `conv-${name}`) {
    return { name, cwd, tmuxSession, title: `Title ${name}`, archivedAt: null, origin: 'local' as const, status: 'active' as const };
  }

  it('finds live conversations in the same, a parent or a child directory', async () => {
    const root = tempDir('pan-sharers-');
    const child = join(root, 'sub');
    mkdirSync(child);
    const sharers = await findCwdSharers(root, 'self', {
      listConversations: () => [conv('self', root), conv('same', root), conv('parent', join(root, '..')), conv('child', child), conv('other', tempDir('pan-other-'))],
      sessionAlive: async () => true,
      listAgents: async () => [],
    });
    expect(sharers.map((s) => s.id).sort()).toEqual(['child', 'parent', 'same']);
  });

  it('ignores dead sessions and stopped agents, and finds running agents', async () => {
    const root = tempDir('pan-sharers-');
    const sharers = await findCwdSharers(root, 'self', {
      listConversations: () => [conv('dead', root)],
      sessionAlive: async () => false,
      listAgents: async () => [
        { id: 'agent-pan-1', status: 'stopped', workspace: root, issueId: 'PAN-1' },
        { id: 'agent-pan-2', status: 'running', workspace: root, issueId: 'PAN-2' },
      ],
    });
    expect(sharers).toEqual([{ kind: 'agent', id: 'agent-pan-2', label: 'The PAN-2 agent (agent-pan-2)' }]);
  });
});

describe('fileRestoreVerdict (PAN-5852 D-14)', () => {
  const window = { startMs: T0, endMs: T0 + 10_000 };
  function snapshotFor(repo: string): string {
    return formatRewindSnapshotId(T0 + 5_000, git(repo, 'rev-parse', 'HEAD').slice(0, 12), 'aaaa');
  }
  const clear = { isPrimaryCheckout: async () => false, findSharers: async () => [] };

  it('is unavailable with no snapshot in the row window', async () => {
    const repo = tempRepo();
    const stray = formatRewindSnapshotId(T0 + 50_000, 'abcdef012345', 'aaaa');
    await expect(fileRestoreVerdict({ name: 'c', cwd: repo, tmuxSession: 'conv-c' }, window, { ...clear, listSnapshotIds: async () => [stray] }))
      .resolves.toEqual({ available: false, reason: REWIND_REASONS.noSnapshot });
  });

  it('is unavailable outside a git repository', async () => {
    const plain = tempDir('pan-plain-');
    const id = formatRewindSnapshotId(T0 + 5_000, 'abcdef012345', 'aaaa');
    await expect(fileRestoreVerdict({ name: 'c', cwd: plain, tmuxSession: 'conv-c' }, window, { ...clear, listSnapshotIds: async () => [id] }))
      .resolves.toEqual({ available: false, reason: REWIND_REASONS.notGit });
  });

  it('is unavailable in a primary checkout', async () => {
    const repo = tempRepo();
    await expect(fileRestoreVerdict({ name: 'c', cwd: repo, tmuxSession: 'conv-c' }, window, {
      ...clear, isPrimaryCheckout: async () => true, listSnapshotIds: async () => [snapshotFor(repo)],
    })).resolves.toEqual({ available: false, reason: 'This conversation runs in the project’s primary checkout, which other sessions share.' });
  });

  it('is unavailable when another session shares the directory', async () => {
    const repo = tempRepo();
    await expect(fileRestoreVerdict({ name: 'c', cwd: repo, tmuxSession: 'conv-c' }, window, {
      ...clear,
      findSharers: async () => [{ kind: 'conversation', id: 'x', label: 'Conversation “X”' }],
      listSnapshotIds: async () => [snapshotFor(repo)],
    })).resolves.toEqual({ available: false, reason: 'Conversation “X” also works in this directory.' });
  });

  it('is unavailable while a merge is in progress', async () => {
    const repo = tempRepo();
    writeFileSync(join(repo, '.git', 'MERGE_HEAD'), `${git(repo, 'rev-parse', 'HEAD')}\n`);
    await expect(fileRestoreVerdict({ name: 'c', cwd: repo, tmuxSession: 'conv-c' }, window, { ...clear, listSnapshotIds: async () => [snapshotFor(repo)] }))
      .resolves.toEqual({ available: false, reason: 'A git merge is in progress in this directory.' });
  });

  it('is available, with headMoved only after a commit since the snapshot', async () => {
    const repo = tempRepo();
    const id = snapshotFor(repo);
    const conv = { name: 'c', cwd: repo, tmuxSession: 'conv-c' };
    await expect(fileRestoreVerdict(conv, window, { ...clear, listSnapshotIds: async () => [id] }))
      .resolves.toEqual({ available: true, snapshotId: id, headMoved: false });
    writeFileSync(join(repo, 'b.txt'), 'two\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'next');
    await expect(fileRestoreVerdict(conv, window, { ...clear, listSnapshotIds: async () => [id] }))
      .resolves.toEqual({ available: true, snapshotId: id, headMoved: true });
  });
});

describe('userRowWindow', () => {
  it('starts at the previous user row, or is open for the first one', () => {
    expect(userRowWindow(rows, 3)).toEqual({ startMs: T0 + 1_000, endMs: T0 + 4_000 });
    expect(userRowWindow(rows, 0)).toEqual({ startMs: null, endMs: T0 + 1_000 });
  });
});
