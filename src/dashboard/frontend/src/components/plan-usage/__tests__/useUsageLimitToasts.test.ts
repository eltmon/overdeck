/** PAN-6057 WI-17: one toast per newly held session. */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageLimitHoldEntry, UsageLimitHoldSnapshot } from '@overdeck/contracts';

vi.mock('sonner', () => ({ toast: { warning: vi.fn() } }));
import { toast } from 'sonner';
import { _resetHeldSessionsForTests, publishUsageLimitHold } from '../../../lib/useUsageLimitHoldEntry';
import { useUsageLimitToasts } from '../useUsageLimitToasts';

function entry(session: string, since = '2026-12-05T11:00:00.000Z'): UsageLimitHoldEntry {
  return {
    id: session.replace(/^conv-/, ''), kind: 'conversation', session, label: `Label ${session}`, issueId: null, role: null,
    resumeMode: 'auto', window: 'session', headline: 'Codex usage limit reached', resetsAt: null, resetsAtText: null,
    resetSource: null, since, state: 'blocked', detection: 'transcript',
  };
}

const snapshot = (...entries: UsageLimitHoldEntry[]): UsageLimitHoldSnapshot => ({ entries, run: null, autoResumeEnabled: true });

beforeEach(() => {
  vi.mocked(toast.warning).mockClear();
  _resetHeldSessionsForTests();
});
afterEach(() => _resetHeldSessionsForTests());

describe('useUsageLimitToasts (PAN-6057)', () => {
  it('does not toast entries already held at the first load (limit-toast.ac1)', () => {
    renderHook(() => useUsageLimitToasts());
    act(() => publishUsageLimitHold(snapshot(entry('conv-a'))));
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('toasts an entry that appears later, once (limit-toast.ac2, ac3)', () => {
    renderHook(() => useUsageLimitToasts());
    act(() => publishUsageLimitHold(snapshot(entry('conv-a'))));
    act(() => publishUsageLimitHold(snapshot(entry('conv-a'), entry('conv-b'))));
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.warning).toHaveBeenCalledWith('Usage limit reached', expect.objectContaining({ description: 'Label conv-b' }));
    act(() => publishUsageLimitHold(snapshot(entry('conv-a'), entry('conv-b'))));
    expect(toast.warning).toHaveBeenCalledTimes(1);
  });

  it('toasts a new limit on the same session', () => {
    renderHook(() => useUsageLimitToasts());
    act(() => publishUsageLimitHold(snapshot(entry('conv-a'))));
    act(() => publishUsageLimitHold(snapshot(entry('conv-a', '2026-12-05T12:00:00.000Z'))));
    expect(toast.warning).toHaveBeenCalledTimes(1);
  });

  it('ignores a malformed hold response instead of throwing (top bar safety)', () => {
    renderHook(() => useUsageLimitToasts());
    expect(() => act(() => publishUsageLimitHold({} as UsageLimitHoldSnapshot))).not.toThrow();
    expect(toast.warning).not.toHaveBeenCalled();
  });
});
