/**
 * PAN-6011: the top bar's Resume control. Query data is seeded directly via
 * setQueryData so no fetch happens during render; `fetch` is still stubbed
 * because `fetchBackendRestartRecovery` would otherwise throw if a refetch fired.
 */
import type { BackendRestartRecoverySnapshot } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BACKEND_RESTART_RECOVERY_QUERY_KEY } from '../../lib/backendRestartRecovery';
import { useRestartRecoveryDialogStore } from '../../lib/restartRecoveryDialogStore';
import { ResumeOfferButton } from './ResumeOfferButton';

function renderButton(data: unknown) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(BACKEND_RESTART_RECOVERY_QUERY_KEY, data);
  return render(
    <QueryClientProvider client={client}>
      <ResumeOfferButton />
    </QueryClientProvider>,
  );
}

function offer(overrides: Partial<BackendRestartRecoverySnapshot> = {}): BackendRestartRecoverySnapshot {
  return {
    lostAt: '2026-12-01T19:04:00.000Z',
    cause: 'reboot',
    conversations: [
      { name: 'c1', title: null },
      { name: 'c2', title: null },
      { name: 'c3', title: null },
      { name: 'c4', title: null },
    ],
    agents: [{ id: 'a1', issueId: null, label: 'a1' }],
    run: null,
    ...overrides,
  };
}

beforeEach(() => {
  useRestartRecoveryDialogStore.getState().close();
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ResumeOfferButton', () => {
  it('renders Resume 5 for an offer of 4 conversations and 1 agent', () => {
    renderButton(offer());
    const button = screen.getByTestId('topbar-resume-offer');
    expect(button).toHaveTextContent('Resume');
    expect(button).toHaveTextContent('5');
    expect(button).toHaveAttribute('data-phase', 'offer');
    expect(button.querySelector('[data-testid="topbar-resume-offer-dot"]')).toHaveClass('bg-state-needs-you');
    expect(button.getAttribute('title')).toMatch(/^Unclean restart at/);
  });

  it('counts interrupted work only, and renders nothing for idle conversations alone (PAN-7512)', () => {
    const idle = [{ name: 'i1', title: null }, { name: 'i2', title: null }, { name: 'i3', title: null }];
    const two = [{ name: 'c1', title: null }, { name: 'c2', title: null }];
    const { unmount } = renderButton(offer({ cause: 'shutdown', conversations: two, agents: [], idle }));
    expect(screen.getByTestId('topbar-resume-offer')).toHaveAttribute('aria-label', 'Resume 2 stopped sessions…');
    expect(screen.getByTestId('topbar-resume-offer').getAttribute('title')).toContain('2 sessions stopped, and 3 idle.');
    unmount();
    renderButton(offer({ cause: 'shutdown', conversations: [], agents: [], idle }));
    expect(screen.queryByTestId('topbar-resume-offer')).toBeNull();
  });

  it('shows the progress of a run of idle conversations alone (PAN-7512)', () => {
    const idle = [{ name: 'i1', title: null }, { name: 'i2', title: null }];
    renderButton(offer({
      cause: 'shutdown',
      conversations: [],
      agents: [],
      idle,
      run: {
        state: 'running', startedAt: '2026-12-01T19:04:00.000Z', finishedAt: null, current: 'i1', waitingForPressure: false,
        results: [], conversations: [], agents: [], idle,
      },
    }));
    expect(screen.getByTestId('topbar-resume-offer')).toHaveTextContent('0/2');
  });

  it('renders nothing for an empty offer', () => {
    renderButton(offer({ conversations: [], agents: [], run: null }));
    expect(screen.queryByTestId('topbar-resume-offer')).toBeNull();
  });

  it('renders nothing and does not throw for a {} body', () => {
    expect(() => renderButton({})).not.toThrow();
    expect(screen.queryByTestId('topbar-resume-offer')).toBeNull();
  });

  it('opens the restart-recovery dialog when clicked', () => {
    renderButton(offer());
    fireEvent.click(screen.getByTestId('topbar-resume-offer'));
    expect(useRestartRecoveryDialogStore.getState().open).toBe(true);
  });

  it('renders Resuming 1/3 for a running snapshot with 0 offered', () => {
    renderButton(offer({
      conversations: [],
      agents: [],
      run: {
        state: 'running',
        startedAt: '2026-12-01T19:04:00.000Z',
        finishedAt: null,
        current: 'c1',
        waitingForPressure: false,
        results: [{ name: 'c1', outcome: 'resumed' }],
        conversations: [{ name: 'c1', title: null }, { name: 'c2', title: null }],
        agents: [{ id: 'a1', issueId: null, label: 'a1' }],
      },
    }));
    const button = screen.getByTestId('topbar-resume-offer');
    expect(button).toHaveTextContent('Resuming');
    expect(button).toHaveTextContent('1/3');
    expect(button).toHaveAttribute('data-phase', 'running');
    expect(button.querySelector('[data-testid="topbar-resume-offer-dot"]')).toHaveClass('bg-state-live');
  });

  it('never uses rounded-full on the button', () => {
    renderButton(offer());
    expect(screen.getByTestId('topbar-resume-offer').className).not.toMatch(/rounded-full/);
  });
});
