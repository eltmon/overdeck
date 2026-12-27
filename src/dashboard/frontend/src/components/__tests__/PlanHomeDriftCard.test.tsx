/** PAN-7324: the Needs-you card for planning files that are only on this computer. */
import { fireEvent, render, screen } from '@testing-library/react';
import type { PlanHomeDrift, PlanHomeRepairResult } from '@overdeck/contracts';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'x-overdeck-csrf-token': 'csrf' })),
}));

import type { Decision } from '../../lib/useDecisions';
import { DecisionCard } from '../DecisionCard';
import { useNewConversationDialogStore } from '../newConversation/newConversationDialogStore';

const DETAILS = '0123456789 conflicts with origin/main';
const DONE = 'Repaired. Everything is saved on GitHub again.';
const home: PlanHomeDrift = {
  project: 'demo', name: 'Demo', branch: 'main', upstream: 'origin/main', place: 'GitHub', commits: 189, since: '2026-12-20T12:00:00.000Z',
  onlyOrder: true, why: 'the same list was changed in two places', details: DETAILS,
};
const show = (drift: Partial<PlanHomeDrift> = {}) => render(<DecisionCard
  decision={{ id: 'plan-home-drift:demo', source: 'agent', label: 'x', kinds: ['planHomeDrift'], since: home.since, blocking: false, planHomeDrift: { ...home, ...drift } } as Decision}
  renderRow={() => null}
/>);
const answer = (result: PlanHomeRepairResult) => vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(result));
/** The card without what is folded under Details. */
const shown = () => {
  const card = screen.getByTestId('plan-home-drift-card').cloneNode(true) as HTMLElement;
  card.querySelector('details')?.remove();
  return card.textContent;
};

beforeEach(() => { vi.spyOn(toast, 'success').mockReturnValue(1); });
afterEach(() => { vi.restoreAllMocks(); useNewConversationDialogStore.getState().close(); });

describe('PlanHomeDriftCard', () => {
  it('says what is wrong, what it means and what the button does, with git terms under Details only', () => {
    show();
    expect(shown()).toContain('Backlog order and order books are only saved on this computer');
    expect(shown()).toContain('Since December 20, 189 changes have not reached GitHub, because the same list was changed in two places. Other computers and agents see an old order.');
    expect(shown()).toContain('Repair makes a backup and then joins both versions.');
    expect(shown()).not.toMatch(/commit|branch|push|merge|origin|main\b/i);
    expect(screen.getByText('Details').closest('details')).not.toHaveAttribute('open');
    expect(screen.getByText(`189 commits on main, not on origin/main. ${DETAILS}`)).toBeInTheDocument();
  });

  it('names other planning files as such, and leaves out a reason that is not known', () => {
    show({ onlyOrder: false, commits: 1, why: null, details: null });
    expect(shown()).toContain('Planning files are only saved on this computer');
    expect(shown()).toContain('Since December 20, 1 change has not reached GitHub. Other computers and agents see old versions.');
  });

  it('repairs on a press, once, and says so on the card and in a toast', async () => {
    const fetched = answer({ repaired: true, why: null, details: null });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Repair now' }));
    expect(screen.getByRole('button', { name: 'Repairing…' })).toBeDisabled();
    expect(await screen.findByRole('status')).toHaveTextContent(DONE);
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(fetched).toHaveBeenCalledWith('/api/plan-homes/demo/repair', expect.objectContaining({ method: 'POST', headers: { 'x-overdeck-csrf-token': 'csrf' } }));
    expect(toast.success).toHaveBeenCalledWith(DONE, undefined);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByTestId('plan-home-drift-card').textContent).toBe(`Demo${DONE}`);
  });

  it('says that something still needs a look after a repair with a warning', async () => {
    answer({ repaired: true, why: null, details: 'could not move main' });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Repair now' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Something still needs a look: see Details.');
    expect(screen.getByText(/could not move main/).closest('details')).not.toBeNull();
    expect(toast.success).toHaveBeenCalledWith(DONE, { description: 'Something still needs a look. It is in Activity.' });
  });

  it('says why it could not repair, and hands it to a conversation that the operator starts', async () => {
    answer({ repaired: false, why: 'the entry PAN-1 in the order book intake was changed differently in two places', details: 'x conflicts; merge by hand' });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Repair now' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not repaired: the entry PAN-1 in the order book intake was changed differently in two places. Nothing was changed.');
    expect(shown()).not.toContain('by hand');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Let an agent look at it' }));
    const { open, preset } = useNewConversationDialogStore.getState();
    expect(open).toBe(true);
    expect(preset.projectKey).toBe('demo');
    for (const part of ['the entry PAN-1 in the order book intake', 'x conflicts; merge by hand', 'in your own git worktree', 'never force a push', 'show me the result before you push']) expect(preset.message).toContain(part);
  });

  it('does not claim that nothing changed when no answer came', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Repair now' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The dashboard did not answer. If the repair worked, this card goes away by itself.');
    expect(shown()).not.toContain('Nothing was changed');
  });
});
