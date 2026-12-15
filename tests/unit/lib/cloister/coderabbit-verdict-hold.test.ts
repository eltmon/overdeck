/**
 * PAN-6464: whether a review verdict must wait for CodeRabbit.
 *
 * Every wait is injected (now, sleep) per NFR-3 — no real timers.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  VERDICT_HOLD_MAX_MS,
  VERDICT_HOLD_POLL_MS,
  VERDICT_HOLD_SLICE_MS,
  holdApprovalForCodeRabbit,
  type VerdictHoldInput,
} from '../../../../src/lib/cloister/coderabbit-verdict-hold.js';
import type { GhRunner } from '../../../../src/lib/cloister/coderabbit-ingestion.js';

const HEAD_SHA = 'a'.repeat(40);
const RUN_ID = 'agent-pan-1-review-aaaaaaa';

let workspace: string;
let reviewDir: string;

function writeContext(generatedAt: string, codeRabbitFindings: Array<{ url?: string }> = []): void {
  writeFileSync(join(reviewDir, 'context.json'), JSON.stringify({ generatedAt, codeRabbitFindings }), 'utf-8');
}

function input(overrides: Partial<VerdictHoldInput> = {}): VerdictHoldInput {
  return { workspacePath: workspace, runId: RUN_ID, repo: 'eltmon/overdeck', prNumber: 42, headSha: HEAD_SHA, ...overrides };
}

/** Plays the gh calls `fetchCodeRabbitHeadStatus`/`fetchCodeRabbitHeadThreads` make, pre-filtered as the real jq query would leave them. */
function fakeGh(opts: { status: string; comments?: string }): GhRunner & ReturnType<typeof vi.fn> {
  return vi.fn(async (args: string[]) => {
    const joined = args.join(' ');
    if (joined.includes('/status')) return opts.status;
    if (joined.includes('/comments')) return opts.comments ?? '';
    throw new Error(`unexpected gh call: ${joined}`);
  }) as GhRunner & ReturnType<typeof vi.fn>;
}

const PENDING_STATUS = JSON.stringify({ state: 'pending', description: 'Review in progress' });
const COMPLETED_STATUS = JSON.stringify({ state: 'success', description: 'Review completed' });

function statusCallCount(gh: ReturnType<typeof vi.fn>): number {
  return gh.mock.calls.filter(([args]) => (args as string[]).join(' ').includes('/status')).length;
}

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'coderabbit-verdict-hold-'));
  reviewDir = join(workspace, '.pan', 'review', RUN_ID);
  mkdirSync(reviewDir, { recursive: true });
  writeContext('2026-12-15T00:00:00.000Z');
});

afterEach(() => {
  try { chmodSync(reviewDir, 0o755); } catch { /* not every case locks it */ }
  rmSync(workspace, { recursive: true, force: true });
});

