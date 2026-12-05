/** PAN-6057 WI-28: the /usage-limits command and its banner. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { PlanUsageSnapshot } from '@overdeck/contracts';
import { useDashboardStore } from '../../../lib/store';
import { getSlashCommands } from '../slashCommands';

vi.mock('sonner', () => ({ toast: vi.fn() }));
import { toast } from 'sonner';
import { USAGE_LIMITS_COMMAND, USAGE_LIMITS_UNAVAILABLE, useUsageLimitsBanner } from '../UsageLimitsBanner';

function seed() {
  const snapshot: PlanUsageSnapshot = {
    generatedAt: new Date().toISOString(), refreshMinutes: 5, claudePolling: true,
    providers: [{
      id: 'claude', name: 'Claude', plan: 'Max', planLong: 'Claude Max 20x', manageUsageUrl: 'https://claude.ai/settings/usage', activeAccountKey: 'claude:native',
      accounts: [{
        key: 'claude:native', provider: 'claude', label: 'Claude Code sign-in', email: 'dana@overdeck.local', isNative: true, plan: 'Max', status: 'ok',
        error: null, stale: false, source: 'oauth', checkedAt: null, lastGoodAt: null, credits: null, breakdown: [], routingRank: null,
        windows: [
          { id: 'session', kind: 'session', label: '5-hour', shortLabel: '5h', usedPercent: 40, resetsAt: null, windowMinutes: 300, modelScope: null, limitReached: false },
          { id: 'weekly', kind: 'weekly', label: 'Weekly', shortLabel: 'Wk', usedPercent: 20, resetsAt: null, windowMinutes: 10080, modelScope: null, limitReached: false },
        ],
      }],
    }],
  };
  useDashboardStore.setState({ planUsage: snapshot } as Parameters<typeof useDashboardStore.setState>[0]);
}

function Composer({ model, harness }: { model: string; harness: string }) {
  const banner = useUsageLimitsBanner(model, harness);
  return (
    <>
      <button type="button" onClick={() => banner.show()}>submit /usage-limits</button>
      {banner.node}
    </>
  );
}

beforeEach(() => vi.mocked(toast).mockClear());
afterEach(() => useDashboardStore.setState({ planUsage: null } as Parameters<typeof useDashboardStore.setState>[0]));

describe('/usage-limits (PAN-6057)', () => {
  it('is offered for Claude Code and Codex conversations (usage-limits-command.ac1)', () => {
    for (const harness of ['claude-code', 'codex'] as const) {
      expect(getSlashCommands(harness).some((command) => command.label === '/usage-limits')).toBe(true);
    }
    expect(USAGE_LIMITS_COMMAND.test('/usage-limits')).toBe(true);
    expect(USAGE_LIMITS_COMMAND.test('/usage-limits please')).toBe(false);
  });

  it('opens the banner with one row per window and a redacted email (usage-limits-command.ac2)', () => {
    seed();
    render(<Composer model="claude-opus-5-5" harness="claude-code" />);
    fireEvent.click(screen.getByRole('button', { name: 'submit /usage-limits' }));
    expect(screen.getByTestId('usage-limits-banner')).toHaveTextContent('Usage limits');
    expect(screen.getAllByTestId('provider-limit-row')).toHaveLength(2);
    expect(screen.getByText('d•••@overdeck.local')).toBeInTheDocument();
    fireEvent.click(screen.getByText('d•••@overdeck.local'));
    expect(screen.getByText('dana@overdeck.local')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss usage limits' }));
    expect(screen.queryByTestId('usage-limits-banner')).toBeNull();
    expect(toast).not.toHaveBeenCalled();
  });

  it('toasts when the conversation has no plan-usage provider (usage-limits-command.ac3)', () => {
    seed();
    const { result } = renderHook(() => useUsageLimitsBanner('k3', 'kimi-code'));
    let shown = true;
    act(() => { shown = result.current.show(); });
    expect(shown).toBe(false);
    expect(toast).toHaveBeenCalledWith(USAGE_LIMITS_UNAVAILABLE);
    expect(result.current.node).toBeNull();
  });
});
