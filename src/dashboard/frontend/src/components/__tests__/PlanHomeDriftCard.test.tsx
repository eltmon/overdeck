/** PAN-7324: the Needs-you card for planning files that no longer reach the upstream. */
import { fireEvent, render, screen } from '@testing-library/react';
import type { PlanHomeRepairResult } from '@overdeck/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'x-overdeck-csrf-token': 'csrf' })),
}));

import type { Decision } from '../../lib/useDecisions';
import { DecisionCard } from '../DecisionCard';

const REASON = '0123456789 conflicts with origin/main';
const decision: Decision = {
  id: 'plan-home-drift:demo', source: 'agent', label: 'Demo: 189 commits', kinds: ['planHomeDrift'], since: '2026-12-20T00:00:00.000Z', blocking: false,
  planHomeDrift: { project: 'demo', name: 'Demo', branch: 'main', upstream: 'origin/main', commits: 189, since: '2026-12-20T00:00:00.000Z', reason: REASON },
};
const show = () => render(<DecisionCard decision={decision} renderRow={() => null} />);
const answer = (result: PlanHomeRepairResult) => vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(result));

afterEach(() => { vi.restoreAllMocks(); });

describe('PlanHomeDriftCard', () => {
  it('says how many commits wait, since when, and why the last push stopped', () => {
    show();
    const card = screen.getByTestId('plan-home-drift-card');
    expect(card).toHaveTextContent('189 commits with planning files on main did not reach origin/main. The oldest is from 2026-12-20.');
    expect(card).toHaveTextContent(`Last push: ${REASON}`);
  });

  it('repairs on a press, once, and shows what was pushed', async () => {
    const fetched = answer({ repaired: true, message: 'Pushed to origin/main (abc)' });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Repair' }));
    expect(screen.getByRole('button', { name: 'Repairing…' })).toBeDisabled();
    expect(await screen.findByRole('status')).toHaveTextContent('Pushed to origin/main (abc)');
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(fetched).toHaveBeenCalledWith('/api/plan-homes/demo/repair', expect.objectContaining({ method: 'POST', headers: { 'x-overdeck-csrf-token': 'csrf' } }));
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText(new RegExp(REASON))).toBeNull();
  });

  it('shows why a repair was refused, and can be pressed again', async () => {
    answer({ repaired: false, message: 'PAN-1 was changed on both sides' });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Repair' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not repaired: PAN-1 was changed on both sides');
    expect(screen.getByRole('button', { name: 'Repair' })).toBeEnabled();
  });

  it('says so when the dashboard does not answer', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Repair' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach the dashboard');
  });
});
