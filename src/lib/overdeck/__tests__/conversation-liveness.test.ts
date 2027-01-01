import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isHarnessProcessAlive: vi.fn(async () => false),
  listSessionNames: vi.fn(),
  sessionExists: vi.fn(),
  tmuxExecAsync: vi.fn(async () => ({ stdout: '', stderr: '' })),
}));
vi.mock('../../tmux.js', () => ({
  isHarnessProcessAlive: mocks.isHarnessProcessAlive,
  listSessionNames: mocks.listSessionNames,
  sessionExists: mocks.sessionExists,
  tmuxExecAsync: mocks.tmuxExecAsync,
  exactSession: (name: string) => `=${name}`,
}));

import {
  conversationHarnessAlive,
  conversationSessionAlive,
  listLiveConversationSessions,
  waitForConversationSession,
  type ConversationLivenessDeps,
} from '../conversation-liveness.js';
import { resetHostToolsForTests, setHostToolFinderForTests } from '../../host-tools.js';
import { __resetTmuxSessionSnapshotForTests } from '../../tmux-session-snapshot.js';
import type { HerdrLivenessProbe } from '../../terminal-backends/herdr.js';

function herdr(probe: HerdrLivenessProbe, extra: Partial<ConversationLivenessDeps> = {}): ConversationLivenessDeps {
  return {
    backend: 'herdr',
    probeHerdr: vi.fn(async () => probe),
    sessionExists: vi.fn(async () => false),
    listSessionNames: vi.fn(async () => []),
    harnessAlive: vi.fn(async () => false),
    ...extra,
  };
}

beforeEach(() => {
  __resetTmuxSessionSnapshotForTests();
});

afterEach(() => {
  resetHostToolsForTests();
  mocks.tmuxExecAsync.mockClear();
  mocks.isHarnessProcessAlive.mockClear();
  mocks.listSessionNames.mockClear();
  mocks.sessionExists.mockClear();
});

describe('conversationSessionAlive (PAN-3921)', () => {
  it('reads a Herdr alive or indeterminate probe as alive', async () => {
    await expect(conversationSessionAlive('conv-x', herdr({ kind: 'alive', paneId: 'p', state: 'idle' }))).resolves.toBe(true);
    await expect(conversationSessionAlive('conv-x', herdr({ kind: 'indeterminate', reason: 'socket' }))).resolves.toBe(true);
  });

  it('reads a Herdr exited probe as dead', async () => {
    await expect(conversationSessionAlive('conv-x', herdr({ kind: 'exited', paneId: 'p' }))).resolves.toBe(false);
  });

  it('falls back to the legacy tmux session when Herdr reports absent', async () => {
    await expect(conversationSessionAlive('conv-x', herdr({ kind: 'absent' }))).resolves.toBe(false);
    const legacy = herdr({ kind: 'absent' }, { sessionExists: vi.fn(async () => true) });
    await expect(conversationSessionAlive('conv-x', legacy)).resolves.toBe(true);
    expect(legacy.sessionExists).toHaveBeenCalledWith('conv-x');
  });

  it('answers from tmux on a tmux host without probing Herdr when the session exists', async () => {
    const probeHerdr = vi.fn();
    const sessionExists = vi.fn(async () => true);
    await expect(conversationSessionAlive('conv-x', { backend: 'tmux', probeHerdr, sessionExists })).resolves.toBe(true);
    expect(sessionExists).toHaveBeenCalledWith('conv-x');
    expect(probeHerdr).not.toHaveBeenCalled();
  });

  it('on a tmux host, sees a conversation still running in a Herdr pane (rollback safety)', async () => {
    const tmuxHost = (probe: HerdrLivenessProbe): ConversationLivenessDeps => ({
      backend: 'tmux',
      sessionExists: async () => false,
      harnessAlive: async () => false,
      probeHerdr: async () => probe,
    });
    await expect(conversationSessionAlive('conv-x', tmuxHost({ kind: 'alive', paneId: 'p', state: 'idle' }))).resolves.toBe(true);
    await expect(conversationHarnessAlive('conv-x', tmuxHost({ kind: 'alive', paneId: 'p', state: 'idle' }))).resolves.toBe(true);
    // An unreachable Herdr is the normal state of a tmux host, not evidence of life.
    await expect(conversationSessionAlive('conv-x', tmuxHost({ kind: 'indeterminate', reason: 'no socket' }))).resolves.toBe(false);
    await expect(conversationHarnessAlive('conv-x', tmuxHost({ kind: 'exited', paneId: 'p' }))).resolves.toBe(false);
  });
});

describe('conversationHarnessAlive (PAN-3921)', () => {
  it('follows the Herdr probe, and the legacy tmux harness check when Herdr reports absent', async () => {
    await expect(conversationHarnessAlive('conv-x', herdr({ kind: 'alive', paneId: 'p', state: 'working' }))).resolves.toBe(true);
    await expect(conversationHarnessAlive('conv-x', herdr({ kind: 'exited', paneId: 'p' }))).resolves.toBe(false);
    const legacy = herdr({ kind: 'absent' }, { sessionExists: vi.fn(async () => true), harnessAlive: vi.fn(async () => true) });
    await expect(conversationHarnessAlive('conv-x', legacy)).resolves.toBe(true);
  });
});

