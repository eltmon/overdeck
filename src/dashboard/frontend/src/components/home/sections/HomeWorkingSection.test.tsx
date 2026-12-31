/** PAN-6033 WI-10c — Working now: working, Hit a problem and paused rows. */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { blankPlaces, d, makeActions } from './__tests__/sheetFixtures';
import { HomeWorkingSection } from './HomeWorkingSection';

const actions = vi.hoisted(() => ({ current: null as unknown as ReturnType<typeof import('./__tests__/sheetFixtures').makeActions> }));
vi.mock('../../../lib/simple/useSimpleActions', () => ({ useSimpleActions: () => actions.current }));

afterEach(cleanup);

describe('HomeWorkingSection', () => {
  it('a stuck row says Hit a problem and recovers the agent', () => {
    actions.current = makeActions();
    render(<HomeWorkingSection working={[]} trouble={[{ derivation: d('PAN-1'), kind: 'stuck' }]} paused={[]} onOpenIssue={vi.fn()} />);
    const row = screen.getByTestId('home-trouble-row');
    expect(row).toHaveAttribute('data-key-row', expect.stringMatching(/^working:PAN-/));
    expect(row).toHaveTextContent('Building · Hit a problem · 3 of 6 tasks are done.');
    fireEvent.click(within(row).getByRole('button', { name: 'Recover agent' }));
    expect(actions.current.recover.mutate).toHaveBeenCalledWith({ agentId: 'agent-pan-1' });
  });

  it('a problems row tells the agent to fix them', () => {
    actions.current = makeActions();
    render(<HomeWorkingSection working={[]} trouble={[{ derivation: d('PAN-1'), kind: 'problems' }]} paused={[]} onOpenIssue={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Tell the agent to fix them' }));
    expect(actions.current.tell.mutate).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agent-pan-1' }));
  });

  it('a paused agent renders one row whose button unpauses it', () => {
    actions.current = makeActions();
    const agent = { id: 'agent-pan-7', issueId: 'PAN-7', status: 'stopped', role: 'work', paused: true } as const;
    render(<HomeWorkingSection working={[]} trouble={[]} paused={[{ agent, derivation: d('PAN-7') }]} onOpenIssue={vi.fn()} />);
    const rows = screen.getAllByTestId('home-paused-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('Building · Paused by you');
    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Let agent continue' }));
    expect(actions.current.unpause.mutate).toHaveBeenCalledWith({ agentId: 'agent-pan-7' });
  });

  it('a working row shows task progress and a progress bar', () => {
    actions.current = makeActions();
    const onOpenIssue = vi.fn();
    render(<HomeWorkingSection working={[d('PAN-2', { taskProgress: { completed: 3, total: 6 } })]} trouble={[]} paused={[]} onOpenIssue={onOpenIssue} />);
    expect(screen.getByText(/task 3 of 6/)).toHaveTextContent('Building · task 3 of 6');
    expect(screen.getByLabelText('3 of 6')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Watch' }));
    expect(onOpenIssue).toHaveBeenCalledWith('PAN-2');
  });

  it('shows every problem first, then five rows in work and three paused ones, each with the rest behind a button (PAN-8034)', () => {
    actions.current = makeActions();
    const ids = (from: number, count: number) => Array.from({ length: count }, (_, i) => `PAN-${from + i}`);
    render(
      <HomeWorkingSection
        working={ids(1, 7).map((id) => d(id))}
        trouble={ids(20, 6).map((id) => ({ derivation: d(id), kind: 'stuck' as const }))}
        paused={ids(30, 5).map((id) => ({ agent: { id: `agent-${id}`, issueId: id, status: 'stopped', paused: true }, derivation: d(id) }))}
        onOpenIssue={vi.fn()}
      />,
    );
    const shown = () => screen.getAllByRole('link').map((link) => link.textContent!.replace('Title ', ''));
    expect(shown()).toEqual([...ids(20, 6), ...ids(1, 5), ...ids(30, 3)]);
    expect(screen.getByRole('region', { name: 'Working now' })).toHaveTextContent('18');
    const more = screen.getAllByRole('button', { name: 'Show 2 more' });
    expect(more).toHaveLength(2);
    fireEvent.click(more[0]!);
    expect(shown()).toEqual([...ids(20, 6), ...ids(1, 7), ...ids(30, 3)]);
  });

  it('keeps its title and says "–" while it has only a blank place (PAN-8285)', () => {
    actions.current = makeActions();
    render(<HomeWorkingSection working={[]} trouble={[]} paused={[]} onOpenIssue={vi.fn()} placed={blankPlaces('paused')} />);
    expect(screen.getByRole('region', { name: 'Working now' })).toHaveTextContent('Working now–');
    expect(document.querySelectorAll('[data-place]')).toHaveLength(1);
  });
});
