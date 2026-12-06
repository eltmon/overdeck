/**
 * PAN-5852 FR-6 — a dashboard-sent message captures one rewind snapshot of the
 * conversation's cwd before delivery, and a capture that hangs never blocks delivery.
 * PAN-6022 FR-1 — in a primary checkout, where rewind skips, it captures one tb-
 * turn begin snapshot instead; a worktree's rw- snapshot is noted as the turn begin.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EnsureMainResult } from '../../agents/input-target.js';

const captureMode = vi.hoisted(() => ({ hang: false, primary: false }));
vi.mock('../../projects/primary-checkout.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../projects/primary-checkout.js')>();
  return {
    ...actual,
    findPrimaryCheckout: async (path: string) => (captureMode.primary ? { projectKey: 'proj', repoName: null, root: path } : null),
  };
});
vi.mock('../../conversations/turn-snapshots.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../conversations/turn-snapshots.js')>();
  return { ...actual, noteTurnBegin: vi.fn(actual.noteTurnBegin) };
});
vi.mock('../../checkpoint/checkpoint-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../checkpoint/checkpoint-manager.js')>();
  return {
    ...actual,
    captureCheckpoint: (cwd: string, agentId: string, turnId: string) =>
      captureMode.hang ? Effect.never : actual.captureCheckpoint(cwd, agentId, turnId),
  };
});
vi.mock('../../agents.js', () => ({
  deliverAgentMessage: vi.fn(async () => ({ ok: true, path: 'herdr' })),
  injectPiConversationMemory: vi.fn(async (_ctx: unknown, message: string) => message),
}));
vi.mock('../../../dashboard/server/http-helpers.js', () => ({
  jsonResponse: vi.fn((body: unknown, options?: number | { status?: number }) => {
    const status = typeof options === 'number' ? options : options?.status ?? 200;
    return { status, body };
  }),
}));

const SESSION = 'conv-rewind-snap';
let testHome: string;
let repo: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
}

function snapshotRefs(): string[] {
  return git(repo, 'for-each-ref', '--format=%(refname)', `refs/pan/turn/${SESSION}/`).split('\n').filter(Boolean);
}

beforeEach(async () => {
  testHome = mkdtempSync(join(tmpdir(), 'pan-conv-rewind-snap-home-'));
  process.env.OVERDECK_HOME = testHome;
  repo = mkdtempSync(join(tmpdir(), 'pan-conv-rewind-snap-repo-'));
  git(repo, 'init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  captureMode.hang = false;
  captureMode.primary = false;
  const { resetTurnSnapshotState, noteTurnBegin } = await import('../../conversations/turn-snapshots.js');
  resetTurnSnapshotState();
  vi.mocked(noteTurnBegin).mockClear();
  const { resetRewindSnapshotTargetCache } = await import('../../conversations/rewind-snapshots.js');
  resetRewindSnapshotTargetCache();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  vi.useRealTimers();
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  rmSync(testHome, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const refName = (ref: string) => ref.slice(ref.lastIndexOf('/') + 1);

async function send(deliver: () => Promise<{ ok: true; path: 'herdr' }>) {
  const { createConversation, getConversationByName } = await import('../conversations.js');
  const { handleConversationMessage } = await import('../conversation-message.js');
  if (!getConversationByName('snap-conv')) createConversation({
    name: 'snap-conv',
    tmuxSession: SESSION,
    cwd: repo,
    harness: 'claude-code',
    status: 'active',
    titleSource: 'manual',
    title: 'Manual',
  });
  return (await handleConversationMessage('snap-conv', { message: 'hello there' }, {
    resolveSessionFile: async () => null,
    generateAiTitle: async () => {},
    conversationPendingPermission: async () => null,
    ensureMainInputTarget: async (): Promise<EnsureMainResult> => ({ ok: true, inputTarget: 'main' }),
    deliverAgentMessage: vi.fn(deliver),
  })) as unknown as { status: number; body: Record<string, unknown> };
}

describe('dashboard send captures a rewind snapshot (PAN-5852 FR-6)', () => {
  it('creates exactly one rw-* ref before the message is delivered', async () => {
    let refsAtDelivery: string[] = [];
    const response = await send(async () => {
      refsAtDelivery = snapshotRefs();
      return { ok: true, path: 'herdr' };
    });
    expect(response.status).toBe(200);
    expect(refsAtDelivery).toHaveLength(1);
    expect(refsAtDelivery[0]).toMatch(new RegExp(`^refs/pan/turn/${SESSION}/rw-\\d+-${git(repo, 'rev-parse', 'HEAD').slice(0, 12)}-[0-9a-z]{4}$`));
    expect(refsAtDelivery.filter((ref) => refName(ref).startsWith('tb-'))).toEqual([]);
    // PAN-6022: the rw- snapshot is the turn's begin snapshot.
    const { noteTurnBegin } = await import('../../conversations/turn-snapshots.js');
    const { parseRewindSnapshotId } = await import('../../conversations/rewind-snapshots.js');
    expect(noteTurnBegin).toHaveBeenCalledTimes(1);
    expect(noteTurnBegin).toHaveBeenCalledWith(SESSION, parseRewindSnapshotId(refName(refsAtDelivery[0]!))!.capturedAtMs);
  });

  it('still delivers after 5 s when the capture never resolves', async () => {
    captureMode.hang = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const deliver = vi.fn(async () => ({ ok: true as const, path: 'herdr' as const }));
    let done = false;
    const pending = send(deliver).then((response) => { done = true; return response; });
    // Real git and fs work happens before the budget timer starts, so yield to real I/O between steps.
    for (let step = 0; step < 2_000 && !done; step += 1) {
      await vi.advanceTimersByTimeAsync(100);
      await new Promise((resolve) => setImmediate(resolve));
    }
    const response = await pending;
    expect(response.status).toBe(200);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(snapshotRefs()).toEqual([]);
  });
});

describe('dashboard send in a primary checkout captures a turn begin snapshot (PAN-6022 FR-1)', () => {
  it('creates exactly one tb-* ref and no rw-* ref before the message is delivered', async () => {
    captureMode.primary = true;
    let refsAtDelivery: string[] = [];
    const response = await send(async () => {
      refsAtDelivery = snapshotRefs();
      return { ok: true, path: 'herdr' };
    });
    expect(response.status).toBe(200);
    expect(refsAtDelivery).toHaveLength(1);
    expect(refsAtDelivery[0]).toMatch(new RegExp(`^refs/pan/turn/${SESSION}/tb-\\d+-[0-9a-z]{4}$`));
    const { noteTurnBegin } = await import('../../conversations/turn-snapshots.js');
    expect(noteTurnBegin).not.toHaveBeenCalled();
  });

  it('still delivers exactly once after 5 s when the begin capture never resolves', async () => {
    captureMode.primary = true;
    captureMode.hang = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const deliver = vi.fn(async () => ({ ok: true as const, path: 'herdr' as const }));
    let done = false;
    const pending = send(deliver).then((response) => { done = true; return response; });
    // Real fs work happens before the budget timer starts, so yield to real I/O between steps.
    for (let step = 0; step < 2_000 && !done; step += 1) {
      await vi.advanceTimersByTimeAsync(100);
      await new Promise((resolve) => setImmediate(resolve));
    }
    const response = await pending;
    expect(response.status).toBe(200);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(snapshotRefs()).toEqual([]);
  });
});
