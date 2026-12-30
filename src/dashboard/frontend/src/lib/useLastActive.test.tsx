/** PAN-8031 (WI-3) — the last-active text, and that hook events alone do not render it again. */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from './store';
import { useLastActive } from './useLastActive';

const NOW = Date.parse('2026-12-30T12:00:30.000Z');
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

function hookEvent(lastActivity: string) {
  useDashboardStore.setState({
    agentRuntimeById: { 'agent-1': { id: 'agent-1', activity: 'working', lastActivity, updatedAtSequence: 1 } },
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
}

let renders = 0;
function Probe({ fallback }: { fallback?: string | null }) {
  renders += 1;
  return <p data-testid="probe">{useLastActive('agent-1', fallback) ?? 'unknown'}</p>;
}
const text = () => screen.getByTestId('probe').textContent;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  renders = 0;
  useDashboardStore.setState({ agentRuntimeById: {} });
});
afterEach(() => {
  cleanup();
  useDashboardStore.setState({ agentRuntimeById: {} });
  vi.useRealTimers();
});

describe('useLastActive', () => {
  it.each([
    [59_000, 'active now'],
    [60_000, 'active 1m ago'],
    [42 * 60_000, 'active 42m ago'],
    [3 * 3_600_000, 'active 3h ago'],
    [30 * 3_600_000, 'active yesterday'],
  ])('says an activity %i ms ago as "%s"', (ms, expected) => {
    hookEvent(ago(ms));
    render(<Probe />);
    expect(text()).toBe(expected);
  });

  it('uses the time of the agent row until there is an event, and then the event', () => {
    render(<Probe fallback={ago(5 * 60_000)} />);
    expect(text()).toBe('active 5m ago');
    act(() => hookEvent(ago(0)));
    expect(text()).toBe('active now');
  });

  it.each([undefined, null, 'no date'])('says nothing for the time %s', (fallback) => {
    render(<Probe fallback={fallback} />);
    expect(text()).toBe('unknown');
  });

  it('does not render for twenty events in one minute, and updates in the next', () => {
    hookEvent(ago(0));
    render(<Probe />);
    const first = renders;
    for (let event = 0; event < 20; event += 1) {
      act(() => {
        vi.advanceTimersByTime(1_000);
        hookEvent(ago(0));
      });
    }
    expect(renders).toBe(first);
    expect(text()).toBe('active now');

    act(() => { vi.advanceTimersByTime(120_000); });
    expect(text()).toBe('active 1m ago');
  });
});
