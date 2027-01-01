/**
 * PAN-5812 WI-6: tmuxSessionNameSnapshot runs one `list-sessions` per 5 s
 * window for every caller, stores "no server running" as an empty list, and
 * never stores any other failure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  tmuxExecAsync: vi.fn(),
  resolveHostTool: vi.fn((): string | null => '/usr/bin/tmux'),
  noteHostToolSpawnFailed: vi.fn(),
  census: null as { tmuxAvailable: boolean; stale: boolean; sampledAt: number; sessionNames: Set<string> } | null,
}));
vi.mock('../tmux.js', () => ({ tmuxExecAsync: mocks.tmuxExecAsync }));
vi.mock('../runtime-census.js', () => ({ getRuntimeCensusSnapshot: () => mocks.census }));
vi.mock('../host-tools.js', () => ({
  resolveHostTool: mocks.resolveHostTool,
  noteHostToolSpawnFailed: mocks.noteHostToolSpawnFailed,
}));

import { BOUNDED_TMUX_CHILD } from '../tmux-managed-server.js';
import { __resetTmuxSessionSnapshotForTests, tmuxSessionNameSnapshot } from '../tmux-session-snapshot.js';
import { readTmuxSessions } from '../tmux-sessions.js';

function failure(stderr: string): Error {
  return Object.assign(new Error('Command failed: tmux list-sessions'), { stderr });
}

beforeEach(() => {
  vi.useFakeTimers();
  __resetTmuxSessionSnapshotForTests();
  mocks.tmuxExecAsync.mockReset();
  mocks.tmuxExecAsync.mockResolvedValue({ stdout: 'conv-legacy\nagent-pan-1\n', stderr: '' });
  mocks.resolveHostTool.mockReset();
  mocks.resolveHostTool.mockReturnValue('/usr/bin/tmux');
  mocks.noteHostToolSpawnFailed.mockReset();
  mocks.census = null;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('tmuxSessionNameSnapshot (PAN-5812)', () => {
  it('shares one list-sessions between five concurrent callers and reads again after 5 s (ac1)', async () => {
    const snapshots = await Promise.all(Array.from({ length: 5 }, () => tmuxSessionNameSnapshot()));
    expect(mocks.tmuxExecAsync).toHaveBeenCalledTimes(1);
    expect(mocks.tmuxExecAsync).toHaveBeenCalledWith(['list-sessions', '-F', '#{session_name}'], { encoding: 'utf-8', ...BOUNDED_TMUX_CHILD });
    for (const names of snapshots) expect([...names].sort()).toEqual(['agent-pan-1', 'conv-legacy']);

    await vi.advanceTimersByTimeAsync(4_999);
    await tmuxSessionNameSnapshot();
    expect(mocks.tmuxExecAsync).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2);
    await tmuxSessionNameSnapshot();
    expect(mocks.tmuxExecAsync).toHaveBeenCalledTimes(2);
  });

  it('takes the names of a census of the last 5 s, and asks tmux when it is older, stale or failed (PAN-5972)', async () => {
    const census = { tmuxAvailable: true, stale: false, sampledAt: Date.now(), sessionNames: new Set(['from-census']) };
    mocks.census = census;
    expect(await readTmuxSessions()).toEqual({ available: true, names: new Set(['from-census']) });
    expect(mocks.tmuxExecAsync).not.toHaveBeenCalled();

    for (const unusable of [{ sampledAt: Date.now() - 5_000 }, { stale: true }, { tmuxAvailable: false }]) {
      __resetTmuxSessionSnapshotForTests();
      mocks.tmuxExecAsync.mockClear();
      mocks.census = { ...census, ...unusable };
      expect((await readTmuxSessions()).names).toEqual(new Set(['conv-legacy', 'agent-pan-1']));
      expect(mocks.tmuxExecAsync).toHaveBeenCalledTimes(1);
    }
  });

  it('stores "no server running" as an empty set (ac2)', async () => {
    mocks.tmuxExecAsync.mockRejectedValueOnce(failure('no server running on /tmp/tmux-1000/overdeck\n'));
    expect((await tmuxSessionNameSnapshot()).size).toBe(0);
    expect((await tmuxSessionNameSnapshot()).size).toBe(0);
    expect(mocks.tmuxExecAsync).toHaveBeenCalledTimes(1);
    expect(mocks.noteHostToolSpawnFailed).not.toHaveBeenCalled();
  });

  it('stores "error connecting to" as an empty set', async () => {
    mocks.tmuxExecAsync.mockRejectedValueOnce(failure('error connecting to /tmp/tmux-1000/overdeck (No such file or directory)\n'));
    expect((await tmuxSessionNameSnapshot()).size).toBe(0);
    await tmuxSessionNameSnapshot();
    expect(mocks.tmuxExecAsync).toHaveBeenCalledTimes(1);
  });

  it('never stores any other failure (ac2)', async () => {
    const error = failure('protocol version mismatch');
    mocks.tmuxExecAsync.mockRejectedValueOnce(error);
    expect((await tmuxSessionNameSnapshot()).size).toBe(0);
    expect(mocks.noteHostToolSpawnFailed).toHaveBeenCalledWith('tmux', error);

    const names = await tmuxSessionNameSnapshot();
    expect(mocks.tmuxExecAsync).toHaveBeenCalledTimes(2);
    expect(names.has('conv-legacy')).toBe(true);
  });

  it('marks only a failure that is not stored as failed (PAN-8358)', async () => {
    mocks.tmuxExecAsync.mockRejectedValueOnce(failure('protocol version mismatch'));
    expect((await readTmuxSessions()).failed).toBe(true);
    mocks.tmuxExecAsync.mockRejectedValueOnce(failure('no server running on /tmp/tmux-1000/overdeck\n'));
    expect((await readTmuxSessions()).failed).toBeUndefined();

    __resetTmuxSessionSnapshotForTests();
    expect((await readTmuxSessions()).failed).toBeUndefined();
    mocks.resolveHostTool.mockReturnValue(null);
    expect((await readTmuxSessions()).failed).toBeUndefined();
  });

  it('returns an empty set without spawning when tmux is not installed (ac3)', async () => {
    mocks.resolveHostTool.mockReturnValue(null);
    expect((await tmuxSessionNameSnapshot()).size).toBe(0);
    expect(mocks.tmuxExecAsync).not.toHaveBeenCalled();
  });

  it('tells "no answer" from "no session" (PAN-5972)', async () => {
    mocks.resolveHostTool.mockReturnValueOnce(null);
    expect((await readTmuxSessions()).available).toBe(false);
    mocks.tmuxExecAsync.mockRejectedValueOnce(failure('protocol version mismatch'));
    expect((await readTmuxSessions()).available).toBe(false);
    mocks.tmuxExecAsync.mockResolvedValueOnce({ stdout: '', stderr: '' });
    expect(await readTmuxSessions()).toEqual({ available: true, names: new Set() });

    __resetTmuxSessionSnapshotForTests();
    mocks.tmuxExecAsync.mockRejectedValueOnce(failure('no server running on /tmp/tmux-1000/overdeck\n'));
    expect((await readTmuxSessions()).available).toBe(false);
  });
});
