/** PAN-6732: the Feed segment of /activity and the right column mount one feed for the selected project. */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ActivityFeedTab } from '../ActivityFeedTab';
import { SessionFeedSidebar } from '../sessionFeed/SessionFeedSidebar';

vi.mock('../activityFeed/ActivityFeed', () => ({
  ActivityFeed: ({ selectedProjectKey }: { selectedProjectKey: string | null }) => <div data-testid="feed">{String(selectedProjectKey)}</div>,
}));

describe('ActivityFeedTab', () => {
  it('mounts the feed for the selected project, with no scope or stream tabs of its own', () => {
    render(<ActivityFeedTab selectedProjectKey="proj" />);
    expect(screen.getByTestId('activity-feed-tab')).toContainElement(screen.getByTestId('feed'));
    expect(screen.getByTestId('feed')).toHaveTextContent('proj');
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
  });
});

describe('SessionFeedSidebar', () => {
  it('mounts the same feed under a heading with a close button, with no tabs', () => {
    const onClose = vi.fn();
    render(<SessionFeedSidebar selectedProjectKey={null} onClose={onClose} />);
    expect(screen.getByText('Activity Feed')).toBeInTheDocument();
    expect(screen.getByTestId('feed')).toHaveTextContent('null');
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close activity feed' }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
