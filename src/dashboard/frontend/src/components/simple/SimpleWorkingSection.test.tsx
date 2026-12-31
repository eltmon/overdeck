/** PAN-6033 WI-10c — Working now: working, Hit a problem and paused rows. */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { d, makeActions } from './__tests__/sheetFixtures';
import { SimpleWorkingSection } from './SimpleWorkingSection';

const actions = vi.hoisted(() => ({ current: null as unknown as ReturnType<typeof import('./__tests__/sheetFixtures').makeActions> }));
vi.mock('../../lib/simple/useSimpleActions', () => ({ useSimpleActions: () => actions.current }));

afterEach(cleanup);

describe('SimpleWorkingSection', () => {
  it('a stuck row says Hit a problem and recovers the agent', () => {
    actions.current = makeActions();
    render(<SimpleWorkingSection working={[]} trouble={[{ derivation: d('PAN-1'), kind: 'stuck' }]} paused={[]} onOpenIssue={vi.fn()} />);
    const row = screen.getByTestId('simple-trouble-row');
    expect(row).toHaveTextContent('Building · Hit a problem · 3 of 6 tasks are done.');
    fireEvent.click(within(row).getByRole('button', { name: 'Recover agent' }));
    expect(actions.current.recover.mutate).toHaveBeenCalledWith({ agentId: 'agent-pan-1' });
  });

  it('a problems row tells the agent to fix them', () => {
    actions.current = makeActions();
    render(<SimpleWorkingSection working={[]} trouble={[{ derivation: d('PAN-1'), kind: 'problems' }]} paused={[]} onOpenIssue={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Tell the agent to fix them' }));
    expect(actions.current.tell.mutate).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agent-pan-1' }));
  });

  it('a paused agent renders one row whose button unpauses it', () => {
    actions.current = makeActions();
    const agent = { id: 'agent-pan-7', issueId: 'PAN-7', status: 'stopped', role: 'work', paused: true } as const;
    render(<SimpleWorkingSection working={[]} trouble={[]} paused={[{ agent, derivation: d('PAN-7') }]} onOpenIssue={vi.fn()} />);
    const rows = screen.getAllByTestId('simple-paused-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('Building · Paused by you');
    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Let agent continue' }));
    expect(actions.current.unpause.mutate).toHaveBeenCalledWith({ agentId: 'agent-pan-7' });
  });

  it('a working row shows task progress and a progress bar', () => {
    actions.current = makeActions();
    const onOpenIssue = vi.fn();
    render(<SimpleWorkingSection working={[d('PAN-2', { taskProgress: { completed: 3, total: 6 } })]} trouble={[]} paused={[]} onOpenIssue={onOpenIssue} />);
    expect(screen.getByText(/task 3 of 6/)).toHaveTextContent('Building · task 3 of 6');
    expect(screen.getByLabelText('3 of 6')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Watch' }));
    expect(onOpenIssue).toHaveBeenCalledWith('PAN-2');
  });
});
