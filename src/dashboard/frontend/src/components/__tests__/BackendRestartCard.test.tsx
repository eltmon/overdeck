/**
 * PAN-5091 / PAN-5342 / PAN-5803: the restart-recovery Needs-you row. It
 * shows the cause, the time and the first stopped sessions, a status line,
 * and one Review… button that opens the restart-recovery dialog. Resume all
 * and Dismiss live in the dialog.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { BackendRestartRecoverySnapshot } from '@overdeck/contracts';

import { BackendRestartCard } from '../BackendRestartCard';
import { useRestartRecoveryDialogStore } from '../../lib/restartRecoveryDialogStore';
import type { Decision } from '../../lib/useDecisions';

function makeDecision(snapshot: BackendRestartRecoverySnapshot): Decision {
  return {
    id: 'backend-restart',
    source: 'agent',
    label: `${snapshot.conversations.length} sessions stopped`,
    kinds: ['backendRestart'],
    since: snapshot.lostAt ?? '',
    blocking: false,
    backendRestart: snapshot,
  };
}

const renderCard = (snapshot: BackendRestartRecoverySnapshot) => render(<BackendRestartCard decision={makeDecision(snapshot)} />);

const OFFER: BackendRestartRecoverySnapshot = {
  lostAt: '2026-11-06T09:13:00.000Z',
  cause: 'reboot',
  conversations: [
    { name: 'a', title: 'Fernkite deploy' },
    { name: 'b', title: null },
    { name: 'c', title: 'Flywheel' },
  ],
  agents: [{ id: 'agent-pan-7', issueId: 'PAN-7', label: 'PAN-7 work agent' }],
  run: null,
};

beforeEach(() => useRestartRecoveryDialogStore.getState().close());
afterEach(() => vi.restoreAllMocks());

describe('BackendRestartCard', () => {
  it('shows the cause, the first three names and +k, and that nothing resumes by itself', () => {
    renderCard(OFFER);
    expect(screen.getByText('Unclean restart')).toBeTruthy();
    expect(screen.getByTestId('backend-restart-list').textContent).toBe('4 stopped: Fernkite deploy, b, Flywheel, +1');
    expect(screen.getByTestId('backend-restart-run').textContent).toBe('Nothing resumes by itself.');
  });

  it('labels each cause', () => {
    renderCard({ ...OFFER, cause: 'backend-restart' });
    renderCard({ ...OFFER, cause: 'shutdown', conversations: [], agents: OFFER.agents });
    expect(screen.getByText('Herdr restarted')).toBeTruthy();
    expect(screen.getByText('pan shutdown')).toBeTruthy();
    expect(screen.getAllByTestId('backend-restart-list')[1]!.textContent).toBe('1 stopped: PAN-7');
  });

  it('opens the restart-recovery dialog from Review…, with no Resume all or Dismiss button', () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    renderCard(OFFER);
    expect(screen.queryByRole('button', { name: 'Resume all' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Review…' }));
    expect(useRestartRecoveryDialogStore.getState().open).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the run line while Resume all runs', () => {
    renderCard({
      ...OFFER,
      run: { state: 'running', startedAt: '2026-11-06T09:20:00.000Z', finishedAt: null, current: null, waitingForPressure: true, results: [] },
    });
    expect(screen.getByTestId('backend-restart-run').textContent).toBe('Waiting for memory and CPU pressure to fall before the next resume.');
  });

  it('points at the dialog after a run with a failure', () => {
    renderCard({
      ...OFFER,
      run: {
        state: 'done',
        startedAt: '2026-11-06T09:20:00.000Z',
        finishedAt: '2026-11-06T09:21:00.000Z',
        current: null,
        waitingForPressure: false,
        results: [{ name: 'a', outcome: 'failed', reason: 'Invalid cwd' }, { name: 'b', outcome: 'resumed' }],
      },
    });
    expect(screen.getByTestId('backend-restart-run').textContent).toBe('Last run finished. Open to see what failed.');
  });
});
