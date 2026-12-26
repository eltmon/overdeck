import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';

const tmuxMocks = vi.hoisted(() => ({
  sessionExists: vi.fn(),
  capturePane: vi.fn(),
}));

vi.mock('../../tmux.js', async () => {
  const actual = await vi.importActual<typeof import('../../tmux.js')>('../../tmux.js');
  return {
    ...actual,
    sessionExists: tmuxMocks.sessionExists,
    capturePane: tmuxMocks.capturePane,
  };
});

import { HOST_EXIT_CONFIRM_MS } from '../host-exit-probe.js';
import { waitForCodexAppServerReady, waitForHostReady, waitForPromptReady } from '../runtime-command.js';
import { shouldUseSupervisorForConversation } from '../../overdeck/conversation-runtime.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('waitForCodexAppServerReady', () => {
  it('resolves when the status op reports ready', async () => {
    const readStatus = vi.fn(async () => ({ state: 'ready' }));
    const sessionExists = vi.fn(async () => true);

    await expect(waitForCodexAppServerReady('agent-ready', 1, {
      readStatus,
      sessionExists,
      sleep: async () => {},
    })).resolves.toBeUndefined();

    expect(sessionExists).toHaveBeenCalledWith('agent-ready');
    expect(readStatus).toHaveBeenCalledWith('agent-ready');
  });

  it('rejects with an actionable timeout when readiness never arrives', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-12T00:00:00Z'));
    const pending = waitForCodexAppServerReady('agent-timeout', 1, {
      readStatus: vi.fn(async () => ({ state: 'starting' })),
      sessionExists: vi.fn(async () => true),
    });
    const assertion = expect(pending).rejects.toThrow(
      'Timed out waiting for Codex app-server readiness for agent-timeout. Last state: starting.',
    );

    await vi.advanceTimersByTimeAsync(1_500);

    await assertion;
  });
});

// PAN-7018: Herdr reads a pane as gone while only its shell runs, which is how
// every launch looks until the shell has started the launcher.
describe('host readiness while the pane reads as gone', () => {
  /** Answers each probe from `answers`, then repeats the last one. */
  const probes = (...answers: boolean[]) => {
    let index = 0;
    return vi.fn(async () => answers[Math.min(index++, answers.length - 1)]!);
  };
  const notListening = async (): Promise<{ state: string }> => {
    throw new Error('app-server socket missing');
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T00:46:49Z'));
  });

  it('codex: becomes ready when the first probes find no pane', async () => {
    const readStatus = vi.fn<() => Promise<{ state: string }>>(notListening);
    const pending = waitForCodexAppServerReady('agent-slow-launch', 30, {
      sessionExists: probes(false, false, false, true),
      readStatus,
    });
    pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(3_000);
    readStatus.mockResolvedValue({ state: 'ready' });
    await vi.advanceTimersByTimeAsync(500);

    await expect(pending).resolves.toBeUndefined();
  });

  it('codex: a pane seen during shell startup and then gone at the prompt is not an exit', async () => {
    const readStatus = vi.fn<() => Promise<{ state: string }>>(notListening);
    const pending = waitForCodexAppServerReady('agent-rc-files', 30, {
      sessionExists: probes(true, true, false, true),
      readStatus,
    });
    pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(3_000);
    readStatus.mockResolvedValue({ state: 'ready' });
    await vi.advanceTimersByTimeAsync(500);

    await expect(pending).resolves.toBeUndefined();
  });

  it('codex: reports the exit, before the timeout, once the pane stays gone', async () => {
    let settled = false;
    const pending = waitForCodexAppServerReady('agent-dead', 30, {
      sessionExists: probes(true, false),
      readStatus: notListening,
    }).finally(() => { settled = true; });
    const assertion = expect(pending).rejects.toThrow('Codex app-server session agent-dead exited before readiness.');

    await vi.advanceTimersByTimeAsync(HOST_EXIT_CONFIRM_MS);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(500);

    expect(settled).toBe(true);
    await assertion;
  });

  it('ACP: tolerates a missing pane at launch and still reports one that stays gone', async () => {
    let published = false;
    const pathExists = (path: string): boolean => published && path.endsWith('.sock');
    const readText = (): string => {
      if (!published) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return 'value\n';
    };
    const slow = waitForHostReady('agent-acp-slow', 'acp', 30, { sessionExists: probes(false, false, true), pathExists, readText });
    slow.catch(() => {});
    await vi.advanceTimersByTimeAsync(2_000);
    published = true;
    await vi.advanceTimersByTimeAsync(500);
    await expect(slow).resolves.toBeUndefined();

    published = false;
    const dead = waitForHostReady('agent-acp-dead', 'acp', 30, { sessionExists: probes(false), pathExists, readText });
    const assertion = expect(dead).rejects.toThrow('session agent-acp-dead exited before readiness.');
    await vi.advanceTimersByTimeAsync(HOST_EXIT_CONFIRM_MS + 500);
    await assertion;
  });
});

