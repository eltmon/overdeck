/**
 * Unit tests for src/lib/first-run-checks.ts (PAN-4282 item A).
 *
 * `gh auth status` is exercised through a mocked `runGh`, the metered door
 * the probe calls (PAN-6698). The 60 s memo is exercised with fake timers
 * around `Date.now()` only — the mock resolves at once, never a real delay.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Effect } from 'effect';

const mockRunGh = vi.fn();

vi.mock('../../../src/lib/github-quota/run-gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/github-quota/run-gh.js')>()),
  runGh: (...args: unknown[]) => mockRunGh(...args),
}));

const mockIsGhTokenGood = vi.fn();
vi.mock('../../../src/lib/github-quota/user-token.js', () => ({ isGhTokenGood: () => mockIsGhTokenGood() }));

const mockGetClaudeAuthStatus = vi.fn();

vi.mock('../../../src/lib/claude-auth.js', () => ({
  getClaudeAuthStatus: () => mockGetClaudeAuthStatus(),
}));

const mockReadClaudeStatus = vi.fn();
vi.mock('../../../src/lib/claude-code/sign-in-status.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/claude-code/sign-in-status.js')>()),
  readClaudeStatus: (...args: unknown[]) => mockReadClaudeStatus(...args),
}));
const mockClaudeProgram = vi.fn();
vi.mock('../../../src/lib/harness-binary.js', () => ({ resolveHarnessBinary: () => mockClaudeProgram() }));

const mockHostTerminalBackendName = vi.fn();
const mockProbeHerdrAvailability = vi.fn();

vi.mock('../../../src/lib/terminal-backends/select.js', () => ({
  hostTerminalBackendName: () => mockHostTerminalBackendName(),
  probeHerdrAvailability: () => mockProbeHerdrAvailability(),
}));

const mockConnectHerdrSocket = vi.fn();
vi.mock('../../../src/lib/herdr-setup/server-probe.js', () => ({
  connectHerdrSocket: (path: string) => mockConnectHerdrSocket(path),
}));

import {
  checkClaudeLogin,
  checkGhLogin,
  checkHostBackend,
  resetFirstRunCheckMemo,
} from '../../../src/lib/first-run-checks.js';

function claudeStatus(overrides: Partial<{
  installed: boolean;
  loggedIn: boolean;
  expired: boolean;
  subscriptionType: string | null;
  rateLimitTier: string | null;
  expiresAt: number | null;
  hasAnthropicApiKey: boolean;
}> = {}) {
  return {
    installed: true,
    loggedIn: false,
    expired: false,
    subscriptionType: null,
    rateLimitTier: null,
    expiresAt: null,
    hasAnthropicApiKey: false,
    ...overrides,
  };
}

describe('first-run-checks', () => {
  beforeEach(() => {
    resetFirstRunCheckMemo();
    mockRunGh.mockReset();
    mockIsGhTokenGood.mockReset().mockResolvedValue(false);
    mockGetClaudeAuthStatus.mockReset();
    mockClaudeProgram.mockReset().mockResolvedValue('/bin/claude');
    mockReadClaudeStatus.mockReset().mockResolvedValue('{"loggedIn":false}');
    mockHostTerminalBackendName.mockReset();
    mockProbeHerdrAvailability.mockReset();
    mockConnectHerdrSocket.mockReset().mockResolvedValue('accepts');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('checkGhLogin', () => {
    it('resolves ok when gh auth status exits 0', async () => {
      mockRunGh.mockResolvedValue({ stdout: '' });
      const result = await checkGhLogin();
      expect(result).toEqual({ installed: true, ok: true });
      // Caller `cli` is essential: a quota pause never stops this probe.
      expect(mockRunGh).toHaveBeenCalledWith(['auth', 'status'], { caller: 'cli', timeout: 5000 });
    });

    it('says yes without a request while gh has a token that GitHub did not refuse (PAN-7755)', async () => {
      mockIsGhTokenGood.mockResolvedValue(true);
      expect(await checkGhLogin()).toEqual({ installed: true, ok: true });
      expect(mockRunGh).not.toHaveBeenCalled();
    });

    it('asks GitHub when a person asks for a new check, whatever the token says (PAN-7755)', async () => {
      mockIsGhTokenGood.mockResolvedValue(true);
      mockRunGh.mockRejectedValue(Object.assign(new Error('exit 1'), { code: 1 }));
      expect(await checkGhLogin({ force: true })).toEqual({ installed: true, ok: false });
      expect(mockRunGh).toHaveBeenCalledTimes(1);
    });

    it('reports installed but not ok on a non-zero exit', async () => {
      mockRunGh.mockRejectedValue(Object.assign(new Error('exit 1'), { code: 1 }));
      const result = await checkGhLogin();
      expect(result).toEqual({ installed: true, ok: false });
    });

    it('reports not installed on ENOENT', async () => {
      mockRunGh.mockRejectedValue(Object.assign(new Error('not found'), { code: 'ENOENT' }));
      const result = await checkGhLogin();
      expect(result).toEqual({ installed: false, ok: false });
    });

    it('memoizes for 60s, then re-probes; force bypasses the memo', async () => {
      vi.useFakeTimers();
      mockRunGh.mockResolvedValue({ stdout: '' });

      await checkGhLogin();
      await checkGhLogin();
      expect(mockRunGh).toHaveBeenCalledTimes(1);

      await checkGhLogin({ force: true });
      expect(mockRunGh).toHaveBeenCalledTimes(2);

      vi.advanceTimersByTime(60_001);
      await checkGhLogin();
      expect(mockRunGh).toHaveBeenCalledTimes(3);
    });
  });

  describe('checkClaudeLogin', () => {
    it('is ok when logged in and not expired', async () => {
      mockGetClaudeAuthStatus.mockReturnValue(
        Effect.succeed(claudeStatus({ loggedIn: true, expired: false, subscriptionType: 'max' })),
      );
      const result = await checkClaudeLogin();
      expect(result).toEqual({ ok: true, detail: 'Signed in (max)' });
      expect(mockReadClaudeStatus).not.toHaveBeenCalled();
    });

    it.each([
      ['a lapsed token that Claude Code renews', { loggedIn: true, expired: true, subscriptionType: 'pro' }, 'Signed in (pro)'],
      ['a sign-in that is not in the file', {}, 'Signed in'],
    ])('is ok with %s, because Claude Code says so (PAN-8316)', async (_case, file, detail) => {
      mockGetClaudeAuthStatus.mockReturnValue(Effect.succeed(claudeStatus(file)));
      mockReadClaudeStatus.mockResolvedValue('{"loggedIn":true}');
      expect(await checkClaudeLogin()).toEqual({ ok: true, detail });
    });

    it('is not ok when Claude Code is missing, fails or does not say (PAN-8316)', async () => {
      mockGetClaudeAuthStatus.mockReturnValue(Effect.succeed(claudeStatus()));
      const no = { ok: false, detail: 'Not signed in' };
      mockReadClaudeStatus.mockResolvedValueOnce('usage: claude').mockRejectedValueOnce(new Error('timed out')).mockResolvedValue('{"loggedIn":true}');
      expect(await checkClaudeLogin({ force: true })).toEqual(no);
      expect(await checkClaudeLogin({ force: true })).toEqual(no);
      mockClaudeProgram.mockResolvedValue(null);
      expect(await checkClaudeLogin({ force: true })).toEqual(no);
    });

    it('is not ok when expired without an API key', async () => {
      mockGetClaudeAuthStatus.mockReturnValue(
        Effect.succeed(claudeStatus({ loggedIn: true, expired: true })),
      );
      const result = await checkClaudeLogin();
      expect(result.ok).toBe(false);
      expect(result.detail).toBe('Sign-in expired');
    });

    it('is ok when only an API key is set', async () => {
      mockGetClaudeAuthStatus.mockReturnValue(
        Effect.succeed(claudeStatus({ hasAnthropicApiKey: true })),
      );
      const result = await checkClaudeLogin();
      expect(result).toEqual({ ok: true, detail: 'Using ANTHROPIC_API_KEY' });
    });
  });

  describe('checkHostBackend', () => {
    it.each(['refused', 'absent'])('reports a left-over socket file as unavailable when the server is %s (PAN-7052, PAN-531)', async (answer) => {
      mockHostTerminalBackendName.mockResolvedValue('herdr');
      mockProbeHerdrAvailability.mockResolvedValue({ available: true, socket: '/s/herdr.sock' });
      mockConnectHerdrSocket.mockResolvedValue(answer);
      const result = await checkHostBackend();
      expect(result.available).toBe(false);
      expect(result.reason).toContain('/s/herdr.sock refuses connections');
    });

    it('copies available and reason from probeHerdrAvailability under herdr', async () => {
      mockHostTerminalBackendName.mockResolvedValue('herdr');
      mockProbeHerdrAvailability.mockResolvedValue({
        binary: '/usr/local/bin/herdr',
        session: 'overdeck',
        socket: '/tmp/herdr.sock',
        socketExists: false,
        available: false,
        reason: "the 'herdr' session socket does not exist.",
      });
      const result = await checkHostBackend();
      expect(result).toEqual({
        name: 'herdr',
        available: false,
        reason: "the 'herdr' session socket does not exist.",
      });
    });

    it('trusts options.tmuxFound under tmux', async () => {
      mockHostTerminalBackendName.mockResolvedValue('tmux');
      const missing = await checkHostBackend({ tmuxFound: false, force: true });
      expect(missing).toEqual({ name: 'tmux', available: false, reason: 'tmux is not installed.' });

      const found = await checkHostBackend({ tmuxFound: true, force: true });
      expect(found).toEqual({ name: 'tmux', available: true, reason: null });
    });
  });
});
