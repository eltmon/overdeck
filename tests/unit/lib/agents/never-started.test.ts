import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const { resolveJsonlPathMock } = vi.hoisted(() => ({ resolveJsonlPathMock: vi.fn() }));
vi.mock('../../../../src/lib/agents/transcript-resolver.js', () => ({ resolveJsonlPath: resolveJsonlPathMock }));

import {
  hasTranscriptSince,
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
    // The transcript must postdate the current launch.
    expect(hasTranscript).toHaveBeenCalledWith('agent-pan-6476', '/ws/feature-pan-6476', Date.parse('2026-12-18T18:27:48.551Z'));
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

describe('hasTranscriptSince (PAN-6792)', () => {
  let dir: string | null = null;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
    resolveJsonlPathMock.mockReset();
  });

  it('ignores an older session transcript the resolver falls back to, and counts one written since the launch', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6792-'));
    const file = join(dir, 'older-session.jsonl');
    await writeFile(file, '{}\n');
    const launch = Date.parse('2026-12-18T18:27:48.551Z');
    resolveJsonlPathMock.mockResolvedValue(file);

    await utimes(file, new Date(launch - 3_600_000), new Date(launch - 3_600_000));
    await expect(hasTranscriptSince('agent-pan-6476', '/ws', launch)).resolves.toBe(false);

    await utimes(file, new Date(launch + 5_000), new Date(launch + 5_000));
    await expect(hasTranscriptSince('agent-pan-6476', '/ws', launch)).resolves.toBe(true);
    expect(resolveJsonlPathMock).toHaveBeenCalledWith('agent-pan-6476', '/ws');

    resolveJsonlPathMock.mockResolvedValue(null);
    await expect(hasTranscriptSince('agent-pan-6476', '/ws', launch)).resolves.toBe(false);
  });
});
