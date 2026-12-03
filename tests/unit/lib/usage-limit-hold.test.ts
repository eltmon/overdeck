/**
 * PAN-5856 WI-1: the pure usage-limit hold rules — which option to select,
 * which limit stopped a session, the reset instant (anchored at first sight,
 * never rolled forward), who may resume it, and when an automatic resume is due.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_RESUME_GRACE_MS,
  holdResumeMode,
  isDueForAutoResume,
  resolveHoldResetAt,
  stopAndWaitOptionIndex,
  usageLimitWindowOf,
} from '../../../src/lib/usage-limit-hold.js';

const REAL_OPTIONS = [
  { label: 'Stop and wait for limit to reset' },
  { label: 'Wait here, then continue automatically at Dec 6, 8pm' },
  { label: 'Switch to usage credits' },
];

describe('stopAndWaitOptionIndex', () => {
  it('finds the stop-and-wait option in the real menu', () => {
    expect(stopAndWaitOptionIndex(REAL_OPTIONS)).toBe(0);
  });

  it('finds it by label when the options come in another order', () => {
    expect(stopAndWaitOptionIndex([REAL_OPTIONS[2]!, REAL_OPTIONS[1]!, REAL_OPTIONS[0]!])).toBe(2);
  });

  it('returns null when only the credits option is offered', () => {
    expect(stopAndWaitOptionIndex([{ label: 'Switch to usage credits' }])).toBeNull();
  });

  it('returns null when the stop-and-wait label also mentions credits', () => {
    expect(stopAndWaitOptionIndex([{ label: 'Stop and wait for limit to reset or use credits' }])).toBeNull();
  });
});

describe('usageLimitWindowOf', () => {
  it('maps seven_day to weekly', () => {
    expect(usageLimitWindowOf('seven_day', '')).toBe('weekly');
  });

  it('maps five_hour to session', () => {
    expect(usageLimitWindowOf('five_hour', '')).toBe('session');
  });

  it('falls back to the headline when the type is unknown', () => {
    expect(usageLimitWindowOf(null, "You've hit your session limit")).toBe('session');
    expect(usageLimitWindowOf(null, "You've hit your weekly limit · resets Dec 6, 8pm")).toBe('weekly');
    expect(usageLimitWindowOf(null, "You've hit your usage limit")).toBe('other');
  });
});

describe('resolveHoldResetAt', () => {
  const firstSeenAtMs = Date.parse('2026-12-02T21:00:00Z');

  afterEach(() => {
    vi.useRealTimers();
  });

  it('prefers the transcript reset instant over the pane text', () => {
    expect(
      resolveHoldResetAt({
        transcript: { resetsAt: '2026-12-07T01:00:00.000Z', source: 'quota-limits' },
        paneResetsText: '9am (America/New_York)',
        firstSeenAtMs,
      }),
    ).toEqual({ resetsAt: '2026-12-07T01:00:00.000Z', source: 'quota-limits' });
  });

  it('parses the pane text anchored at first sight', () => {
    expect(
      resolveHoldResetAt({ transcript: null, paneResetsText: 'Dec 6, 8pm (America/New_York)', firstSeenAtMs }),
    ).toEqual({ resetsAt: '2026-12-07T01:00:00.000Z', source: 'pane-text' });
  });

  it('does not roll a passed reset forward when evaluated after it', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T12:00:00Z'));
    expect(
      resolveHoldResetAt({ transcript: null, paneResetsText: 'Dec 6, 8pm (America/New_York)', firstSeenAtMs }),
    ).toEqual({ resetsAt: '2026-12-07T01:00:00.000Z', source: 'pane-text' });
  });

  it('returns null when neither source has a reset instant', () => {
    expect(resolveHoldResetAt({ transcript: null, paneResetsText: null, firstSeenAtMs })).toEqual({
      resetsAt: null,
      source: null,
    });
    expect(resolveHoldResetAt({ transcript: null, paneResetsText: 'soon', firstSeenAtMs })).toEqual({
      resetsAt: null,
      source: null,
    });
  });
});

describe('holdResumeMode', () => {
  it('resumes agents, the Flywheel and lanes automatically', () => {
    expect(holdResumeMode({ kind: 'agent' })).toBe('auto');
    expect(holdResumeMode({ kind: 'conversation', tmuxSession: 'conv-flywheel', laneKey: null })).toBe('auto');
    expect(holdResumeMode({ kind: 'conversation', tmuxSession: 'conv-lane-a', laneKey: 'lane-a' })).toBe('auto');
  });

  it('leaves every other conversation to the operator', () => {
    expect(holdResumeMode({ kind: 'conversation', tmuxSession: 'conv-myn-coordinator', laneKey: null })).toBe(
      'operator',
    );
  });
});

describe('isDueForAutoResume', () => {
  const resetsAt = '2026-12-07T01:00:00.000Z';
  const resetMs = Date.parse(resetsAt);

  it('is not due before the reset instant plus the grace period', () => {
    expect(isDueForAutoResume({ resumeMode: 'auto', resetsAt }, resetMs + AUTO_RESUME_GRACE_MS - 1, null)).toBe(false);
  });

  it('is due after the grace period for an auto entry', () => {
    expect(isDueForAutoResume({ resumeMode: 'auto', resetsAt }, resetMs + AUTO_RESUME_GRACE_MS, null)).toBe(true);
  });

  it('is never due for an operator entry', () => {
    expect(isDueForAutoResume({ resumeMode: 'operator', resetsAt }, resetMs + 10 * AUTO_RESUME_GRACE_MS, null)).toBe(
      false,
    );
  });

  it('is not due again once an automatic attempt used the same reset instant', () => {
    expect(isDueForAutoResume({ resumeMode: 'auto', resetsAt }, resetMs + 10 * AUTO_RESUME_GRACE_MS, resetsAt)).toBe(
      false,
    );
  });

  it('is not due when the reset instant is unknown', () => {
    expect(isDueForAutoResume({ resumeMode: 'auto', resetsAt: null }, resetMs, null)).toBe(false);
  });
});