describe('holdApprovalForCodeRabbit — no-hold guards (PAN-6464 verdict-hold.ac4)', () => {
  it('answers no hold without a gh call or a sleep when there is no run id', async () => {
    const gh = fakeGh({ status: PENDING_STATUS });
    const sleep = vi.fn(async () => {});
    const result = await holdApprovalForCodeRabbit(input({ runId: undefined }), { gh, sleep });
    expect(result).toEqual({ hold: false, reason: 'no-run-id' });
    expect(gh).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it('answers no hold without sleeping for an invalid head sha', async () => {
    const sleep = vi.fn(async () => {});
    const result = await holdApprovalForCodeRabbit(input({ headSha: 'not-a-sha' }), { sleep });
    expect(result).toEqual({ hold: false, reason: 'invalid-head-sha' });
    expect(sleep).not.toHaveBeenCalled();
  });

  it('answers no hold when context.json is missing', async () => {
    rmSync(join(reviewDir, 'context.json'));
    const result = await holdApprovalForCodeRabbit(input());
    expect(result).toEqual({ hold: false, reason: 'no-context' });
  });

  it('answers no hold without sleeping for an absent CodeRabbit status', async () => {
    const sleep = vi.fn(async () => {});
    const result = await holdApprovalForCodeRabbit(input(), { gh: fakeGh({ status: '' }), sleep });
    expect(result).toEqual({ hold: false, reason: 'absent' });
    expect(sleep).not.toHaveBeenCalled();
  });

  it('answers no hold without sleeping for a rate-limited (not-reviewed) status', async () => {
    const sleep = vi.fn(async () => {});
    const gh = fakeGh({ status: JSON.stringify({ state: 'success', description: 'Review rate limited' }) });
    const result = await holdApprovalForCodeRabbit(input(), { gh, sleep });
    expect(result).toEqual({ hold: false, reason: 'not-reviewed' });
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('holdApprovalForCodeRabbit — the pending wait (PAN-6464 verdict-hold.ac1, ac2)', () => {
  it('returns waiting after a 60 s slice, reading status at most 5 times', async () => {
    let clock = 0;
    const now = () => clock;
    const sleep = vi.fn(async (ms: number) => { clock += ms; });
    const gh = fakeGh({ status: PENDING_STATUS });

    const result = await holdApprovalForCodeRabbit(input(), { gh, now, sleep });

    expect(result.hold).toBe(true);
    if (result.hold) {
      expect(result.kind).toBe('waiting');
      expect(result.message).toContain(HEAD_SHA.slice(0, 8));
      expect(result.message).toMatch(/\d+ min from now/);
    }
    expect(statusCallCount(gh)).toBeLessThanOrEqual(5);
    expect(sleep).toHaveBeenCalledTimes(VERDICT_HOLD_SLICE_MS / VERDICT_HOLD_POLL_MS);
    sleep.mock.calls.forEach(([ms]) => expect(ms).toBe(VERDICT_HOLD_POLL_MS));
  });

  it('counts slow status reads against both deadlines', async () => {
    let clock = 0;
    const deps = {
      now: () => clock,
      sleep: async (ms: number) => { clock += ms; },
      gh: async () => { clock += 14_000; return PENDING_STATUS; },
    };
    expect(await holdApprovalForCodeRabbit(input(), deps)).toMatchObject({ hold: true, kind: 'waiting' });
    expect(clock).toBe(VERDICT_HOLD_SLICE_MS);
    clock = VERDICT_HOLD_MAX_MS - 16_000;
    expect(await holdApprovalForCodeRabbit(input(), deps)).toEqual({ hold: false, reason: 'max-wait-reached' });
    expect(clock).toBe(VERDICT_HOLD_MAX_MS);
  });

  it('answers no hold once the 10-minute attempt limit is reached, without sleeping', async () => {
    writeFileSync(join(reviewDir, 'coderabbit-hold.json'), JSON.stringify({
      attempt: '2026-12-15T00:00:00.000Z',
      firstHeldAt: new Date(100_000).toISOString(),
      shownThreadIds: [],
    }), 'utf-8');
    const now = () => 100_000 + VERDICT_HOLD_MAX_MS;
    const sleep = vi.fn(async () => {});
    const gh = fakeGh({ status: PENDING_STATUS });

    const result = await holdApprovalForCodeRabbit(input(), { gh, now, sleep });

    expect(result).toEqual({ hold: false, reason: 'max-wait-reached' });
    expect(sleep).not.toHaveBeenCalled();
    expect(statusCallCount(gh)).toBe(0);
  });

  it('ignores a stale hold state from an earlier attempt and waits again on a new generatedAt', async () => {
    writeFileSync(join(reviewDir, 'coderabbit-hold.json'), JSON.stringify({
      attempt: '2026-12-15T00:00:00.000Z',
      firstHeldAt: new Date(0).toISOString(),
      shownThreadIds: [999],
    }), 'utf-8');
    writeContext('2026-12-15T01:00:00.000Z'); // a fresh review attempt on the same head

    let clock = 0;
    const now = () => clock;
    const sleep = vi.fn(async (ms: number) => { clock += ms; });
    const gh = fakeGh({ status: PENDING_STATUS });

    const result = await holdApprovalForCodeRabbit(input(), { gh, now, sleep });

    expect(result).toEqual({
      hold: true,
      kind: 'waiting',
      message: expect.stringContaining('Overdeck stops waiting 9 min from now at the latest.'),
    });
  });
});

describe('holdApprovalForCodeRabbit — findings on a completed review (PAN-6464 verdict-hold.ac3)', () => {
  it('reports only the thread not already in context.json, then clears on the next call', async () => {
    writeContext('2026-12-15T00:00:00.000Z', [{ url: 'https://github.com/eltmon/overdeck/pull/42#discussion_r11' }]);
    const comments = [
      { id: 11, body: '**Minor** · x\n\n**Already known.**', html_url: 'https://github.com/eltmon/overdeck/pull/42#discussion_r11' },
      { id: 12, body: '**Major** · x\n\n**A new finding.**', html_url: 'https://github.com/eltmon/overdeck/pull/42#discussion_r12' },
    ].map((row) => JSON.stringify(row)).join('\n');
    const gh = fakeGh({ status: COMPLETED_STATUS, comments });

    const first = await holdApprovalForCodeRabbit(input(), { gh });
    expect(first.hold).toBe(true);
    if (first.hold) {
      expect(first.kind).toBe('findings');
      expect(first.message).toContain('1 finding(s)');
      expect(first.message).toContain(HEAD_SHA.slice(0, 8));
    }
    const findingsFile = readFileSync(join(reviewDir, 'coderabbit-findings.txt'), 'utf-8');
    expect(findingsFile).toContain('A new finding.');
    expect(findingsFile).not.toContain('Already known.');

    const second = await holdApprovalForCodeRabbit(input(), { gh });
    expect(second).toEqual({ hold: false, reason: 'no-new-findings' });
  });
});

describe('holdApprovalForCodeRabbit — never throws (PAN-6464 verdict-hold.ac5)', () => {
  it('answers no hold when the status read rejects', async () => {
    const gh: GhRunner = vi.fn(async () => { throw new Error('gh: 502'); });
    await expect(holdApprovalForCodeRabbit(input(), { gh })).resolves.toEqual({ hold: false, reason: 'status-read-failed' });
  });

  it('answers no hold when the threads read rejects on a completed review', async () => {
    const gh: GhRunner = vi.fn(async (args: string[]) => {
      if (args.join(' ').includes('/status')) return COMPLETED_STATUS;
      throw new Error('gh: 502');
    });
    await expect(holdApprovalForCodeRabbit(input(), { gh })).resolves.toEqual({ hold: false, reason: 'threads-read-failed' });
  });

  it('answers no hold without sleeping when the hold-state file cannot be written', async () => {
    chmodSync(reviewDir, 0o500);
    const sleep = vi.fn(async () => {});
    const gh = fakeGh({ status: PENDING_STATUS });
    try {
      const result = await holdApprovalForCodeRabbit(input(), { gh, sleep });
      expect(result).toEqual({ hold: false, reason: 'hold-state-unwritable' });
      expect(sleep).not.toHaveBeenCalled();
    } finally {
      chmodSync(reviewDir, 0o755);
    }
  });
});