describe('conversationHarnessAlive on a Herdr host, when the tmux list failed (PAN-8358)', () => {
  const absent = (): ConversationLivenessDeps => ({ backend: 'herdr', probeHerdr: async () => ({ kind: 'absent' }) });
  const failure = (stderr: string): Error => Object.assign(new Error('Command failed: tmux'), { code: 1, stderr });
  const verbs = (): string[] => mocks.tmuxExecAsync.mock.calls.map((call) => (call as unknown as [string[]])[0][0]!);

  beforeEach(() => {
    setHostToolFinderForTests((name) => name);
    mocks.tmuxExecAsync.mockReset();
  });

  afterEach(() => {
    mocks.tmuxExecAsync.mockReset();
    mocks.tmuxExecAsync.mockResolvedValue({ stdout: '', stderr: '' });
    mocks.isHarnessProcessAlive.mockResolvedValue(false);
  });

  it('asks has-session, and checks the harness of a session that exists', async () => {
    mocks.tmuxExecAsync.mockRejectedValueOnce(failure('server exited unexpectedly\n'));
    mocks.tmuxExecAsync.mockResolvedValueOnce({ stdout: '', stderr: '' });
    mocks.isHarnessProcessAlive.mockResolvedValue(true);
    await expect(conversationHarnessAlive('conv-legacy', absent())).resolves.toBe(true);
    expect(verbs()).toEqual(['list-sessions', 'has-session']);
    expect(mocks.isHarnessProcessAlive).toHaveBeenCalledWith('conv-legacy');
  });

  it('reads it as dead when has-session fails as well', async () => {
    mocks.tmuxExecAsync.mockRejectedValue(failure('protocol version mismatch\n'));
    await expect(conversationHarnessAlive('conv-legacy', absent())).resolves.toBe(false);
    expect(verbs()).toEqual(['list-sessions', 'has-session']);
    expect(mocks.isHarnessProcessAlive).not.toHaveBeenCalled();
  });

  it('asks nothing more when the list was read and lacks the name', async () => {
    mocks.tmuxExecAsync.mockResolvedValue({ stdout: 'agent-pan-1\n', stderr: '' });
    await expect(conversationHarnessAlive('conv-legacy', absent())).resolves.toBe(false);
    expect(verbs()).toEqual(['list-sessions']);
  });

  it('asks nothing more when no tmux server runs', async () => {
    mocks.tmuxExecAsync.mockRejectedValue(failure('no server running on /tmp/tmux-1000/overdeck\n'));
    await expect(conversationHarnessAlive('conv-legacy', absent())).resolves.toBe(false);
    expect(verbs()).toEqual(['list-sessions']);
  });
});

describe('listLiveConversationSessions (PAN-3921)', () => {
  it('returns Herdr agents that have not exited plus legacy tmux sessions', async () => {
    const names = await listLiveConversationSessions({
      backend: 'herdr',
      listHerdr: async () => [
        { agentId: 'conv-a', state: 'idle' },
        { agentId: 'conv-b', state: 'exited' },
      ],
      listSessionNames: async () => ['conv-legacy'],
    });
    expect(names && [...names].sort()).toEqual(['conv-a', 'conv-legacy']);
  });

  it('returns null when Herdr does not answer, so no caller reads every conversation as dead', async () => {
    const names = await listLiveConversationSessions({
      backend: 'herdr',
      listHerdr: async () => { throw new Error('socket down'); },
      listSessionNames: async () => ['conv-legacy'],
    });
    expect(names).toBeNull();
  });

  it('returns the tmux session names on a tmux host, plus live conv-* Herdr panes when Herdr answers', async () => {
    const names = await listLiveConversationSessions({
      backend: 'tmux',
      listSessionNames: async () => ['conv-a'],
      listHerdr: async () => [
        { agentId: 'conv-b', state: 'idle' },
        { agentId: 'conv-c', state: 'exited' },
        { agentId: 'agent-pan-1', state: 'working' },
      ],
    });
    expect(names && [...names].sort()).toEqual(['conv-a', 'conv-b']);

    const withoutHerdr = await listLiveConversationSessions({
      backend: 'tmux',
      listSessionNames: async () => ['conv-a'],
      listHerdr: async () => { throw new Error('no socket'); },
    });
    expect(withoutHerdr && [...withoutHerdr]).toEqual(['conv-a']);
  });
});

