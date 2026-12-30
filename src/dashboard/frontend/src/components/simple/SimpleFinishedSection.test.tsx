/** PAN-6033 WI-10d — Finished this week. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerDrawerHost } from '../../lib/openIssue';
import { useDashboardStore } from '../../lib/store';
import { d } from './__tests__/sheetFixtures';
import { SimpleFinishedSection } from './SimpleFinishedSection';

afterEach(cleanup);

describe('SimpleFinishedSection', () => {
  it('shows two rows and Show 2 more for four issues', () => {
    render(<SimpleFinishedSection finished={[d('PAN-1'), d('PAN-2'), d('PAN-3'), d('PAN-4')]} onOpenIssue={vi.fn()} />);
    expect(screen.getByText('Title PAN-1')).toBeInTheDocument();
    expect(screen.getByText('Title PAN-2')).toBeInTheDocument();
    expect(screen.queryByText('Title PAN-3')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show 2 more' })).toBeInTheDocument();
  });

  it('opens the issue when its title is clicked', () => {
    const onOpenIssue = vi.fn();
    render(<SimpleFinishedSection finished={[d('PAN-1')]} onOpenIssue={onOpenIssue} />);
    fireEvent.click(screen.getByRole('button', { name: 'Title PAN-1' }));
    expect(onOpenIssue).toHaveBeenCalledWith('PAN-1');
  });

  it('opens the drawer when its number is clicked (PAN-8027)', () => {
    const unregister = registerDrawerHost();
    render(<SimpleFinishedSection finished={[d('PAN-1')]} onOpenIssue={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'PAN-1' }));
    expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-1');
    useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' } });
    unregister();
  });

  it('renders nothing with no finished issues', () => {
    const { container } = render(<SimpleFinishedSection finished={[]} onOpenIssue={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });
});
