/** PAN-6033 WI-10d — Finished this week. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerDrawerHost } from '../../../lib/openIssue';
import { useDashboardStore } from '../../../lib/store';
import { blankPlaces, d } from './__tests__/sheetFixtures';
import { HomeFinishedSection } from './HomeFinishedSection';

afterEach(cleanup);

describe('HomeFinishedSection', () => {
  it('shows three rows and Show 1 more for four issues', () => {
    render(<HomeFinishedSection finished={[d('PAN-1'), d('PAN-2'), d('PAN-3'), d('PAN-4')]} onOpenIssue={vi.fn()} />);
    expect(screen.getByText('Title PAN-1')).toBeInTheDocument();
    expect(screen.getByText('Title PAN-3')).toBeInTheDocument();
    expect(screen.queryByText('Title PAN-4')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show 1 more' })).toBeInTheDocument();
  });

  it('opens the issue when its title is clicked', () => {
    const onOpenIssue = vi.fn();
    render(<HomeFinishedSection finished={[d('PAN-1')]} onOpenIssue={onOpenIssue} />);
    fireEvent.click(screen.getByRole('link', { name: 'Title PAN-1' }));
    expect(onOpenIssue).toHaveBeenCalledWith('PAN-1');
  });

  it('opens the drawer when its number is clicked (PAN-8027)', () => {
    const unregister = registerDrawerHost();
    render(<HomeFinishedSection finished={[d('PAN-1')]} onOpenIssue={vi.fn()} />);
    fireEvent.click(screen.getByRole('link', { name: 'PAN-1' }));
    expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-1');
    useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' } });
    unregister();
  });

  it('renders nothing with no finished issues', () => {
    const { container } = render(<HomeFinishedSection finished={[]} onOpenIssue={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('keeps its title and says "–" while it has only a blank place (PAN-8285)', () => {
    render(<HomeFinishedSection finished={[]} onOpenIssue={vi.fn()} placed={blankPlaces('finished')} />);
    expect(screen.getByRole('region', { name: 'Finished this week' })).toHaveTextContent('Finished this week–');
  });
});