describe('waitForConversationSession (PAN-3921)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves once the pane comes up before the deadline', async () => {
    vi.useFakeTimers();
    let alive = false;
    const deps: ConversationLivenessDeps = { backend: 'tmux', sessionExists: async () => alive, probeHerdr: async () => ({ kind: 'absent' }) };
    const waiting = waitForConversationSession('conv-x', 5_000, deps);
    await vi.advanceTimersByTimeAsync(1_000);
    alive = true;
    await vi.advanceTimersByTimeAsync(250);
    await expect(waiting).resolves.toBeUndefined();
  });

  it('rejects after the timeout when the pane never comes up', async () => {
    vi.useFakeTimers();
    const waiting = waitForConversationSession('conv-x', 5_000, {
      backend: 'tmux',
      sessionExists: async () => false,
      probeHerdr: async () => ({ kind: 'absent' }),
    });
    const assertion = expect(waiting).rejects.toThrow('Timed out waiting for conversation session conv-x');
    await vi.advanceTimersByTimeAsync(5_250);
    await assertion;
  });
});

describe('host-tools gate (PAN-5168)', () => {
  it('under herdr with tmux missing, an absent Herdr probe gives conversationSessionAlive false and spawns no tmux', async () => {
    setHostToolFinderForTests(() => null);

    const alive = await conversationSessionAlive('conv-x', {
      backend: 'herdr',
      probeHerdr: async () => ({ kind: 'absent' }),
    });

    expect(alive).toBe(false);
    expect(mocks.sessionExists).not.toHaveBeenCalled();
  });

  it('listLiveConversationSessions under herdr with tmux missing returns only the Herdr names', async () => {
    setHostToolFinderForTests(() => null);

    const names = await listLiveConversationSessions({
      backend: 'herdr',
      listHerdr: async () => [{ agentId: 'conv-a', state: 'idle' }],
    });

    expect(names && [...names]).toEqual(['conv-a']);
    expect(mocks.listSessionNames).not.toHaveBeenCalled();
  });

  it('an injected deps.sessionExists still wins when tmux is missing', async () => {
    setHostToolFinderForTests(() => null);

    const alive = await conversationSessionAlive('conv-x', {
      backend: 'tmux',
      probeHerdr: async () => ({ kind: 'absent' }),
      sessionExists: async () => true,
    });

    expect(alive).toBe(true);
  });
});

describe('Herdr-host legacy tmux fallback through the session snapshot (PAN-5812)', () => {
  const absent = (): ConversationLivenessDeps => ({ backend: 'herdr', probeHerdr: async () => ({ kind: 'absent' }) });

  beforeEach(() => {
    setHostToolFinderForTests((name) => name);
  });

  it('answers 10 absent probes from one list-sessions, true when the list names the conversation (ac4)', async () => {
    mocks.tmuxExecAsync.mockResolvedValue({ stdout: 'conv-legacy\nagent-pan-1\n', stderr: '' });
    const results = [];
    for (let i = 0; i < 10; i += 1) results.push(await conversationSessionAlive('conv-legacy', absent()));
    expect(results).toEqual(Array.from({ length: 10 }, () => true));
    expect(mocks.tmuxExecAsync).toHaveBeenCalledTimes(1);
    expect(mocks.sessionExists).not.toHaveBeenCalled();
  });

  it('reads an absent probe as dead when the list does not name the conversation (ac4)', async () => {
    mocks.tmuxExecAsync.mockResolvedValue({ stdout: 'agent-pan-1\n', stderr: '' });
    for (let i = 0; i < 10; i += 1) {
      await expect(conversationSessionAlive('conv-legacy', absent())).resolves.toBe(false);
    }
    expect(mocks.tmuxExecAsync).toHaveBeenCalledTimes(1);
    expect(mocks.sessionExists).not.toHaveBeenCalled();
  });

  it('checks the harness process only for a conversation the snapshot names', async () => {
    mocks.tmuxExecAsync.mockResolvedValue({ stdout: 'agent-pan-1\n', stderr: '' });
    await expect(conversationHarnessAlive('conv-legacy', absent())).resolves.toBe(false);
    expect(mocks.isHarnessProcessAlive).not.toHaveBeenCalled();
  });

  it('adds the snapshot names to the Herdr agents in listLiveConversationSessions', async () => {
    mocks.tmuxExecAsync.mockResolvedValue({ stdout: 'conv-legacy\n', stderr: '' });
    const names = await listLiveConversationSessions({ backend: 'herdr', listHerdr: async () => [{ agentId: 'conv-a', state: 'idle' }] });
    expect(names && [...names].sort()).toEqual(['conv-a', 'conv-legacy']);
    expect(mocks.listSessionNames).not.toHaveBeenCalled();
  });

  it('keeps the direct sessionExists path on a tmux host and never reads the snapshot (ac5)', async () => {
    mocks.sessionExists.mockReturnValueOnce(Effect.succeed(true));
    await expect(conversationSessionAlive('conv-x', { backend: 'tmux', probeHerdr: async () => ({ kind: 'absent' }) })).resolves.toBe(true);
    expect(mocks.sessionExists).toHaveBeenCalledWith('conv-x');
    expect(mocks.tmuxExecAsync).not.toHaveBeenCalled();
  });
});
