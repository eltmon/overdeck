/** PAN-6033 WI-10b — Ready when you are: three subgroups, one action each, Show more. */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { d, makeActions } from './__tests__/sheetFixtures';
import { SimpleReadySection } from './SimpleReadySection';

const actions = vi.hoisted(() => ({ current: null as unknown as ReturnType<typeof import('./__tests__/sheetFixtures').makeActions> }));
vi.mock('../../lib/simple/useSimpleActions', () => ({ useSimpleActions: () => actions.current }));

afterEach(cleanup);

describe('SimpleReadySection', () => {
  it('renders the three subgroups, the plans subgroup limited to two rows', () => {
    actions.current = makeActions();
    render(
      <SimpleReadySection
        ready={[d('PAN-1', { prUrl: 'https://example.com/pr/1' })]}
        readyToStart={[d('PAN-2'), d('PAN-3'), d('PAN-4')]}
        filed={[d('PAN-5', { issue: { createdAt: new Date().toISOString() } })]}
        onOpenIssue={vi.fn()}
      />,
    );
    expect(screen.getByText('Ready to merge')).toBeInTheDocument();
    expect(screen.getByText('Just filed')).toBeInTheDocument();
    const plans = screen.getByTestId('simple-ready-to-start');
    expect(within(plans).getByText('Plan is written')).toBeInTheDocument();
    expect(within(plans).getAllByRole('button', { name: 'Start work' })).toHaveLength(2);
    expect(within(plans).getByRole('button', { name: 'Show 1 more' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'See the changes' })).toBeInTheDocument();
    expect(screen.getByText(/filed 1m ago/)).toBeInTheDocument();
  });

  it('sends the issue id to merge and to start work', () => {
    actions.current = makeActions();
    render(<SimpleReadySection ready={[d('PAN-1')]} readyToStart={[d('PAN-2')]} filed={[d('PAN-3')]} onOpenIssue={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Merge to main' }));
    expect(actions.current.merge.mutate).toHaveBeenCalledWith({ issueId: 'PAN-1' });
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    expect(actions.current.startWork.mutate).toHaveBeenCalledWith({ issueId: 'PAN-2' });
    fireEvent.click(screen.getByRole('button', { name: 'Start planning' }));
    expect(actions.current.startPlanning.mutate).toHaveBeenCalledWith({ issueId: 'PAN-3' });
  });

  it('renders nothing when all three lists are empty', () => {
    actions.current = makeActions();
    const { container } = render(<SimpleReadySection ready={[]} readyToStart={[]} filed={[]} onOpenIssue={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });
});
