import { describe, expect, it, vi } from 'vitest';

import {
  isKickoffOverdue,
  isNeverStarted,
  NEVER_STARTED_AFTER_MS,
  neverStartedReason,
} from '../../../../src/lib/agents/never-started.js';

const NOW = Date.parse('2026-12-19T08:44:00.000Z');

/** PAN-6476's record: spawned 14 h earlier, launcher killed between paste and Enter. */
function record(overrides: Record<string, unknown> = {}) {
  return {
    id: 'agent-pan-6476',
    workspace: '/ws/feature-pan-6476',
    role: 'work',
    status: 'starting',
    kickoffDelivered: false,
    startedAt: '2026-12-18T18:27:48.551Z',
    ...overrides,
  } as Parameters<typeof isNeverStarted>[0];
}

describe('isKickoffOverdue (PAN-6792)', () => {
  it('is true for a work or strike agent, starting or running, past the kickoff window', () => {
    expect(isKickoffOverdue(record(), NOW)).toBe(true);
    expect(isKickoffOverdue(record({ status: 'running' }), NOW)).toBe(true);
    expect(isKickoffOverdue(record({ role: 'strike' }), NOW)).toBe(true);
  });

  it('is false once the kickoff is delivered, for legacy records, other roles and stopped agents', () => {
    expect(isKickoffOverdue(record({ kickoffDelivered: true }), NOW)).toBe(false);
    expect(isKickoffOverdue(record({ kickoffDelivered: undefined }), NOW)).toBe(false);
    expect(isKickoffOverdue(record({ role: 'review' }), NOW)).toBe(false);
    expect(isKickoffOverdue(record({ status: 'stopped' }), NOW)).toBe(false);
  });

  it('runs the clock from the latest launch, so a fresh relaunch is not overdue', () => {
    const justRelaunched = new Date(NOW - NEVER_STARTED_AFTER_MS + 1_000).toISOString();
    expect(isKickoffOverdue(record({ launchStartedAt: justRelaunched }), NOW)).toBe(false);
    expect(isKickoffOverdue(record({ lastResumeAt: justRelaunched }), NOW)).toBe(false);
    expect(isKickoffOverdue(record({ startedAt: 'not a date' }), NOW)).toBe(false);
  });
});

describe('isNeverStarted (PAN-6792)', () => {
  it('is true when no start is in flight and the session has no transcript', async () => {
    const hasTranscript = vi.fn(async () => false);
    await expect(isNeverStarted(record(), NOW, { isStartInFlight: async () => false, hasTranscript })).resolves.toBe(true);
    expect(hasTranscript).toHaveBeenCalledWith('agent-pan-6476', '/ws/feature-pan-6476');
  });

  it('is false while a launcher still holds the start claim, or once a transcript exists', async () => {
    await expect(isNeverStarted(record(), NOW, { isStartInFlight: async () => true, hasTranscript: async () => false })).resolves.toBe(false);
    await expect(isNeverStarted(record(), NOW, { isStartInFlight: async () => false, hasTranscript: async () => true })).resolves.toBe(false);
  });

  it('is false when a probe throws: unseen evidence never triggers a resubmit', async () => {
    await expect(isNeverStarted(record(), NOW, {
      isStartInFlight: async () => false,
      hasTranscript: async () => { throw new Error('EACCES'); },
    })).resolves.toBe(false);
  });

  it('never probes a record whose kickoff is not overdue', async () => {
    const isStartInFlight = vi.fn(async () => false);
    await expect(isNeverStarted(record({ kickoffDelivered: true }), NOW, { isStartInFlight })).resolves.toBe(false);
    expect(isStartInFlight).not.toHaveBeenCalled();
  });

  it('names the age in its reason', () => {
    expect(neverStartedReason(record(), NOW)).toBe(
      'Never started: the kickoff was not delivered 856 min after launch and the session has no transcript',
    );
  });
});
