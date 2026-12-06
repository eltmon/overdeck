/**
 * PAN-6224: wait for the resumed conversation's composer or a known dialog to
 * settle before anything is typed, and detect the harness exiting mid-resume.
 * All deps are injected; no real pane, process, or wall-clock wait runs here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CONVERSATION_SESSION_ENDED_MARKER } from '../../launcher-generator.js';
import {
  claudeComposerVisible,
  confirmClaudeSurvivedResume,
  waitForClaudeResumeSurface,
  ClaudeResumeExitError,
  POST_DELIVERY_SURVIVAL_MS,
} from '../claude-readiness.js';
import { CLAUDE_ACCOUNT_DIALOG } from '../../../../tests/fixtures/claude-account-dialog.js';

const COMPOSER_SCREEN = ['─'.repeat(40), '❯ ', '─'.repeat(40), '  ⏵⏵ auto mode on'].join('\n');
const HERDR_COMPOSER_SCREEN = [
  '─'.repeat(40),
  '❯ ',
  '─'.repeat(40),
  '  model/cwd',
  '  ctx/cost',
  '  7-day usage',
  '  mode line',
].join('\n');

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** Advances past the 20 s surface-wait timeout, then returns the settled promise. */
async function settle<T>(pending: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(25_000);
  return pending;
}

describe('claudeComposerVisible', () => {
  it('is false for the account dialog, whose rule is ▔ not ─', () => {
    expect(claudeComposerVisible(CLAUDE_ACCOUNT_DIALOG)).toBe(false);
  });

  it('is true for a plain composer and a Herdr-shaped composer with a taller status line', () => {
    expect(claudeComposerVisible(COMPOSER_SCREEN)).toBe(true);
    expect(claudeComposerVisible(HERDR_COMPOSER_SCREEN)).toBe(true);
  });
});

describe('waitForClaudeResumeSurface', () => {
  it('returns blocking-menu for the account dialog on the first read, never probing', async () => {
    const read = vi.fn().mockResolvedValue(CLAUDE_ACCOUNT_DIALOG);
    const probe = vi.fn().mockResolvedValue('alive');

    const result = await settle(waitForClaudeResumeSurface('conv-6224', { read, probe }));

    expect(result).toEqual({ kind: 'blocking-menu', title: 'This session belongs to another account' });
    expect(probe).not.toHaveBeenCalled();
  });

  it('settles on blocking-menu after a blank read or two (the 0.3-2s race)', async () => {
    const read = vi.fn()
      .mockResolvedValueOnce('')
      .mockResolvedValueOnce('')
      .mockResolvedValue(CLAUDE_ACCOUNT_DIALOG);

    const result = await settle(waitForClaudeResumeSurface('conv-6224', { read }));

    expect(result).toEqual({ kind: 'blocking-menu', title: 'This session belongs to another account' });
  });

  it('returns composer only once the composer has held for two consecutive reads', async () => {
    const read = vi.fn().mockResolvedValue(COMPOSER_SCREEN);

    const result = await settle(waitForClaudeResumeSurface('conv-6224', { read }));

    expect(result).toEqual({ kind: 'composer' });
  });

  it('returns blocking-menu when a dialog replaces a single composer read', async () => {
    const read = vi.fn()
      .mockResolvedValueOnce(COMPOSER_SCREEN)
      .mockResolvedValue(CLAUDE_ACCOUNT_DIALOG);

    const result = await settle(waitForClaudeResumeSurface('conv-6224', { read }));

    expect(result).toEqual({ kind: 'blocking-menu', title: 'This session belongs to another account' });
  });

  it('returns unsettled after 20s of blank screens with a live harness', async () => {
    const read = vi.fn().mockResolvedValue('');
    const probe = vi.fn().mockResolvedValue('alive');

    const result = await settle(waitForClaudeResumeSurface('conv-6224', { read, probe }));

    expect(result).toEqual({ kind: 'unsettled', lastOutput: '' });
  });

  it('rejects with ClaudeResumeExitError when a screen holds the session-ended marker', async () => {
    const read = vi.fn().mockResolvedValue(`some output\n${CONVERSATION_SESSION_ENDED_MARKER}`);

    const pending = waitForClaudeResumeSurface('conv-6224', { read });
    const settled = expect(pending).rejects.toThrow(/^Claude Code exited while the conversation was resuming/);
    await vi.advanceTimersByTimeAsync(25_000);
    await settled;
  });

  it('rejects with ClaudeResumeExitError on two consecutive failed reads with a gone probe', async () => {
    const read = vi.fn().mockRejectedValue(new Error('socket closed'));
    const probe = vi.fn().mockResolvedValue('harness-gone');

    const pending = waitForClaudeResumeSurface('conv-6224', { read, probe });
    const settled = expect(pending).rejects.toBeInstanceOf(ClaudeResumeExitError);
    await vi.advanceTimersByTimeAsync(25_000);
    await settled;
  });

  it('does not fail the resume on one bad probe before the dialog settles', async () => {
    // Failed reads probe on every read (not just every 4th), so this exercises
    // the streak reset itself: gone, alive, gone never reaches two in a row.
    // Without the reset, the second 'harness-gone' would make it throw instead
    // of reaching the dialog on the next read.
    const read = vi.fn()
      .mockRejectedValueOnce(new Error('transient'))
      .mockRejectedValueOnce(new Error('transient'))
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValue(CLAUDE_ACCOUNT_DIALOG);
    const probe = vi.fn()
      .mockResolvedValueOnce('harness-gone')
      .mockResolvedValueOnce('alive')
      .mockResolvedValueOnce('harness-gone');

    const result = await settle(waitForClaudeResumeSurface('conv-6224', { read, probe }));

    expect(result).toEqual({ kind: 'blocking-menu', title: 'This session belongs to another account' });
    expect(probe).toHaveBeenCalledTimes(3);
  });
});

describe('confirmClaudeSurvivedResume', () => {
  it('resolves when every probe reports alive', async () => {
    const probe = vi.fn().mockResolvedValue('alive');
    const read = vi.fn().mockResolvedValue('');

    const pending = confirmClaudeSurvivedResume('conv-6224', { probe, read });
    await vi.advanceTimersByTimeAsync(POST_DELIVERY_SURVIVAL_MS + 500);
    await expect(pending).resolves.toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(4);
  });

  it('rejects with ClaudeResumeExitError on two consecutive gone probes', async () => {
    const probe = vi.fn()
      .mockResolvedValueOnce('alive')
      .mockResolvedValueOnce('harness-gone')
      .mockResolvedValueOnce('harness-gone')
      .mockResolvedValueOnce('alive');
    const read = vi.fn().mockResolvedValue('');

    const pending = confirmClaudeSurvivedResume('conv-6224', { probe, read });
    const settled = expect(pending).rejects.toBeInstanceOf(ClaudeResumeExitError);
    await vi.advanceTimersByTimeAsync(POST_DELIVERY_SURVIVAL_MS + 500);
    await settled;
  });

  it('resolves when only one round reports gone', async () => {
    const probe = vi.fn()
      .mockResolvedValueOnce('alive')
      .mockResolvedValueOnce('harness-gone')
      .mockResolvedValueOnce('alive')
      .mockResolvedValueOnce('alive');
    const read = vi.fn().mockResolvedValue('');

    const pending = confirmClaudeSurvivedResume('conv-6224', { probe, read });
    await vi.advanceTimersByTimeAsync(POST_DELIVERY_SURVIVAL_MS + 500);
    await expect(pending).resolves.toBeUndefined();
  });
});
