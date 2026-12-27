import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useConnectionState } from '../../../lib/connectionState';
import { ActivityFeed } from '../ActivityFeed';
import { FeedBoundary } from '../FeedBoundary';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('ActivityFeed against a server that answers in another shape', () => {
  it('renders when every route answers {} (an older peer, a catch-all route)', async () => {
    useConnectionState.setState({ streamLive: true });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <FeedBoundary><ActivityFeed selectedProjectKey={null} /></FeedBoundary>
      </QueryClientProvider>,
    );
    await vi.waitFor(() => expect(client.isFetching()).toBe(0), { timeout: 4000 });
    // FeedBoundary logs every render error; other lines are library notices about the test itself.
    expect(error.mock.calls.filter(([line]) => String(line).startsWith('[activity-feed]'))).toEqual([]);
    expect(screen.getByRole('alert').textContent).toContain('The activity feed could not be loaded.');
    expect(screen.getByTestId('activity-feed')).toBeTruthy();
    expect(screen.queryByTestId('needs-you')).toBeNull();
  });

  it('a render error stays inside the panel and can be retried', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let broken = true;
    const Panel = () => { if (broken) throw new Error('boom'); return <p>feed</p>; };
    render(<><p>page</p><FeedBoundary><Panel /></FeedBoundary></>);
    expect(screen.getByText('page')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('The activity feed could not be shown.');
    broken = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByText('feed')).toBeTruthy();
  });
});