describe('waitForHostReady — ACP', () => {
  it('does not accept stale socket and token artifacts without the fresh readiness marker', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-12T00:00:00Z'));
    let readinessPublished = false;
    let settled = false;
    const pending = waitForHostReady('agent-stale-acp', 'acp', 2, {
      sessionExists: vi.fn(async () => true),
      pathExists: vi.fn((path: string) => !path.endsWith('acp-launch-error')),
      readText: vi.fn((path: string) => {
        if (path.endsWith('acp-session-id')) {
          if (!readinessPublished) {
            throw Object.assign(new Error('missing readiness marker'), { code: 'ENOENT' });
          }
          return 'fresh-session\n';
        }
        return 'fresh-token\n';
      }),
    }).finally(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    readinessPublished = true;
    await vi.advanceTimersByTimeAsync(500);

    await expect(pending).resolves.toBeUndefined();
  });

  it('surfaces persisted Kimi authentication guidance before the readiness timeout', async () => {
    await expect(waitForHostReady('agent-auth-failed', 'acp', 30, {
      sessionExists: vi.fn(async () => true),
      pathExists: vi.fn((path: string) => path.endsWith('acp-launch-error')),
      readText: vi.fn(() => 'Kimi authentication is required. Run `kimi`, then /login, and retry.\n'),
    })).rejects.toThrow(
      'ACP host agent-auth-failed failed to start: Kimi authentication is required. Run `kimi`, then /login, and retry.',
    );
  });
});

describe('waitForHostReady — Prime Agent (PAN-3668 WI-6)', () => {
  it('keys readiness on prime-agent-session-id, prime-agent-token and the prime-agent socket', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-25T00:00:00Z'));
    const seen: string[] = [];
    let readinessPublished = false;
    let settled = false;
    const pending = waitForHostReady('agent-prime-ready', 'prime-agent', 60, {
      sessionExists: vi.fn(async () => true),
      pathExists: vi.fn((path: string) => {
        seen.push(path);
        return path.endsWith('prime-agent-agent-prime-ready.sock');
      }),
      readText: vi.fn((path: string) => {
        seen.push(path);
        if (path.endsWith('prime-agent-session-id')) {
          if (!readinessPublished) throw Object.assign(new Error('not yet'), { code: 'ENOENT' });
          return 'prime-session-1\n';
        }
        if (path.endsWith('prime-agent-token')) return 'prime-token\n';
        throw new Error(`unexpected read ${path}`);
      }),
    }).finally(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    readinessPublished = true;
    await vi.advanceTimersByTimeAsync(500);

    await expect(pending).resolves.toBeUndefined();
    expect(seen.some((path) => path.endsWith('prime-agent-launch-error'))).toBe(true);
    expect(seen.some((path) => path.includes('acp-'))).toBe(false);
    vi.useRealTimers();
  });

  it('surfaces a Prime Agent launch error with the Prime Agent host label', async () => {
    await expect(waitForHostReady('agent-prime-bad', 'prime-agent', 60, {
      sessionExists: vi.fn(async () => true),
      pathExists: vi.fn((path: string) => path.endsWith('prime-agent-launch-error')),
      readText: vi.fn(() => 'Prime Agent 0.7.2 is outside the supported range 0.8.0 – <0.9.0.\n'),
    })).rejects.toThrow('Prime Agent host agent-prime-bad failed to start: Prime Agent 0.7.2 is outside the supported range');
  });

  it('times out with the Prime Agent host label under fake timers', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-25T00:00:00Z'));
    const pending = waitForHostReady('agent-prime-slow', 'prime-agent', 2, {
      sessionExists: vi.fn(async () => true),
      pathExists: vi.fn(() => false),
      readText: vi.fn(() => {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }),
    });
    const rejection = expect(pending).rejects.toThrow('Timed out waiting for Prime Agent host readiness for agent-prime-slow.');
    await vi.advanceTimersByTimeAsync(2_500);
    await rejection;
    vi.useRealTimers();
  });
});

describe('waitForPromptReady — kimi-code TUI (PAN-1837)', () => {
  // The pane reads go through the backend door (PAN-3921), which loads its
  // modules and memoizes the host backend with real I/O; do that before any
  // case installs fake timers.
  beforeAll(async () => {
    const { readAgentPaneText } = await import('../../terminal-backends/agent-pane-io.js');
    await readAgentPaneText('agent-kimi-warmup', 1).catch(() => '');
  });
  afterEach(() => {
    tmuxMocks.sessionExists.mockReset();
    tmuxMocks.capturePane.mockReset();
  });

  const BOOTING_PANE = '  Welcome to Kimi Code!\n  Directory: /tmp\n';
  const READY_PANE = [
    '╰────────────────────────────────╯',
    '│ >                                                                          │',
    '╰────────────────────────────────╯',
    ' yolo  K3 thinking: high  ~                                /model: switch model',
    '                                                             context: 0% (0/1M)',
  ].join('\n');

  it('resolves true once the input box and status line render (real pane captured live, PAN-1837 wi14)', async () => {
    vi.useFakeTimers();
    tmuxMocks.sessionExists.mockReturnValue(Effect.succeed(true));
    tmuxMocks.capturePane
      .mockResolvedValueOnce(BOOTING_PANE)
      .mockResolvedValueOnce(READY_PANE);

    const pending = waitForPromptReady('agent-kimi-ready', 'kimi-code', 5);
    await vi.advanceTimersByTimeAsync(500);

    await expect(pending).resolves.toBe(true);
  });

  it('resolves false when the session disappears before the TUI ever renders ready', async () => {
    tmuxMocks.sessionExists.mockReturnValue(Effect.succeed(false));
    tmuxMocks.capturePane.mockResolvedValue(BOOTING_PANE);

    await expect(waitForPromptReady('agent-kimi-gone', 'kimi-code', 1)).resolves.toBe(false);
  });

  it('resolves false on timeout when the TUI never shows its ready prompt', async () => {
    vi.useFakeTimers();
    tmuxMocks.sessionExists.mockReturnValue(Effect.succeed(true));
    tmuxMocks.capturePane.mockResolvedValue(BOOTING_PANE);

    const pending = waitForPromptReady('agent-kimi-stuck', 'kimi-code', 1);
    await vi.advanceTimersByTimeAsync(1_500);

    await expect(pending).resolves.toBe(false);
  });
});

describe('shouldUseSupervisorForConversation', () => {
  it('disables the PTY supervisor for Codex app-server conversations', () => {
    expect(shouldUseSupervisorForConversation('codex', { codexTransport: 'app-server' })).toBe(false);
  });

  it('preserves the existing Codex TUI and Claude Code supervisor behavior', () => {
    expect(shouldUseSupervisorForConversation('codex', { codexTransport: 'tui' })).toBe(true);
    expect(shouldUseSupervisorForConversation('claude-code')).toBe(true);
  });
});


/**
 * The Muse waiter probes the pane through the terminal backend (dynamic
 * imports, async probes) before each sleep, so one timer jump can land before
 * the sleep is scheduled. Advance fake time in steps with a real
 * `setImmediate` turn after each, bounded by wall-clock (Date is not faked).
 */
async function settleStepwise<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  const tracked = promise.finally(() => { settled = true; });
  const deadline = Date.now() + 4000;
  while (!settled && Date.now() < deadline) {
    await vi.advanceTimersByTimeAsync(50);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return tracked;
}

describe('waitForPromptReady — Muse Code', () => {
  afterEach(() => {
    tmuxMocks.sessionExists.mockReset();
    tmuxMocks.capturePane.mockReset();
  });

  it('waits for the native prompt after startup', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    tmuxMocks.sessionExists.mockReturnValue(Effect.succeed(true));
    tmuxMocks.capturePane
      .mockResolvedValueOnce('Muse Code is starting')
      .mockResolvedValue('Muse Code\n⟩ \n muse-spark-1.3');
    await expect(settleStepwise(waitForPromptReady('agent-muse-ready', 'muse', 5))).resolves.toBe(true);
  });

  it('times out when the native prompt never appears', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    tmuxMocks.sessionExists.mockReturnValue(Effect.succeed(true));
    tmuxMocks.capturePane.mockResolvedValue('Muse Code is starting');
    await expect(settleStepwise(waitForPromptReady('agent-muse-timeout', 'muse', 1))).resolves.toBe(false);
  });

  it('stops waiting when Muse exits', async () => {
    tmuxMocks.sessionExists.mockReturnValue(Effect.succeed(false));
    await expect(waitForPromptReady('agent-muse-exited', 'muse', 1)).resolves.toBe(false);
  });
});
